import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCAN_BIN_COUNT, type HubLine } from '@wth/contract';
import { LineSplitter, MAX_LINE_CHARS } from '../src/hub/line-splitter.js';
import { ReplaySource } from '../src/hub/replay-source.js';
import { SerialSource, type HubPort } from '../src/hub/serial-source.js';
import { memoryLogger } from '../src/log.js';
import type { SourceEvent } from '../src/source.js';

const status = (ms: number) =>
  JSON.stringify({ t: 'status', ms, lidar: true, lidar_hz: 6.1, lidar_baud: 115200, radar_paired: true, radar_age_ms: 180, doors: [], fw: '0.2.0' });
const radar = (ms: number) =>
  JSON.stringify({ t: 'radar', ms, node: 1, occ: 'occupied', heart: 71.4, breath: 14.2, dist_mm: 820, tx_mm: -40, ty_mm: 815, targets: 1, frames: 4410 });
const scan = (ms: number) => JSON.stringify({ t: 'scan', ms, mm: Array.from({ length: SCAN_BIN_COUNT }, (_, i) => i) });

/** Lets queued stream events run while timers are faked. */
const flush = () => vi.advanceTimersByTimeAsync(1);

const kinds = (events: SourceEvent[]) => events.map((e) => (e.kind === 'hub-line' ? `line:${e.line.t}` : e.kind));

describe('LineSplitter', () => {
  it('joins lines split across chunks, handles CRLF, skips blank lines', () => {
    const s = new LineSplitter();
    expect(s.push('{"a":1}\r\n{"b"')).toEqual(['{"a":1}']);
    expect(s.push(':2}\n\n\n{"c":3}\n')).toEqual(['{"b":2}', '{"c":3}']);
  });

  it('keeps a multi-byte character split across chunks intact', () => {
    const s = new LineSplitter();
    const bytes = Buffer.from('{"fw":"é"}\n');
    const cut = bytes.indexOf(0xc3) + 1;
    expect(s.push(bytes.subarray(0, cut))).toEqual([]);
    expect(s.push(bytes.subarray(cut))).toEqual(['{"fw":"é"}']);
  });

  it('drops a line that never ends instead of growing forever', () => {
    const s = new LineSplitter();
    s.push('x'.repeat(MAX_LINE_CHARS + 10));
    expect(s.overflows).toBe(1);
    // the rest of that dropped line is skipped, the next line is fine
    expect(s.push('tail\n{"ok":1}\n')).toEqual(['{"ok":1}']);
  });

  it('flush returns null while an oversized line is being dropped (its tail is not a line)', () => {
    const s = new LineSplitter();
    s.push('x'.repeat(MAX_LINE_CHARS + 10));
    expect(s.overflows).toBe(1);
    s.push('more of the same dropped line'); // still no newline
    expect(s.flush()).toBeNull();
    // and a later line is unaffected
    expect(s.push('{"ok":1}\n')).toEqual(['{"ok":1}']);
  });

  it('flush returns a truncated last line', () => {
    const s = new LineSplitter();
    s.push('{"t":"status","ms":1');
    expect(s.flush()).toBe('{"t":"status","ms":1');
    expect(s.flush()).toBeNull();
  });
});

