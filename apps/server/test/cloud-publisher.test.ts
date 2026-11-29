/**
 * The cloud publisher on a fake fetch and fake timers: no network, no real waiting. Plus one test
 * through startServe proving that a throwing observer cannot stop WebSocket broadcasting.
 */
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerMessage } from '@wth/contract';
import { CloudPublisher, MAX_PUBLISH_BODY_BYTES, parsePublishUrl, type PublishFetch } from '../src/cloud/publisher.js';
import { loadConfig } from '../src/config.js';
import { ReplaySource } from '../src/hub/replay-source.js';
import { memoryLogger } from '../src/log.js';
import { buildScenario, toJsonl } from '../src/sim/scenario.js';
import { startServe } from '../src/serve.js';

const TOKEN = 'tok_0123456789abcdef0123456789abcdef01234567';
const BASE = 'https://presense-test.example.com';
const ENDPOINT = `${BASE}/api/publish`;

type Call = { url: string; headers: Record<string, string>; body: string; signal: AbortSignal; messages: Array<{ type: string; ts: number }> };

/** A fake fetch: records every call; `answer` decides the reply (default HTTP 202). */
function fakeFetch(answer: (call: Call, n: number) => Promise<{ status: number }> | { status: number } = () => ({ status: 202 })) {
  const calls: Call[] = [];
  const fn: PublishFetch = async (url, init) => {
    const call: Call = { url, headers: init.headers, body: init.body, signal: init.signal, messages: JSON.parse(init.body).messages };
    calls.push(call);
    const r = await answer(call, calls.length);
    return { status: r.status, text: async () => '{"ok":true}' };
  };
  return { fn, calls };
}

/** A reply that never comes, until the request is aborted. */
const hang = (call: Call): Promise<{ status: number }> =>
  new Promise((_, reject) => call.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })), { once: true }));

const msg = (type: string, ts: number, extra: Record<string, unknown> = {}): ServerMessage => ({ type, ts, ...extra }) as unknown as ServerMessage;
const types = (c: Call): string[] => c.messages.map((m) => m.type);

function make(answer?: Parameters<typeof fakeFetch>[0], extra: Partial<ConstructorParameters<typeof CloudPublisher>[0]> = {}) {
  const f = fakeFetch(answer);
  const log = memoryLogger();
  const pub = new CloudPublisher({ baseUrl: BASE, token: TOKEN, logger: log, fetch: f.fn, ...extra });
  return { pub, log, ...f };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_764_000_000_000);
});
afterEach(() => vi.useRealTimers());

describe('CloudPublisher: what it sends', () => {
  it('sends only the types that changed, one message per type, the newest one winning, in contract order', async () => {
    const { pub, calls } = make();
    pub.start();
    pub.offer(msg('health', 1));
    pub.offer(msg('person', 1));
    pub.offer(msg('person', 2));
    pub.offer(msg('person', 3, { x_mm: 7 }));
    pub.offer(msg('vitals', 1));
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(1);
    expect(types(calls[0]!)).toEqual(['person', 'vitals', 'health']);
    expect(calls[0]!.messages[0]).toEqual({ type: 'person', ts: 3, x_mm: 7 });
    expect(JSON.parse(calls[0]!.body).v).toBe(1);

    pub.offer(msg('person', 4));
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(2);
    expect(types(calls[1]!)).toEqual(['person']);
    await pub.stop();
  });

  it('sends nothing when nothing changed, and nothing for a message with the same ts and text', async () => {
    const { pub, calls } = make();
    pub.start();
    pub.offer(msg('health', 1));
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toHaveLength(1);
    pub.offer(msg('health', 1)); // identical again
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);
    pub.offer(msg('health', 1, { lidar: 'offline' })); // same ts, different text: changed
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(2);
    await pub.stop();
  });

  it('puts the token in the Authorization header, posts JSON to /api/publish, and logs the origin only', async () => {
    const { pub, calls, log } = make();
    pub.start();
    pub.offer(msg('health', 1));
    await vi.advanceTimersByTimeAsync(400);
    expect(calls[0]!.url).toBe(ENDPOINT);
    expect(calls[0]!.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' });
    expect(log.lines).toEqual([`INFO cloud: publishing to ${BASE}`]);
    expect(pub.stats).toMatchObject({ sent: 1, failed: 0, skipped: 0, lastError: null, lastRttMs: 0 });
    expect(pub.stats.lastOkAt).not.toBeNull();
    await pub.stop();
  });

  it('keeps one request in flight: a slow request makes later ticks skip (counted), then the newest values go out', async () => {
    let release: (() => void) | null = null;
    const { pub, calls } = make((_c, n) => (n === 1 ? new Promise((r) => (release = () => r({ status: 202 }))) : { status: 202 }));
    pub.start();
    pub.offer(msg('person', 1));
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(1);
    pub.offer(msg('person', 2));
    await vi.advanceTimersByTimeAsync(800); // two more ticks while the first is still running
    expect(calls).toHaveLength(1);
    expect(pub.stats.skipped).toBe(2);
    release!();
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.messages[0]).toMatchObject({ type: 'person', ts: 2 });
    await pub.stop();
  });

  it('drops the room message first, and says so once, when the body would be over the limit', async () => {
    const { pub, calls, log } = make();
    pub.start();
    pub.offer(msg('room', 1, { outline: 'x'.repeat(MAX_PUBLISH_BODY_BYTES) }));
    pub.offer(msg('health', 1));
    await vi.advanceTimersByTimeAsync(400);
    expect(types(calls[0]!)).toEqual(['health']);
    pub.offer(msg('health', 2));
    await vi.advanceTimersByTimeAsync(400);
    expect(types(calls[1]!)).toEqual(['health']); // the room is still too large and is left out again
    expect(log.lines.filter((l) => l.includes('room message is too large'))).toHaveLength(1);
    await pub.stop();
  });
});

