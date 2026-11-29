import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { parseServerMessage, serverInvariantViolations, type ServerMessage } from '@wth/contract';
import { HubBridge } from '../src/bridge.js';
import { RuleAlertEngine } from '../src/alert/engine.js';
import type { AlertInput } from '../src/seams.js';
import { loadConfig, mockConfig } from '../src/config.js';
import { memoryLogger, silentLogger } from '../src/log.js';
import { MockSource } from '../src/mock/mock-source.js';
import { startServer, type RunningServer } from '../src/server.js';
import type { Source, SourceListener } from '../src/source.js';

const config = loadConfig();

const statusLine = (over: Record<string, unknown> = {}) => ({
  t: 'status' as const, ms: 1, lidar: true, lidar_hz: 6, lidar_baud: 115200, radar_paired: true, radar_age_ms: 100, doors: [] as Array<{ id: number; age_ms: number; blocked: boolean }>, fw: '0.2.0', ...over,
});
const radarLine = (over: Record<string, unknown> = {}) => ({
  t: 'radar' as const, ms: 1, node: 1, occ: 'occupied' as const, heart: 70, breath: 15, dist_mm: 800, tx_mm: 0, ty_mm: 800, targets: 1, motion: 3 as number | null, frames: 1, ...over,
});

describe('HubBridge (serve mode, no tracker)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function make() {
    const out: ServerMessage[] = [];
    const bridge = new HubBridge({ config, sourceId: 'serial', emit: (m) => out.push(m), logger: silentLogger });
    bridge.start();
    const last = <K extends ServerMessage['type']>(t: K) => [...out].reverse().find((m): m is Extract<ServerMessage, { type: K }> => m.type === t);
    return { bridge, out, last };
  }

  it('starts with room learning, hub offline, vitals unknown with no age', () => {
    const { last, bridge } = make();
    expect(last('room')).toMatchObject({ status: 'learning', outline: [] });
    expect(last('health')).toMatchObject({ hub: 'offline', lidar: 'offline', radar: 'offline', source: 'serial' });
    expect(last('vitals')).toMatchObject({ occupancy: 'unknown', heart_bpm: null, age_ms: null });
    bridge.stop();
  });

  it('forwards radar readings as vitals and derives health from status', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-online' });
    bridge.handle({ kind: 'hub-line', line: statusLine() });
    bridge.handle({ kind: 'hub-line', line: radarLine() });
    await vi.advanceTimersByTimeAsync(1000);
    expect(last('vitals')).toMatchObject({ occupancy: 'occupied', heart_bpm: 70, breath_rpm: 15, distance_mm: 800 });
    expect(last('health')).toMatchObject({ hub: 'online', lidar: 'online', radar: 'online' });
    bridge.stop();
  });

  it('never sends person or alert', async () => {
    const { bridge, out } = make();
    bridge.handle({ kind: 'hub-online' });
    bridge.handle({ kind: 'hub-line', line: statusLine() });
    await vi.advanceTimersByTimeAsync(3000);
    expect(out.some((m) => m.type === 'person' || m.type === 'alert')).toBe(false);
    bridge.stop();
  });

  it('vacant radar means null readings even if the hub sent numbers', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-online' });
    bridge.handle({ kind: 'hub-line', line: radarLine({ occ: 'vacant', heart: 55, breath: 9, dist_mm: 300 }) });
    await vi.advanceTimersByTimeAsync(300);
    expect(last('vitals')).toMatchObject({ occupancy: 'vacant', heart_bpm: null, breath_rpm: null, distance_mm: null });
    bridge.stop();
  });

  it('a silent radar turns vitals unknown with the age growing; unpaired radar is reported as such', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-online' });
    bridge.handle({ kind: 'hub-line', line: statusLine() });
    bridge.handle({ kind: 'hub-line', line: radarLine() });
    await vi.advanceTimersByTimeAsync(2000);
    expect(last('vitals')!.occupancy).toBe('occupied'); // 2 s old, still within 3 s
    await vi.advanceTimersByTimeAsync(2000);
    const v = last('vitals')!;
    expect(v).toMatchObject({ occupancy: 'unknown', heart_bpm: null, breath_rpm: null, distance_mm: null });
    expect(v.age_ms!).toBeGreaterThan(3000);
    bridge.handle({ kind: 'hub-line', line: statusLine({ radar_paired: false, radar_age_ms: null }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(last('health')!.radar).toBe('unpaired');
    bridge.stop();
  });

  it('hub offline: health says offline at once, vitals unknown, and stale status is not trusted', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-online' });
    bridge.handle({ kind: 'hub-line', line: statusLine() });
    bridge.handle({ kind: 'hub-line', line: radarLine() });
    await vi.advanceTimersByTimeAsync(500);
    bridge.handle({ kind: 'hub-offline' });
    expect(last('health')).toMatchObject({ hub: 'offline', lidar: 'offline', radar: 'offline' });
    await vi.advanceTimersByTimeAsync(300);
    expect(last('vitals')!.occupancy).toBe('unknown');
    bridge.stop();
  });

  it('every message it emits validates', async () => {
    const { bridge, out } = make();
    bridge.handle({ kind: 'hub-online' });
    bridge.handle({ kind: 'hub-line', line: statusLine() });
    bridge.handle({ kind: 'hub-line', line: radarLine() });
    await vi.advanceTimersByTimeAsync(10_000);
    for (const m of out) {
      expect(parseServerMessage(m).ok).toBe(true);
      expect(serverInvariantViolations(m)).toEqual([]);
    }
    bridge.stop();
  });
});