describe('SerialSource (in-memory stream)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function make(opts: { retryMs?: number } = {}) {
    const port = new PassThrough() as unknown as HubPort;
    const events: SourceEvent[] = [];
    const log = memoryLogger();
    const src = new SerialSource({
      path: '/dev/fake',
      hubOfflineAfterMs: 3000,
      logger: log,
      open: async () => port,
      ...opts,
    });
    src.start((e) => events.push(e));
    return { port: port as unknown as PassThrough, src, events, log };
  }

  it('delivers valid lines, counts garbage and a truncated line, and never crashes', async () => {
    const { port, src, events } = make();
    await flush();
    port.write(`${status(1000)}\n`);
    port.write('this is not json\n');
    port.write('{"t":"status","ms":12'); // truncated, completed by the next newline
    port.write('\n');
    port.write(`${radar(1010)}\n`);
    port.write('\u0000\u0001�\n');
    port.write(`${scan(1050).slice(0, 200)}\n`); // a truncated scan
    port.write(`${scan(1060)}\n`);
    await flush();
    expect(kinds(events)).toEqual(['hub-online', 'line:status', 'line:radar', 'line:scan']);
    expect(src.stats).toEqual({ accepted: 3, rejected: 4 });
    expect(src.isOnline).toBe(true);
    await src.stop();
  });

  it('skips `#` diagnostic lines: not data, not rejected, not proof the hub is alive', async () => {
    const { port, src, events } = make();
    await flush();
    port.write('# boot: hub fw 0.2.0\n');
    port.write('  # counters: scans=0\n');
    await flush();
    expect(events).toEqual([]);
    expect(src.diagnosticLines).toBe(2);
    expect(src.stats).toEqual({ accepted: 0, rejected: 0 });
    expect(src.isOnline).toBe(false);
    port.write(`${status(1)}\n`);
    await flush();
    expect(kinds(events)).toEqual(['hub-online', 'line:status']);
    await src.stop();
  });

  it('delivers door lines and reads a 0.1.0 status as having no doors', async () => {
    const { port, src, events } = make();
    await flush();
    port.write('{"t":"door","ms":12400,"door":1,"crossings":7}\n');
    port.write('{"t":"status","ms":1,"lidar":true,"lidar_hz":6,"lidar_baud":115200,"radar_paired":true,"radar_age_ms":1,"fw":"0.1.0"}\n');
    await flush();
    expect(kinds(events)).toEqual(['hub-online', 'line:door', 'line:status']);
    const st = events[2];
    expect(st && st.kind === 'hub-line' && st.line.t === 'status' ? st.line.doors : null).toEqual([]);
    await src.stop();
  });

  it('reassembles a line that arrives in tiny pieces', async () => {
    const { port, events, src } = make();
    await flush();
    const line = `${status(5)}\n`;
    for (const ch of line) port.write(ch);
    await flush();
    expect(kinds(events)).toEqual(['hub-online', 'line:status']);
    await src.stop();
  });

  it('reports the hub offline after 3 s without a valid line, and online again when one arrives', async () => {
    const { port, events, src } = make();
    await flush();
    port.write(`${status(1)}\n`);
    await flush();
    await vi.advanceTimersByTimeAsync(2900);
    expect(src.isOnline).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(src.isOnline).toBe(false);
    expect(kinds(events)).toEqual(['hub-online', 'line:status', 'hub-offline']);
    port.write(`${radar(9)}\n`);
    await flush();
    expect(kinds(events).slice(3)).toEqual(['hub-online', 'line:radar']);
    await src.stop();
  });

  it('garbage alone does not keep the hub "online"', async () => {
    const { port, events, src } = make();
    await flush();
    port.write(`${status(1)}\n`);
    await flush();
    for (let i = 0; i < 6; i++) {
      port.write('noise\n');
      await vi.advanceTimersByTimeAsync(700);
    }
    expect(kinds(events)).toContain('hub-offline');
    expect(src.stats.rejected).toBe(6);
    await src.stop();
  });

  it('a lost port reports offline and reopens after retryMs', async () => {
    const ports = [new PassThrough(), new PassThrough()];
    let opened = 0;
    const events: SourceEvent[] = [];
    const src = new SerialSource({
      path: '/dev/fake',
      hubOfflineAfterMs: 3000,
      retryMs: 500,
      logger: memoryLogger(),
      open: async () => ports[opened++] as unknown as HubPort,
    });
    src.start((e) => events.push(e));
    await flush();
    ports[0]!.write(`${status(1)}\n`);
    await flush();
    ports[0]!.destroy();
    await flush();
    expect(kinds(events)).toEqual(['hub-online', 'line:status', 'hub-offline']);
    await vi.advanceTimersByTimeAsync(600);
    expect(opened).toBe(2);
    ports[1]!.write(`${status(2)}\n`);
    await flush();
    expect(kinds(events).slice(3)).toEqual(['hub-online', 'line:status']);
    await src.stop();
  });

  it('retries when the port cannot be opened', async () => {
    let tries = 0;
    const log = memoryLogger();
    const src = new SerialSource({
      path: '/dev/missing',
      hubOfflineAfterMs: 3000,
      retryMs: 1000,
      logger: log,
      open: async () => {
        tries++;
        throw new Error('no such device');
      },
    });
    src.start(() => {});
    await vi.advanceTimersByTimeAsync(3500);
    expect(tries).toBeGreaterThanOrEqual(3);
    expect(log.lines.some((l) => l.includes('no such device'))).toBe(true);
    await src.stop();
    const n = tries;
    await vi.advanceTimersByTimeAsync(5000);
    expect(tries).toBe(n);
  });
});

