import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CloudPoller,
  FAILS_TO_CLOSE,
  KEY_HEADER,
  KEY_REJECTED_RETRY_MS,
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_MS,
  takeViewKey,
} from '../src/connection/cloud';
import { useCloudTransport } from '../src/connection/link';
import { ConnectionBanner } from '../src/layout/ConnectionBanner';
import { fresh, STALE_AFTER_MS, alertView, vitalsMaxAgeMs } from '../src/state/freshness';
import { freshnessScale, setCloudMode } from '../src/state/mode';
import { Store } from '../src/state/store';

const T0 = 1_764_340_000_000;

const health = (ts: number) => ({ type: 'health', ts, hub: 'online', lidar: 'online', radar: 'online', source: 'serial' });
const person = (ts: number) => ({
  type: 'person', ts, present: true, x_mm: 100, y_mm: 900, bearing_deg: 6, distance_mm: 905,
  speed_mms: 0, heading_deg: 0, still_s: 3, zone: null, predicted_path: null,
});
const normalAlert = (ts: number) => ({ type: 'alert', ts, level: 'normal', reason: null, message: 'No alert.', location: null, since_ts: null, escalates_at_ts: null, history: [] });
/** A reply from /api/state. `silentMs` is how long ago, on the server's clock, the laptop last published. */
const body = (messages: unknown[], silentMs: number | null = 500, extra: Record<string, unknown> = {}) => {
  const server_time = Date.now();
  return { ok: true, messages, updated: {}, hub_last_seen_ms: 100, publisher_last_seen_ms: silentMs === null ? null : server_time - silentMs, server_time, ...extra };
};
const json = (status: number, b: unknown): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

function setup(fetchFn: typeof fetch, key: string | null = 'test-key') {
  const store = new Store(T0);
  const applySpy = vi.spyOn(store, 'apply');
  const poller = new CloudPoller(store, key, { fetchFn });
  return { store, poller, applySpy };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
  setCloudMode(false);
  vi.restoreAllMocks();
});

describe('CloudPoller: what it applies', () => {
  it('applies a message only when that type has a new ts, and sends the key header', async () => {
    let call = 0;
    const fetchFn = vi.fn(async (_url: unknown, _init?: RequestInit) => {
      call += 1;
      // health ts changes every call; person ts changes only on the 3rd call
      return json(200, body([health(T0 + call), person(call >= 3 ? 2 : 1)]));
    });
    const { poller, applySpy } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(applySpy.mock.calls.map((c) => c[0].type)).toEqual(['health', 'person']);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); // call 2: health new, person same
    expect(applySpy.mock.calls.map((c) => c[0].type)).toEqual(['health', 'person', 'health']);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); // call 3: both new
    expect(applySpy.mock.calls.map((c) => c[0].type)).toEqual(['health', 'person', 'health', 'health', 'person']);
    const init = fetchFn.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)[KEY_HEADER]).toBe('test-key');
    expect(init.cache).toBe('no-store');
    poller.stop();
  });

  it('keeps the same arrival time for an unchanged state, so the person goes stale (windows doubled in cloud mode)', async () => {
    setCloudMode(true);
    expect(freshnessScale()).toBe(2);
    let n = 0;
    const fetchFn = vi.fn(async () => {
      n += 1;
      return json(200, body([health(T0 + n * 1000), person(T0)])); // person never changes
    });
    const { store, poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    const arrived = store.getState().person!.at;
    await vi.advanceTimersByTimeAsync(2500);
    const s = store.getState();
    expect(s.conn.status).toBe('open');
    expect(s.person!.at).toBe(arrived); // not refreshed by the repeats
    expect(fresh(s.health, s, Date.now(), STALE_AFTER_MS.health)).toBe(true); // health keeps changing
    expect(fresh(s.person, s, arrived + 2900, STALE_AFTER_MS.person)).toBe(true); // 3000 ms window
    expect(fresh(s.person, s, arrived + 3100, STALE_AFTER_MS.person)).toBe(false);
    expect(vitalsMaxAgeMs()).toBe(6000);
    poller.stop();
  });

  it('counts a message that breaks the contract once, not at every poll', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchFn = vi.fn(async () => json(200, body([{ type: 'person', ts: T0 }])));
    const { store, poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchFn.mock.calls.length).toBeGreaterThan(3);
    expect(store.getState().rejected).toBe(1);
    expect(store.getState().person).toBeNull();
    poller.stop();
  });
});