describe('HubBridge radar motion and the fall signal (seams)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const lineOf = async (json: string) => {
    const { parseHubLine } = await import('@wth/contract');
    const r = parseHubLine(json);
    if (!r.ok || r.value.t !== 'radar') throw new Error('should parse as a radar line');
    return r.value;
  };

  it('keeps the whole radar line, motion included, and offers it to the tracker', async () => {
    const seen: Array<number | null> = [];
    const out: ServerMessage[] = [];
    const bridge = new HubBridge({
      config, sourceId: 'serial', emit: (m) => out.push(m), logger: silentLogger,
      tracker: {
        onScan: () => ({}),
        relearn: () => ({}),
        onRadar: (r) => {
          seen.push(r.motion);
          return {};
        },
      },
    });
    bridge.start();
    bridge.handle({ kind: 'hub-online' });
    const v02 = await lineOf('{"t":"radar","ms":1,"node":1,"occ":"occupied","heart":70,"breath":15,"dist_mm":800,"tx_mm":0,"ty_mm":800,"targets":1,"motion":42,"frames":1}');
    const v01 = await lineOf('{"t":"radar","ms":2,"node":1,"occ":"occupied","heart":70,"breath":15,"dist_mm":800,"tx_mm":0,"ty_mm":800,"targets":1,"frames":2}');
    bridge.handle({ kind: 'hub-line', line: v02 });
    expect(bridge.latestRadar()!.line.motion).toBe(42);
    bridge.handle({ kind: 'hub-line', line: v01 });
    expect(bridge.latestRadar()!.line.motion).toBeNull(); // a 0.1.0 line has no motion: no reading
    expect(seen).toEqual([42, null]);
    // vitals ignore motion
    await vi.advanceTimersByTimeAsync(300);
    expect(out.filter((m) => m.type === 'vitals').at(-1)).toMatchObject({ occupancy: 'occupied', heart_bpm: 70 });
    bridge.stop();
  });

  it('a tracker without onRadar is fine', () => {
    const bridge = new HubBridge({ config, sourceId: 'serial', emit: () => {}, logger: silentLogger, tracker: { onScan: () => ({}), relearn: () => ({}) } });
    bridge.start();
    bridge.handle({ kind: 'hub-online' });
    expect(() => bridge.handle({ kind: 'hub-line', line: radarLine() })).not.toThrow();
    bridge.stop();
  });

  it('hands the fall detector signal to the alert engine as `fall`, only when one is given', () => {
    const inputs: AlertInput[] = [];
    const scan = { t: 'scan' as const, ms: 1, mm: Array.from({ length: 720 }, () => 0) };
    const mk = (fallSignal?: () => { state: 'none' | 'possible_fall' | 'fall'; location: [number, number] | null; message: string }) =>
      new HubBridge({
        config, sourceId: 'serial', emit: () => {}, logger: silentLogger,
        tracker: { onScan: () => ({ person: undefined as never }), relearn: () => ({}) },
        alertEngine: { update: (i) => void inputs.push(i) as undefined },
        ...(fallSignal ? { fallSignal } : {}),
      });
    const a = mk();
    a.handle({ kind: 'hub-line', line: scan });
    expect('fall' in inputs[0]!).toBe(false);
    const sig = { state: 'possible_fall' as const, location: [10, 20] as [number, number], message: 'Check on them.' };
    const b = mk(() => sig);
    b.handle({ kind: 'hub-line', line: scan });
    expect(inputs[1]!.fall).toEqual(sig);
  });
});

