import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SCAN_BIN_COUNT } from '@wth/contract';
import type { SerialSource } from '../src/hub/serial-source.js';
import { createTcpSource, DEFAULT_TCP_PORT, openTcp, parseTcpTarget, TCP_IDLE_TIMEOUT_MS, TCP_RETRY_MS } from '../src/hub/tcp-source.js';
import { memoryLogger } from '../src/log.js';
import type { SourceEvent } from '../src/source.js';

// Real sockets and real (short) timers: net does not run on vitest's fake clock.

const status = (ms: number) =>
  JSON.stringify({ t: 'status', ms, lidar: true, lidar_hz: 6.1, lidar_baud: 115200, radar_paired: true, radar_age_ms: 180, doors: [], fw: '0.2.0' });
const radar = (ms: number) =>
  JSON.stringify({ t: 'radar', ms, node: 1, occ: 'occupied', heart: 71.4, breath: 14.2, dist_mm: 820, tx_mm: -40, ty_mm: 815, targets: 1, frames: 4410 });
const scan = (ms: number) => JSON.stringify({ t: 'scan', ms, mm: Array.from({ length: SCAN_BIN_COUNT }, (_, i) => i) });
const kinds = (events: SourceEvent[]) => events.map((e) => (e.kind === 'hub-line' ? `line:${e.line.t}` : e.kind));

async function waitFor(cond: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A tiny stand-in hub: records the sockets it accepted. */
class FakeHub {
  server: Server = createServer((s) => {
    this.sockets.push(s);
    s.on('error', () => {});
  });
  sockets: Socket[] = [];
  async listen(port = 0): Promise<number> {
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r));
    return (this.server.address() as AddressInfo).port;
  }
  get open(): number {
    return this.sockets.filter((s) => !s.destroyed).length;
  }
  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

const resources = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout' || r === 'TCPSocketWrap' || r === 'TCPServerWrap').length;