describe('ReplaySource (in-memory stream)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const input = (lines: string[]) => () => Readable.from([lines.join('\n') + '\n']);

  function make(lines: string[], extra: { speed?: number; loop?: boolean } = {}) {
    const events: SourceEvent[] = [];
    const src = new ReplaySource({ input: input(lines), hubOfflineAfterMs: 3000, logger: memoryLogger(), ...extra });
    void src.start((e) => events.push(e));
    return { src, events };
  }

  it('plays lines at their original timing', async () => {
    const { events, src } = make([status(1000), radar(1250), scan(1300), status(2000)]);
    await vi.advanceTimersByTimeAsync(1);
    expect(kinds(events)).toEqual(['hub-online', 'line:status']);
    await vi.advanceTimersByTimeAsync(240);
    expect(kinds(events)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(kinds(events).slice(2)).toEqual(['line:radar']);
    await vi.advanceTimersByTimeAsync(50);
    expect(kinds(events).slice(3)).toEqual(['line:scan']);
    await vi.advanceTimersByTimeAsync(600);
    expect(kinds(events)).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(120);
    expect(kinds(events).slice(4)).toEqual(['line:status']);
    src.stop();
  });

  it('speed 2 halves the gaps', async () => {
    const { events, src } = make([status(0), status(1000)], { speed: 2 });
    await vi.advanceTimersByTimeAsync(450);
    expect(kinds(events)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(kinds(events)).toHaveLength(3);
    src.stop();
  });

  it('counts and skips garbage and truncated lines without delaying', async () => {
    const { events, src } = make([status(0), 'garbage', '{"t":"radar","ms":5', radar(100)]);
    await vi.advanceTimersByTimeAsync(101);
    expect(kinds(events)).toEqual(['hub-online', 'line:status', 'line:radar']);
    expect(src.stats).toEqual({ accepted: 2, rejected: 2 });
    src.stop();
  });

  it('goes quiet at the end of the file and the hub then reads offline', async () => {
    const { events, src } = make([status(0), status(100)]);
    await vi.advanceTimersByTimeAsync(150);
    expect(src.isOnline).toBe(true);
    await vi.advanceTimersByTimeAsync(3100);
    expect(kinds(events).at(-1)).toBe('hub-offline');
    src.stop();
  });

  it('loops when asked, and a hub clock reset does not stall it', async () => {
    const { events, src } = make([status(5000), status(5200)], { loop: true });
    await vi.advanceTimersByTimeAsync(1000);
    const lines = events.filter((e) => e.kind === 'hub-line') as Array<Extract<SourceEvent, { kind: 'hub-line' }>>;
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.every((l): boolean => (l.line as HubLine).t === 'status')).toBe(true);
    src.stop();
  });

  it('stop() ends playback', async () => {
    const { events, src } = make([status(0), status(1000), status(2000)]);
    await vi.advanceTimersByTimeAsync(10);
    src.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(kinds(events)).toEqual(['hub-online', 'line:status']);
  });

  it('survives an unreadable file', async () => {
    const log = memoryLogger();
    const src = new ReplaySource({ file: '/no/such/file.jsonl', hubOfflineAfterMs: 3000, logger: log });
    await src.start(() => {});
    expect(log.lines.some((l) => l.startsWith('ERROR'))).toBe(true);
  });
});