describe('HubBridge demo switch (set_still_alerts)', () => {
  it('pauses and resumes still_too_long: the flag changes, an alert is sent at once, and one line is logged', () => {
    const log = memoryLogger();
    const out: ServerMessage[] = [];
    let now = 1_764_000_000_000;
    const person = {
      present: true, x_mm: 900, y_mm: 2300, bearing_deg: 0, distance_mm: 2469, speed_mms: 0, heading_deg: null, still_s: 600, zone: null,
      predicted_path: [[900, 2300], [900, 2300], [900, 2300], [900, 2300]] as Array<[number, number]>,
    };
    const bridge = new HubBridge({
      config, sourceId: 'serial', emit: (m) => out.push(m), logger: log, now: () => now,
      tracker: { onScan: () => ({ room: { status: 'ready', outline: [], zones: [] }, person }), relearn: () => ({}) },
      alertEngine: new RuleAlertEngine({ zones: [] }),
    });
    const scan = { t: 'scan' as const, ms: 1, mm: Array.from({ length: 720 }, () => 0) };
    const alerts = () => out.filter((m): m is Extract<ServerMessage, { type: 'alert' }> => m.type === 'alert');
    bridge.handle({ kind: 'hub-online' });
    bridge.handle({ kind: 'hub-line', line: statusLine() });
    bridge.handle({ kind: 'hub-line', line: scan });
    expect(alerts().at(-1)).toMatchObject({ level: 'warning', reason: 'still_too_long', still_alerts_paused: false });

    now += 100;
    const n = alerts().length;
    bridge.handleClient({ type: 'set_still_alerts', paused: true });
    expect(alerts().length).toBe(n + 1);
    const paused = alerts().at(-1)!;
    expect(paused).toMatchObject({ level: 'normal', reason: null, still_alerts_paused: true });
    expect(paused.history[0]).toMatchObject({ level: 'normal', message: 'Still-too-long alerts paused for the demo' });
    for (const m of alerts()) {
      expect(parseServerMessage(m).ok).toBe(true);
      expect(serverInvariantViolations(m)).toEqual([]);
    }
    expect(log.lines.filter((l) => l.includes('serve: still-too-long alerts paused by a client')).length).toBe(1);

    now += 100;
    bridge.handle({ kind: 'hub-line', line: scan });
    expect(alerts().at(-1)).toMatchObject({ level: 'normal', still_alerts_paused: true });

    now += 100;
    bridge.handleClient({ type: 'set_still_alerts', paused: false });
    const resumed = alerts().at(-1)!;
    expect(resumed).toMatchObject({ level: 'normal', still_alerts_paused: false });
    expect(resumed.history[0]!.message).toBe('Still-too-long alerts resumed');
    expect(log.lines.filter((l) => l.includes('serve: still-too-long alerts resumed by a client')).length).toBe(1);
  });
});