describe('TcpSource (real local TCP server)', () => {
  const hubs: FakeHub[] = [];
  const sources: SerialSource[] = [];
  afterEach(async () => {
    for (const s of sources.splice(0)) await s.stop();
    for (const h of hubs.splice(0)) await h.close();
  });

  async function setup(opts: { idleTimeoutMs?: number; hubOfflineAfterMs?: number; port?: number } = {}) {
    const hub = new FakeHub();
    hubs.push(hub);
    const port = opts.port ?? (await hub.listen());
    const events: SourceEvent[] = [];
    const log = memoryLogger();
    const src = createTcpSource({
      host: '127.0.0.1',
      port,
      hubOfflineAfterMs: opts.hubOfflineAfterMs ?? 3000,
      retryMs: 40,
      ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
      logger: log,
    });
    sources.push(src);
    src.start((e) => events.push(e));
    return { hub, port, src, events, log };
  }

  it('accepts hub lines, keeps source id "serial", and logs as tcp', async () => {
    const { hub, src, events, log } = await setup();
    await waitFor(() => hub.sockets.length === 1, 'connection');
    hub.sockets[0]!.write(`${status(1000)}\n${radar(1010)}\n${scan(1050)}\n`);
    await waitFor(() => events.length === 4, 'four events');
    expect(kinds(events)).toEqual(['hub-online', 'line:status', 'line:radar', 'line:scan']);
    expect(src.stats).toEqual({ accepted: 3, rejected: 0 });
    expect(src.id).toBe('serial');
    expect(src.isOnline).toBe(true);
    expect(log.lines.some((l) => l.startsWith('INFO tcp: connected to 127.0.0.1:'))).toBe(true);
    expect(log.lines).toContain('INFO tcp: hub online');
  });

  it('reassembles a line cut across two TCP chunks', async () => {
    const { hub, src, events } = await setup();
    await waitFor(() => hub.sockets.length === 1, 'connection');
    const line = scan(2000);
    hub.sockets[0]!.write(line.slice(0, 700));
    await sleep(40); // the first chunk is on the wire and read before the second is sent
    expect(events).toEqual([]);
    hub.sockets[0]!.write(`${line.slice(700)}\n`);
    await waitFor(() => events.length === 2, 'the scan');
    expect(kinds(events)).toEqual(['hub-online', 'line:scan']);
    expect(src.stats).toEqual({ accepted: 1, rejected: 0 });
  });

  it('skips `#` diagnostics: not rejected, not proof the hub is alive', async () => {
    const { hub, src, events } = await setup();
    await waitFor(() => hub.sockets.length === 1, 'connection');
    hub.sockets[0]!.write('# boot: hub fw 0.3.0\n  # counters: scans=0\n');
    await waitFor(() => src.diagnosticLines === 2, 'two diagnostics');
    expect(events).toEqual([]);
    expect(src.stats).toEqual({ accepted: 0, rejected: 0 });
    expect(src.isOnline).toBe(false);
    hub.sockets[0]!.write(`${status(1)}\n`);
    await waitFor(() => events.length === 2, 'status');
    expect(kinds(events)).toEqual(['hub-online', 'line:status']);
  });

  it('counts garbage as rejected and goes on', async () => {
    const { hub, src, events } = await setup();
    await waitFor(() => hub.sockets.length === 1, 'connection');
    hub.sockets[0]!.write(`not json\n${status(1)}\n`);
    await waitFor(() => events.length === 2, 'status');
    expect(src.stats).toEqual({ accepted: 1, rejected: 1 });
  });

  it('the server closing the socket marks the hub offline, then it reconnects and comes back online', async () => {
    const { hub, src, events } = await setup();
    await waitFor(() => hub.sockets.length === 1, 'connection');
    hub.sockets[0]!.write(`${status(1)}\n`);
    await waitFor(() => src.isOnline, 'online');
    hub.sockets[0]!.end();
    await waitFor(() => !src.isOnline, 'offline');
    expect(kinds(events)).toEqual(['hub-online', 'line:status', 'hub-offline']);
    await waitFor(() => hub.sockets.length === 2, 'a second connection');
    hub.sockets[1]!.write(`${radar(5)}\n`);
    await waitFor(() => src.isOnline, 'online again');
    expect(kinds(events).slice(3)).toEqual(['hub-online', 'line:radar']);
  });

  it('connection refused retries and does not throw; it connects once the hub appears', async () => {
    const probe = new FakeHub();
    const port = await probe.listen();
    await probe.close(); // nothing listens on `port` now
    const { src, events, log } = await setup({ port });
    await waitFor(() => log.lines.filter((l) => l.includes('cannot connect to')).length >= 3, 'three failed attempts');
    expect(log.lines.find((l) => l.includes('cannot connect to'))).toMatch(new RegExp(`^ERROR tcp: cannot connect to 127\\.0\\.0\\.1:${port}: .*ECONNREFUSED.*retrying in 40 ms$`));
    expect(events).toEqual([]);
    expect(src.isOnline).toBe(false);
    const hub = new FakeHub();
    hubs.push(hub);
    await hub.listen(port);
    await waitFor(() => hub.sockets.length === 1, 'connection once the hub is up');
    hub.sockets[0]!.write(`${status(9)}\n`);
    await waitFor(() => src.isOnline, 'online');
  });

  it('destroys a connection that is silent past the idle timeout, and reconnects', async () => {
    const { hub, src, events, log } = await setup({ idleTimeoutMs: 150, hubOfflineAfterMs: 5000 });
    await waitFor(() => hub.sockets.length === 1, 'connection');
    hub.sockets[0]!.write(`${status(1)}\n`);
    await waitFor(() => src.isOnline, 'online');
    // the hub says nothing more; the socket stays open on its side (a half-open link)
    await waitFor(() => !src.isOnline, 'offline after the idle timeout', 2000);
    expect(log.lines.some((l) => l.includes('no data for 150 ms'))).toBe(true);
    expect(kinds(events)).toEqual(['hub-online', 'line:status', 'hub-offline']);
    await waitFor(() => hub.sockets.length === 2, 'a second connection');
    hub.sockets[1]!.write(`${status(2)}\n`);
    await waitFor(() => src.isOnline, 'online again');
  });

  it('a hub that keeps sending is not cut off by the idle timeout', async () => {
    const { hub, src } = await setup({ idleTimeoutMs: 150 });
    await waitFor(() => hub.sockets.length === 1, 'connection');
    for (let i = 0; i < 8; i++) {
      hub.sockets[0]!.write(`${status(i)}\n`);
      await sleep(50);
    }
    expect(src.isOnline).toBe(true);
    expect(hub.sockets.length).toBe(1);
  });

  it('stop() closes the socket, stops retrying, and leaves no sockets or timers behind', async () => {
    const before = resources();
    const { hub, src } = await setup({ idleTimeoutMs: 150 });
    await waitFor(() => hub.sockets.length === 1, 'connection');
    hub.sockets[0]!.write(`${status(1)}\n`);
    await waitFor(() => src.isOnline, 'online');
    await src.stop();
    await waitFor(() => hub.open === 0, 'the server side to see the close');
    await sleep(300); // longer than the idle timeout and several retry periods
    expect(hub.sockets.length).toBe(1);
    expect(src.isOnline).toBe(false);
    await hub.close();
    await sleep(20);
    expect(resources()).toBeLessThanOrEqual(before);
  });

  it('stop() while the hub is down cancels the retry timer', async () => {
    const probe = new FakeHub();
    const port = await probe.listen();
    await probe.close();
    const before = resources();
    const { src, log } = await setup({ port });
    await waitFor(() => log.lines.some((l) => l.includes('cannot connect to')), 'a failed attempt');
    await src.stop();
    const n = log.lines.length;
    await sleep(200);
    expect(log.lines.length).toBe(n);
    expect(resources()).toBeLessThanOrEqual(before);
  });
});