describe('CloudPoller: connection state', () => {
  it('is connecting at start and open after the first good poll', async () => {
    const fetchFn = vi.fn(async () => json(200, body([health(T0)])));
    const { store, poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    expect(store.getState().conn.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().conn.status).toBe('open');
    poller.stop();
  });

  it('goes closed after 3 failed polls, backs off, and returns to open on success', async () => {
    let failing = true;
    const fetchFn = vi.fn(async () => {
      if (failing) throw new TypeError('network down');
      return json(200, body([health(T0)]));
    });
    const { store, poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().conn.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(store.getState().conn.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    const closed = store.getState().conn;
    expect(closed.status).toBe('closed');
    expect(closed.attempts).toBe(FAILS_TO_CLOSE);
    expect(closed.retryAt).toBe(Date.now() + 500);
    failing = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(store.getState().conn.status).toBe('open');
    expect(store.getState().conn.attempts).toBe(0);
    poller.stop();
  });

  it('backs off up to 5000 ms while down', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('down');
    });
    const { store, poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(60_000);
    const c = store.getState().conn;
    expect(c.status).toBe('closed');
    expect(c.retryAt! - Date.now()).toBeLessThanOrEqual(5000);
    const before = fetchFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchFn.mock.calls.length - before).toBeLessThanOrEqual(3); // about one every 5 s
    poller.stop();
  });

  it('treats a poll that hangs as failed after 3 s and closes after 6 s without a good poll', async () => {
    const fetchFn = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
        }),
    );
    const { store, poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS - 1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(store.getState().conn.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(1); // 1st poll times out
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + POLL_TIMEOUT_MS); // 2nd poll times out at about 6.4 s
    expect(store.getState().conn.status).toBe('closed');
    expect(fetchFn.mock.calls.length).toBeLessThan(FAILS_TO_CLOSE + 1);
    poller.stop();
  });

  it('401: goes closed at once and then asks only every 5 s; recovers when the key is accepted', async () => {
    let status = 401;
    const fetchFn = vi.fn(async (_url: unknown, _init?: RequestInit) => (status === 401 ? json(401, { ok: false }) : json(200, body([health(T0)]))));
    const { store, poller } = setup(fetchFn as unknown as typeof fetch, null);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().conn.status).toBe('closed');
    expect(store.getState().conn.retryAt).toBe(Date.now() + KEY_REJECTED_RETRY_MS);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((fetchFn.mock.calls[0]![1] as RequestInit).headers).toEqual({}); // no key, no header
    await vi.advanceTimersByTimeAsync(KEY_REJECTED_RETRY_MS - 100);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(store.getState().conn.status).toBe('closed');
    status = 200;
    await vi.advanceTimersByTimeAsync(KEY_REJECTED_RETRY_MS);
    expect(store.getState().conn.status).toBe('open');
    poller.stop();
  });

  it('503 counts as a failed poll', async () => {
    const fetchFn = vi.fn(async () => json(503, { ok: false }));
    const { store, poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    expect(store.getState().conn.status).toBe('closed');
    poller.stop();
  });

  it('stop() ends polling', async () => {
    const fetchFn = vi.fn(async () => json(200, body([health(T0)])));
    const { poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(1000);
    poller.stop();
    const n = fetchFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchFn.mock.calls.length).toBe(n);
  });

  it('sendRelearn() sends nothing and returns false', async () => {
    const fetchFn = vi.fn(async () => json(200, body([])));
    const { poller } = setup(fetchFn as unknown as typeof fetch);
    expect(poller.sendRelearn()).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('CloudPoller: a silent publisher is not a connected monitor', () => {
  it('audit check: the same normal alert replayed for 60 s from a silent laptop is never live', async () => {
    const fetchFn = vi.fn(async () => json(200, body([normalAlert(T0), health(T0)], 60_000)));
    const { store, poller, applySpy } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(60_000);
    const s = store.getState();
    expect(s.conn.status).not.toBe('open');
    expect(s.conn.status).toBe('closed');
    expect(s.conn.reason).toBe('publisher_silent');
    expect(alertView(s, Date.now()).kind).not.toBe('live');
    expect(applySpy).not.toHaveBeenCalled();
    poller.stop();
  });

  it('first poll with hours-old state and a silent publisher applies nothing and is not open', async () => {
    const old = T0 - 3 * 3600_000;
    const fetchFn = vi.fn(async () => json(200, body([normalAlert(old), health(old), person(old)], 3 * 3600_000)));
    const { store, poller, applySpy } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(applySpy).not.toHaveBeenCalled();
    expect(store.getState().conn.status).not.toBe('open');
    expect(store.getState().person).toBeNull();
    expect(store.getState().alert).toBeNull();
    poller.stop();
  });

  it('a publisher seen 500 ms ago is connected, and a normal alert is live', async () => {
    const fetchFn = vi.fn(async () => json(200, body([normalAlert(T0), health(T0)], 500)));
    const { store, poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().conn.status).toBe('open');
    expect(alertView(store.getState(), Date.now()).kind).toBe('live');
    poller.stop();
  });

  it('missing, null or non-numeric publisher fields mean not connected', async () => {
    const replies: Array<Record<string, unknown>> = [
      body([health(T0)], null), // publisher_last_seen_ms null
      (() => { const b = body([health(T0)]); delete (b as Record<string, unknown>).publisher_last_seen_ms; return b; })(),
      (() => { const b = body([health(T0)]); delete (b as Record<string, unknown>).server_time; return b; })(),
      body([health(T0)], 500, { server_time: 'now' }),
      body([health(T0)], 500, { publisher_last_seen_ms: Number.NaN }),
    ];
    for (const reply of replies) {
      const fetchFn = vi.fn(async () => json(200, reply));
      const { store, poller, applySpy } = setup(fetchFn as unknown as typeof fetch);
      poller.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().conn.status).toBe('closed');
      expect(applySpy).not.toHaveBeenCalled();
      poller.stop();
    }
  });

  it('fresh, then silent, then fresh again: reopens and applies what was never applied', async () => {
    let phase: 'fresh1' | 'silent' | 'fresh2' = 'fresh1';
    const fetchFn = vi.fn(async () => {
      if (phase === 'fresh1') return json(200, body([health(1), person(1), normalAlert(T0)], 500));
      if (phase === 'silent') return json(200, body([health(2), person(2), normalAlert(T0)], 20_000));
      return json(200, body([health(3), person(2), normalAlert(T0)], 500)); // person ts 2 was only ever seen while silent
    });
    const { store, poller, applySpy } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().conn.status).toBe('open');
    phase = 'silent';
    await vi.advanceTimersByTimeAsync(3500); // several polls
    expect(store.getState().conn.status).toBe('closed');
    expect(alertView(store.getState(), Date.now()).kind).not.toBe('live');
    expect(applySpy.mock.calls.map((c) => c[0].type + ':' + c[0].ts)).toEqual(['health:1', 'person:1', 'alert:' + T0]);
    phase = 'fresh2';
    await vi.advanceTimersByTimeAsync(1000); // silent polls come once a second
    const s = store.getState();
    expect(s.conn.status).toBe('open');
    expect(s.conn.reason).toBeNull();
    expect(s.person!.msg.ts).toBe(2);
    expect(s.health!.msg.ts).toBe(3);
    poller.stop();
  });

  it('asks once a second while the monitor is silent', async () => {
    const fetchFn = vi.fn(async () => json(200, body([health(T0)], 60_000)));
    const { poller } = setup(fetchFn as unknown as typeof fetch);
    poller.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchFn.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(fetchFn.mock.calls.length).toBeLessThanOrEqual(11);
    poller.stop();
  });
});

describe('ConnectionBanner copy', () => {
  const render = (store: Store) => renderToStaticMarkup(createElement(ConnectionBanner, { state: store.getState(), now: Date.now() }));

  it('family link, silent publisher: says the monitor stopped, not "Connecting" or "this laptop"', () => {
    setCloudMode(true);
    const store = new Store(T0);
    store.setConnection('closed', T0, { attempts: 1, retryAt: T0 + 1000, reason: 'publisher_silent' });
    const html = render(store);
    expect(html).toContain('The monitor at home has stopped sending updates');
    expect(html).toContain('Readings and alerts below are not current. This page reconnects by itself.');
    expect(html).not.toContain('Connecting to the monitor');
    expect(html).not.toContain('this laptop');
  });

  it('family link, 401: says the link is not valid', () => {
    setCloudMode(true);
    const store = new Store(T0);
    store.setConnection('closed', T0, { attempts: 1, retryAt: T0 + 5000, reason: 'key_rejected' });
    const html = render(store);
    expect(html).toContain('This link is not valid');
    expect(html).toContain('Ask for the family link again and open the full link.');
  });

  it('laptop copy is unchanged', () => {
    const store = new Store(T0);
    store.setConnection('closed', T0 + 5000, { attempts: 3, retryAt: T0 + 9000 });
    expect(render(store)).toContain('Connecting to the monitor');
    expect(render(store)).toContain('Is the server running on this laptop?');
  });
});

describe('freshness scale', () => {
  it('is 1 on the laptop and doubles every window in cloud mode', () => {
    const store = new Store(T0);
    store.setConnection('open', T0);
    store.apply({ type: 'alert', ts: T0, level: 'warning', reason: 'still_too_long', message: 'm', location: null, since_ts: T0, escalates_at_ts: T0 + 9000, history: [], still_alerts_paused: false }, T0);
    expect(vitalsMaxAgeMs()).toBe(3000);
    expect(alertView(store.getState(), T0 + 5000).kind).toBe('no-data');
    setCloudMode(true);
    expect(vitalsMaxAgeMs()).toBe(6000);
    expect(alertView(store.getState(), T0 + 5000).kind).toBe('live');
    expect(alertView(store.getState(), T0 + 7100).kind).toBe('no-data');
  });
});

describe('view key', () => {
  const mk = (search: string, stored: string | null = null) => {
    const mem = new Map<string, string>();
    if (stored) mem.set('presense-view-key', stored);
    const replaceUrl = vi.fn();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    return { mem, replaceUrl, deps: { search, pathname: '/', hash: '#top', storage, replaceUrl } };
  };

  it('takes ?k=, stores it for the tab and removes it from the address bar, keeping other params', () => {
    const { mem, replaceUrl, deps } = mk('?k=secret-1&cloud=1');
    expect(takeViewKey(deps)).toBe('secret-1');
    expect(mem.get('presense-view-key')).toBe('secret-1');
    expect(replaceUrl).toHaveBeenCalledWith('/?cloud=1#top');
  });

  it('leaves a clean address when k was the only parameter', () => {
    const { replaceUrl, deps } = mk('?k=abc');
    takeViewKey(deps);
    expect(replaceUrl).toHaveBeenCalledWith('/#top');
  });

  it('reads the stored key when the address has none, and does not touch the address', () => {
    const { replaceUrl, deps } = mk('', 'from-storage');
    expect(takeViewKey(deps)).toBe('from-storage');
    expect(replaceUrl).not.toHaveBeenCalled();
  });

  it('returns null with no key anywhere, and survives blocked storage', () => {
    expect(takeViewKey(mk('').deps)).toBeNull();
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    const replaceUrl = vi.fn();
    expect(takeViewKey({ search: '?k=x', pathname: '/', hash: '', storage: blocked, replaceUrl })).toBe('x');
    expect(replaceUrl).toHaveBeenCalledWith('/');
    expect(takeViewKey({ search: '', pathname: '/', hash: '', storage: blocked, replaceUrl })).toBeNull();
  });
});

describe('transport choice', () => {
  it('uses the poller off the laptop, or with cloud=1; the WebSocket on localhost otherwise', () => {
    expect(useCloudTransport('localhost', '')).toBe(false);
    expect(useCloudTransport('127.0.0.1', '?ws=ws://x:1')).toBe(false);
    expect(useCloudTransport('[::1]', '')).toBe(false);
    expect(useCloudTransport('localhost', '?cloud=1')).toBe(true);
    expect(useCloudTransport('127.0.0.1', '?k=a&cloud=1')).toBe(true);
    expect(useCloudTransport('localhost', '?cloud=0')).toBe(false);
    expect(useCloudTransport('presense.vercel.app', '')).toBe(true);
    expect(useCloudTransport('192.168.1.5', '')).toBe(true);
  });
});