describe('HubBridge doors (stepped clock)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_764_000_000_000);
  });
  afterEach(() => vi.useRealTimers());

  const cfg = { ...config, doors: { '1': 'Bedroom door' } };

  function make(extra: Partial<ConstructorParameters<typeof HubBridge>[0]> = {}) {
    const out: ServerMessage[] = [];
    const bridge = new HubBridge({ config: cfg, sourceId: 'serial', emit: (m) => out.push(m), logger: silentLogger, ...extra });
    bridge.start();
    bridge.handle({ kind: 'hub-online' });
    const doors = () => out.filter((m): m is Extract<ServerMessage, { type: 'doors' }> => m.type === 'doors');
    const last = () => doors().at(-1);
    return { bridge, out, doors, last };
  }
  const door = (id: number, age_ms: number, blocked = false) => ({ id, age_ms, blocked });

  it('sends nothing until the hub has reported a status, then an empty list if none are paired', async () => {
    const { bridge, doors } = make();
    await vi.advanceTimersByTimeAsync(2000);
    expect(doors()).toHaveLength(0);
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [] }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(doors().at(-1)).toMatchObject({ doors: [] });
    bridge.stop();
  });

  it('a firmware 0.1.0 status (parsed without doors) gives an empty list', async () => {
    const { parseHubLine } = await import('@wth/contract');
    const r = parseHubLine('{"t":"status","ms":1,"lidar":true,"lidar_hz":6,"lidar_baud":115200,"radar_paired":true,"radar_age_ms":100,"fw":"0.1.0"}');
    if (!r.ok) throw new Error('should parse');
    const { bridge, doors } = make();
    bridge.handle({ kind: 'hub-line', line: r.value });
    await vi.advanceTimersByTimeAsync(1000);
    expect(doors().at(-1)!.doors).toEqual([]);
    bridge.stop();
  });

  it('lists a paired door online with its config name, blocked state, no crossings yet', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 420, true), door(2, 100)] }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(last()!.doors).toEqual([
      { id: 1, name: 'Bedroom door', online: true, blocked: true, crossings: 0, last_crossing_ts: null },
      { id: 2, name: null, online: true, blocked: false, crossings: 0, last_crossing_ts: null },
    ]);
    bridge.stop();
  });

  it('a door line sends doors at once, with the hub count and the server clock', async () => {
    const { bridge, doors, last } = make();
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 100)] }) });
    await vi.advanceTimersByTimeAsync(300);
    const before = doors().length;
    const at = Date.now();
    bridge.handle({ kind: 'hub-line', line: { t: 'door', ms: 5, door: 1, crossings: 7 } });
    expect(doors().length).toBe(before + 1);
    expect(last()!.doors[0]).toMatchObject({ id: 1, online: true, crossings: 7, last_crossing_ts: at });
    await vi.advanceTimersByTimeAsync(2000);
    expect(last()!.doors[0]!.last_crossing_ts).toBe(at); // stays until the next crossing
    bridge.handle({ kind: 'hub-line', line: { t: 'door', ms: 9, door: 1, crossings: 8 } });
    expect(last()!.doors[0]).toMatchObject({ crossings: 8, last_crossing_ts: Date.now() });
    bridge.stop();
  });

  it('is sent once a second', async () => {
    const { bridge, doors } = make();
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 100)] }) });
    const n = doors().length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(doors().length - n).toBe(5);
    bridge.stop();
  });

  it('offline when its age passes 5000 ms, even without a new status', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 4000, true)] }) });
    await vi.advanceTimersByTimeAsync(1000); // listed age 4000 + 1000 = 5000, still within the limit
    expect(last()!.doors[0]).toMatchObject({ online: true, blocked: true });
    await vi.advanceTimersByTimeAsync(1000); // 6000 > 5000
    expect(last()!.doors[0]).toMatchObject({ online: false, blocked: false });
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 6000)] }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(last()!.doors[0]!.online).toBe(false);
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 200)] }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(last()!.doors[0]!.online).toBe(true); // heard again
    bridge.stop();
  });

  it('offline when it disappears from status.doors, keeping its crossing count', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 100)] }) });
    bridge.handle({ kind: 'hub-line', line: { t: 'door', ms: 5, door: 1, crossings: 3 } });
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [] }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(last()!.doors).toEqual([
      { id: 1, name: 'Bedroom door', online: false, blocked: false, crossings: 3, last_crossing_ts: expect.any(Number) },
    ]);
    bridge.stop();
  });

  it('a crossing alone does not bring a door online if the status never listed it', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [] }) });
    bridge.handle({ kind: 'hub-line', line: { t: 'door', ms: 5, door: 4, crossings: 1 } });
    expect(last()!.doors[0]).toMatchObject({ id: 4, online: false, crossings: 1 });
    bridge.stop();
  });

  it('everything is offline when the hub is offline, at once', async () => {
    const { bridge, last } = make();
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 100, true)] }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(last()!.doors[0]!.online).toBe(true);
    bridge.handle({ kind: 'hub-offline' });
    expect(last()!.doors[0]).toMatchObject({ online: false, blocked: false });
    bridge.stop();
  });

  it('a door going offline raises no alert, and the alert engine is not even given the doors', async () => {
    const inputs: AlertInput[] = [];
    const scan = { t: 'scan' as const, ms: 1, mm: Array.from({ length: 720 }, () => 0) };
    const person = {
      present: true, x_mm: 1, y_mm: 2, bearing_deg: 0, distance_mm: 2, speed_mms: 0, heading_deg: null, still_s: 3, zone: null,
      predicted_path: [[1, 2], [1, 2], [1, 2], [1, 2]] as Array<[number, number]>,
    };
    const { bridge, out } = make({
      tracker: { onScan: () => ({ person }), relearn: () => ({}) },
      alertEngine: {
        update: (i) => {
          inputs.push(i);
          return undefined; // the engine decides nothing here
        },
      },
    });
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 100)] }) });
    await vi.advanceTimersByTimeAsync(10_000); // the door goes quiet and offline
    bridge.handle({ kind: 'hub-line', line: scan });
    expect(out.filter((m) => m.type === 'doors').at(-1)).toMatchObject({ doors: [{ online: false }] });
    expect(out.some((m) => m.type === 'alert')).toBe(false);
    // the engine is evaluated 4 times a second and after every scan, so it sees time pass with no scans
    expect(inputs.length).toBeGreaterThanOrEqual(40);
    // the seam: person, room status, health, the habit judgement, the fallback limit and T2; no doors, no vitals
    const input = inputs.at(-1)!;
    expect(Object.keys(input).sort()).toEqual(['escalationS', 'fallbackLimitS', 'health', 'nowMs', 'person', 'roomStatus', 'unusualStay']);
    expect(input.roomStatus).toBe('learning'); // a tracker that never reports a room leaves the bridge's own "learning"
    expect(input.person).toMatchObject({ type: 'person', present: true });
    expect(input.health.type).toBe('health');
    expect(input.fallbackLimitS).toBe(config.stillnessWarnS);
    expect(input.escalationS).toBe(config.escalationS);
    expect(input.unusualStay('chair', 99)).toBe('not_enough_history'); // default until a habit model is given
    bridge.stop();
  });

  it('every doors message validates and holds the invariants', async () => {
    const { bridge, doors } = make();
    bridge.handle({ kind: 'hub-line', line: statusLine({ doors: [door(1, 100, true), door(3, 9000, true)] }) });
    bridge.handle({ kind: 'hub-line', line: { t: 'door', ms: 5, door: 1, crossings: 2 } });
    await vi.advanceTimersByTimeAsync(8000);
    expect(doors().length).toBeGreaterThan(5);
    for (const m of doors()) {
      expect(parseServerMessage(m).ok).toBe(true);
      expect(serverInvariantViolations(m)).toEqual([]);
      expect(JSON.stringify(m)).not.toMatch(/entered|exited|left the room|came in/i);
    }
    bridge.stop();
  });
});