describe('openTcp', () => {
  it('rejects when the connection is refused', async () => {
    const probe = new FakeHub();
    const port = await probe.listen();
    await probe.close();
    await expect(openTcp('127.0.0.1', port)).rejects.toThrow(/ECONNREFUSED/);
  });

  it('rejects a name that does not resolve', async () => {
    await expect(openTcp('no-such-host.invalid', 8788)).rejects.toThrow();
  });
});

describe('parseTcpTarget', () => {
  it('defaults the port', () => {
    expect(parseTcpTarget('presense-hub.local')).toEqual({ host: 'presense-hub.local', port: DEFAULT_TCP_PORT });
    expect(DEFAULT_TCP_PORT).toBe(8788);
  });
  it('reads host:port and bracketed IPv6', () => {
    expect(parseTcpTarget('192.168.1.50:9000')).toEqual({ host: '192.168.1.50', port: 9000 });
    expect(parseTcpTarget('[fe80::1]:9000')).toEqual({ host: 'fe80::1', port: 9000 });
    expect(parseTcpTarget('[::1]')).toEqual({ host: '::1', port: DEFAULT_TCP_PORT });
    expect(parseTcpTarget(' h:1 ')).toEqual({ host: 'h', port: 1 });
    expect(parseTcpTarget('h:65535').port).toBe(65535);
  });
  it('rejects an empty host, a bad port and an unbracketed IPv6 address', () => {
    for (const bad of ['', '  ', ':8788', 'h:', 'h:0', 'h:65536', 'h:-1', 'h:80x', 'h:1.5', 'fe80::1', 'a b', 'a/b', '[::1', '[::1]x', '[]:1']) {
      expect(() => parseTcpTarget(bad), JSON.stringify(bad)).toThrow(/--tcp/);
    }
  });
});

describe('constants', () => {
  it('idle timeout is 5 s and TCP retries every 1 s', () => {
    expect(TCP_IDLE_TIMEOUT_MS).toBe(5000);
    expect(TCP_RETRY_MS).toBe(1000);
  });
});