describe('CloudPublisher: failures', () => {
  it('retries a failed send later with the newest values, waiting at least 2000 ms', async () => {
    const { pub, calls, log } = make((_c, n) => (n === 1 ? { status: 503 } : { status: 202 }));
    pub.start();
    pub.offer(msg('person', 1));
    pub.offer(msg('health', 1));
    await vi.advanceTimersByTimeAsync(400); // t=400: first attempt, fails
    expect(calls).toHaveLength(1);
    expect(pub.stats.failed).toBe(1);
    pub.offer(msg('person', 2)); // a newer value arrives meanwhile
    await vi.advanceTimersByTimeAsync(1200); // t=1600: inside the back-off window
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(800); // t=2400 >= 400 + 2000
    expect(calls).toHaveLength(2);
    expect(types(calls[1]!)).toEqual(['person', 'health']); // both types were still pending
    expect(calls[1]!.messages[0]).toMatchObject({ type: 'person', ts: 2 }); // with the newest value
    expect(pub.stats).toMatchObject({ sent: 1, failed: 1, lastError: 'HTTP 503' });
    expect(log.lines.some((l) => l.startsWith('INFO cloud: publishing to') && l.includes('recovered after 1 failed attempt'))).toBe(true);
    await pub.stop();
  });

  it('a timeout aborts the request after 3000 ms and counts as a failure', async () => {
    const { pub, calls, log } = make(hang);
    pub.start();
    pub.offer(msg('person', 1));
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls[0]!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(pub.stats).toMatchObject({ failed: 1, lastError: 'timed out after 3000 ms' });
    expect(log.lines.filter((l) => l.startsWith('WARN cloud:') && l.includes('timed out'))).toHaveLength(1);
    await pub.stop();
  });

  it('a 401 is logged once, in plain words, and not again for the next refusals', async () => {
    const { pub, calls, log } = make(() => ({ status: 401 }));
    pub.start();
    pub.offer(msg('person', 1));
    await vi.advanceTimersByTimeAsync(400 + 3 * 2000);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const warns = log.lines.filter((l) => l.startsWith('WARN'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('publish token was refused');
    expect(warns[0]).toContain('PRESENSE_PUBLISH_TOKEN');
    expect(warns[0]).toContain('HTTP 401');
    expect(pub.stats.lastError).toBe('HTTP 401');
    await pub.stop();
  });

  it('warns on the first failure and then every 50th in a row', async () => {
    const { pub, log } = make(() => ({ status: 500 }));
    pub.start();
    pub.offer(msg('person', 1));
    await vi.advanceTimersByTimeAsync(400 + 2000 * 120);
    expect(pub.stats.failed).toBeGreaterThanOrEqual(100);
    expect(log.lines.filter((l) => l.startsWith('WARN'))).toHaveLength(1 + Math.floor(pub.stats.failed / 50));
    await pub.stop();
  });

  it('the token is in no log line and no stats field, even when a network error carries it', async () => {
    const { pub, log } = make(
      (_c, n) => {
        if (n === 1) throw new Error(`connect failed for Bearer ${TOKEN}`);
        return { status: n === 2 ? 401 : 202 };
      },
    );
    pub.start();
    pub.offer(msg('person', 1));
    await vi.advanceTimersByTimeAsync(400 + 2000 * 3);
    expect(log.lines.length).toBeGreaterThan(1);
    for (const l of log.lines) expect(l).not.toContain(TOKEN);
    expect(JSON.stringify(pub.stats)).not.toContain(TOKEN);
    expect(log.lines.join('\n')).toContain('connect failed for Bearer ***'); // the token was scrubbed out of the error text
    expect(log.lines.join('\n')).not.toMatch(/authorization/i);
    await pub.stop();
  });
});

describe('CloudPublisher: offer and stop', () => {
  it('offer never throws for a circular message, a throwing getter, or junk', () => {
    const { pub } = make();
    const circular: Record<string, unknown> = { type: 'person', ts: 1 };
    circular.self = circular;
    const getter = { type: 'person', ts: 1, get boom(): never { throw new Error('boom'); } };
    expect(() => pub.offer(circular as unknown as ServerMessage)).not.toThrow();
    expect(() => pub.offer(getter as unknown as ServerMessage)).not.toThrow();
    expect(() => pub.offer(null as unknown as ServerMessage)).not.toThrow();
    expect(() => pub.offer({ type: 'nope', ts: 1 } as unknown as ServerMessage)).not.toThrow();
  });

  it('a message that could not be remembered does not stop the next good one', async () => {
    const { pub, calls } = make();
    pub.start();
    const circular: Record<string, unknown> = { type: 'person', ts: 1 };
    circular.self = circular;
    pub.offer(circular as unknown as ServerMessage);
    pub.offer(msg('health', 1));
    await vi.advanceTimersByTimeAsync(400);
    expect(types(calls[0]!)).toEqual(['health']);
    await pub.stop();
  });

  it('stop() cancels the timer, aborts a request in flight and leaves no timers; nothing is flushed', async () => {
    const { pub, calls } = make(hang);
    pub.start();
    pub.offer(msg('person', 1));
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(1);
    pub.offer(msg('health', 1)); // pending, never flushed
    await pub.stop();
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(pub.stats.failed).toBe(0); // an abort by stop() is not a failure
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
  });

  it('stop() with nothing in flight leaves no timers, and offer after stop is ignored', async () => {
    const { pub, calls } = make();
    pub.start();
    expect(vi.getTimerCount()).toBe(1);
    await pub.stop();
    expect(vi.getTimerCount()).toBe(0);
    pub.offer(msg('person', 1));
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(0);
  });

  it('uses the injected clock and timers', async () => {
    const handles: Array<() => void> = [];
    let t = 5000;
    const { pub, calls } = make(undefined, {
      now: () => t,
      timers: {
        setInterval: (fn) => (handles.push(fn), handles.length),
        clearInterval: () => {},
        setTimeout: () => 0,
        clearTimeout: () => {},
      },
    });
    pub.start();
    pub.offer(msg('person', 1));
    expect(calls).toHaveLength(0);
    handles[0]!(); // one tick by hand
    t += 7;
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    await pub.stop();
  });
});

describe('parsePublishUrl', () => {
  it('accepts https and local http, and rejects everything else with a clear message', () => {
    expect(parsePublishUrl('https://a.vercel.app').origin).toBe('https://a.vercel.app');
    expect(parsePublishUrl('http://127.0.0.1:4000').origin).toBe('http://127.0.0.1:4000');
    expect(parsePublishUrl('http://localhost:4000/').origin).toBe('http://localhost:4000');
    expect(() => parsePublishUrl('http://example.com')).toThrow(/https/);
    expect(() => parsePublishUrl('ftp://example.com')).toThrow(/https/);
    expect(() => parsePublishUrl('not a url')).toThrow(/base URL/);
    expect(() => parsePublishUrl('https://u:p@example.com')).toThrow(/user name or password/);
    expect(() => parsePublishUrl('https://example.com/api/publish')).toThrow(/base URL only/);
    expect(() => parsePublishUrl('https://example.com/?token=x')).toThrow(/base URL only/);
  });
});

describe('startServe: a publisher that throws cannot stop the WebSocket', () => {
  afterEach(() => vi.useRealTimers());

  it('clients still receive messages while onMessage throws on every one', async () => {
    vi.useRealTimers();
    const config = loadConfig();
    const sc = buildScenario({ kind: 'demo', mount: config.tracker, spotDwellS: 5 });
    const log = memoryLogger();
    const throwing = { offer: (_m: ServerMessage): void => { throw new Error('publisher blew up'); } };
    const source = new ReplaySource({ input: () => Readable.from([toJsonl(sc.lines)]), hubOfflineAfterMs: config.hubOfflineAfterMs, logger: log });
    const serve = await startServe({ config, source, logger: log, habitsPath: null, port: 0, onMessage: (m) => throwing.offer(m) });
    const got: string[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${serve.server.port}`);
    ws.on('message', (d) => got.push((JSON.parse(String(d)) as { type: string }).type));
    try {
      const deadline = Date.now() + 8000;
      while (got.length < 5 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(got.length).toBeGreaterThanOrEqual(5);
      expect(new Set(got).size).toBeGreaterThanOrEqual(2);
      expect(log.lines.filter((l) => l.includes('onMessage observer threw')).length).toBeGreaterThanOrEqual(1);
    } finally {
      ws.close();
      await serve.close();
    }
  }, 20_000);
});