describe('WebSocket server', () => {
  let server: RunningServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  const open = (url: string, headers?: Record<string, string>) =>
    new Promise<{ ws: WebSocket; msgs: ServerMessage[] }>((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      const msgs: ServerMessage[] = [];
      ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as ServerMessage));
      ws.on('open', () => resolve({ ws, msgs }));
      ws.on('error', reject);
    });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function mockServer(log = silentLogger) {
    server = await startServer({
      source: new MockSource({ config: mockConfig(config), speed: 10, logger: silentLogger }),
      config, port: 0, logger: log,
    });
    return server;
  }

  it('sends the latest of each type on connect, then streams', async () => {
    const s = await mockServer();
    await wait(100);
    const { ws, msgs } = await open(`ws://localhost:${s.port}`);
    await wait(60);
    expect(new Set(msgs.map((m) => m.type))).toEqual(new Set(['room', 'person', 'vitals', 'alert', 'habits', 'doors', 'health']));
    const first = msgs.length;
    await wait(500);
    expect(msgs.length).toBeGreaterThan(first + 5);
    for (const m of msgs) expect(parseServerMessage(m).ok).toBe(true);
    ws.close();
  });

  it('ignores and logs invalid client messages (including the removed ack) and keeps serving', async () => {
    const log = memoryLogger();
    const s = await mockServer(log);
    const { ws, msgs } = await open(`ws://127.0.0.1:${s.port}`);
    ws.send('garbage');
    ws.send('{"type":"ack"}');
    ws.send('{"type":"nope"}');
    ws.send(Buffer.from([0, 255, 1]));
    ws.send('{"type":"relearn"}');
    await wait(300);
    expect(log.lines.filter((l) => l.includes('ignored invalid client message')).length).toBe(4);
    const before = msgs.length;
    await wait(300);
    expect(msgs.length).toBeGreaterThan(before);
    ws.close();
  });

  it('survives clients that vanish; other clients keep receiving', async () => {
    const s = await mockServer();
    const a = await open(`ws://127.0.0.1:${s.port}`);
    const b = await open(`ws://127.0.0.1:${s.port}`);
    a.ws.terminate();
    await wait(100);
    expect(s.clientCount()).toBe(1);
    const n = b.msgs.length;
    await wait(300);
    expect(b.msgs.length).toBeGreaterThan(n);
    b.ws.close();
  });

  it('refuses browser pages from other origins', async () => {
    const s = await mockServer();
    await expect(open(`ws://127.0.0.1:${s.port}`, { Origin: 'https://evil.example' })).rejects.toThrow();
    const ok = await open(`ws://127.0.0.1:${s.port}`, { Origin: 'http://localhost:5173' });
    ok.ws.close();
  });

  it('serve mode: a fake hub source gives health, vitals, doors and a learning room, no person or alert', async () => {
    let push: SourceListener = () => {};
    const source: Source = {
      id: 'replay',
      start: (l) => {
        push = l;
      },
      stop: () => {},
    };
    server = await startServer({ source, config, port: 0, logger: silentLogger });
    push({ kind: 'hub-online' });
    push({ kind: 'hub-line', line: statusLine() });
    push({ kind: 'hub-line', line: radarLine() });
    await wait(1200);
    const { ws, msgs } = await open(`ws://127.0.0.1:${server.port}`);
    await wait(50);
    expect(new Set(msgs.map((m) => m.type))).toEqual(new Set(['room', 'vitals', 'doors', 'health']));
    expect(msgs.find((m) => m.type === 'health')).toMatchObject({ source: 'replay' });
    ws.close();
  });
});
