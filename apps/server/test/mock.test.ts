import { describe, expect, it } from 'vitest';
import {
  SCAN_BIN_COUNT,
  parseServerMessage,
  serverInvariantViolations,
  type AlertMessage,
  type DoorsMessage,
  type HabitsMessage,
  type HealthMessage,
  type PersonMessage,
  type RoomMessage,
  type ServerMessage,
  type VitalsMessage,
} from '@wth/contract';
import { loadConfig, mockConfig } from '../src/config.js';
import { buildOutline, pointInPolygon } from '../src/mock/geometry.js';
import { MockSource } from '../src/mock/mock-source.js';
import { FALL_SPOT, FURN_SPOT, OTHER_SPOT, SPOT, buildTimeline, loopSeconds, sampleFrame } from '../src/mock/world.js';
import { silentLogger } from '../src/log.js';
import type { Scenario } from '../src/mock/world.js';

const config = mockConfig(loadConfig()); // the mock's own T1/T2 (12 and 10), as `npm run mock` uses them
const T1 = config.stillnessWarnS;
const T2 = config.escalationS;
const START = 1_764_000_000_000;
const STEP_MS = 50;

/** Drives a MockSource with a stepped clock (no real time passes). */
function harness(scenario: Scenario = 'demo', speed = 1) {
  let now = START;
  const msgs: ServerMessage[] = [];
  const src = new MockSource({ config, scenario, speed, now: () => now, autoTick: false, logger: silentLogger });
  src.start((e) => {
    if (e.kind === 'world') msgs.push(e.message);
  });
  const step = (ms = STEP_MS) => {
    now += ms;
    src.step(now);
  };
  const run = (seconds: number) => {
    const end = now + seconds * 1000;
    while (now < end) step();
  };
  const last = <K extends ServerMessage['type']>(type: K) =>
    [...msgs].reverse().find((m): m is Extract<ServerMessage, { type: K }> => m.type === type);
  const runUntil = (pred: () => boolean, maxSeconds: number) => {
    const end = now + maxSeconds * 1000;
    while (!pred() && now < end) step();
    if (!pred()) throw new Error(`condition not reached within ${maxSeconds}s`);
  };
  return { src, msgs, step, run, last, runUntil, clock: () => now };
}

describe('geometry', () => {
  it('pointInPolygon', () => {
    const sq: Array<[number, number]> = [[0, 0], [10, 0], [10, 10], [0, 10]];
    expect(pointInPolygon([5, 5], sq)).toBe(true);
    expect(pointInPolygon([15, 5], sq)).toBe(false);
    expect(pointInPolygon([-1, -1], sq)).toBe(false);
  });

  it('the room is about 4 m x 3.5 m, in front of the device, with a doorway gap', () => {
    const o = buildOutline();
    expect(o.length).toBeGreaterThan(150);
    const xs = o.map((p) => p[0]);
    const ys = o.map((p) => p[1]);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThanOrEqual(3800);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThanOrEqual(4200);
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThanOrEqual(3400);
    expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(3700);
    // device against one wall facing into the room: no point meaningfully behind the origin
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(-100);
    // doorway: nothing on the left wall between y 1750 and 2650
    expect(o.filter((p) => p[0] < -1950 && p[1] > 1750 && p[1] < 2650)).toEqual([]);
    // deterministic
    expect(buildOutline()).toEqual(o);
  });

  it('the rest zone is a chair within 1 m of the device', () => {
    const rest = config.zones.find((z) => z.kind === 'rest');
    expect(rest).toBeDefined();
    for (const [x, y] of rest!.polygon) expect(Math.hypot(x, y)).toBeLessThanOrEqual(1100);
    expect(Math.max(...rest!.polygon.map((p) => p[1]))).toBeLessThanOrEqual(1000);
  });
});

describe('timeline', () => {
  it('a demo loop is about two minutes (the fall block adds time) and derives from T1 and T2', () => {
    const tl = buildTimeline(config);
    expect(tl.loopS).toBeGreaterThanOrEqual(105);
    expect(tl.loopS).toBeLessThanOrEqual(125);
    expect(tl.eventEnd - tl.awayEnd).toBeCloseTo(3.5 + config.fallNotSeenS + 4 + config.fallClearVisibleS + 0.5, 6);
    const longer = buildTimeline({ ...config, stillnessWarnS: T1 + 10 });
    expect(longer.loopS).toBe(tl.loopS + 10);
  });

  it('follows the demo path in order', () => {
    const tl = buildTimeline(config);
    const at = (t: number) => sampleFrame(config, 'demo', t);
    expect(at(1).roomLearning).toBe(true);
    expect(at(tl.learnS + 0.5).roomLearning).toBe(false);
    expect(at(5).person).toBeNull();
    expect(at(tl.walkInStart + 1).person).not.toBeNull();
    // seated in the rest zone within 1 m
    const seated = at(tl.sitStart + 2).person!;
    expect(seated.zoneKind).toBe('rest');
    expect(Math.hypot(seated.x, seated.y)).toBeLessThan(1000);
    // vitals not yet locked, then locked after the lock time
    expect(at(tl.sitStart + config.mock.vitalsLockS - 1).radar.occupancy).toBe('unknown');
    expect(at(tl.sitStart + config.mock.vitalsLockS + 1).radar.occupancy).toBe('occupied');
    // after getting up: outside the rest zone and still
    const away = at(tl.awayStart + 1).person!;
    expect(away.zoneKind).not.toBe('rest');
    expect(away.stillS).toBeGreaterThan(0);
    // radar offline interval
    expect(at(tl.offlineStart + 1).radarOnline).toBe(false);
    expect(at(tl.offlineEnd + 0.5).radarOnline).toBe(true);
    expect(tl.offlineEnd - tl.offlineStart).toBe(8);
  });
});

describe('mock: every message over two full loops validates', () => {
  it('validates against the contract, holds the nullability rules, and rates are right', () => {
    const h = harness();
    const loopS = buildTimeline(config).loopS;
    h.run(loopS * 2 + 1);
    expect(h.msgs.length).toBeGreaterThan(1000);

    let lastTs = 0;
    for (const m of h.msgs) {
      const parsed = parseServerMessage(JSON.parse(JSON.stringify(m)));
      expect(parsed.ok, JSON.stringify(m)).toBe(true);
      expect(serverInvariantViolations(m), JSON.stringify(m)).toEqual([]);
      expect(m.ts).toBeGreaterThanOrEqual(lastTs);
      lastTs = m.ts;
    }

    const count = (t: string) => h.msgs.filter((m) => m.type === t).length;
    const secs = loopS * 2 + 1;
    expect(count('person') / secs).toBeGreaterThan(5);
    expect(count('person') / secs).toBeLessThan(7.5);
    expect(count('vitals') / secs).toBeGreaterThan(3.5);
    expect(count('vitals') / secs).toBeLessThan(4.5);
    expect(count('health') / secs).toBeGreaterThan(0.9);
    expect(count('health') / secs).toBeLessThan(1.2);
    expect(count('room')).toBeGreaterThanOrEqual(2 * 2); // learning then ready, per loop
  });

  it('person fields are null when absent, set when present; vitals null unless occupied', () => {
    const h = harness();
    h.run(buildTimeline(config).loopS);
    const persons = h.msgs.filter((m): m is PersonMessage => m.type === 'person');
    expect(persons.some((p) => !p.present)).toBe(true);
    expect(persons.some((p) => p.present)).toBe(true);
    for (const p of persons) {
      if (p.present) {
        for (const k of ['x_mm', 'y_mm', 'bearing_deg', 'distance_mm', 'speed_mms', 'still_s'] as const) {
          expect(p[k], `${k} while present`).not.toBeNull();
        }
      } else {
        expect([p.x_mm, p.y_mm, p.bearing_deg, p.distance_mm, p.speed_mms, p.heading_deg, p.still_s, p.zone, p.predicted_path]).toEqual(Array(9).fill(null));
      }
    }
    const vitals = h.msgs.filter((m): m is VitalsMessage => m.type === 'vitals');
    expect(vitals.some((v) => v.occupancy === 'occupied')).toBe(true);
    expect(vitals.some((v) => v.occupancy === 'vacant')).toBe(true);
    expect(vitals.some((v) => v.occupancy === 'unknown')).toBe(true);
    for (const v of vitals) {
      if (v.occupancy === 'occupied') {
        expect(v.heart_bpm).toBeGreaterThanOrEqual(62);
        expect(v.heart_bpm).toBeLessThanOrEqual(78);
        expect(v.breath_rpm).toBeGreaterThanOrEqual(12);
        expect(v.breath_rpm).toBeLessThanOrEqual(18);
      } else {
        expect([v.heart_bpm, v.breath_rpm, v.distance_mm]).toEqual([null, null, null]);
      }
    }
  });

  it('vitals go occupied about vitalsLockS after the person sits in the chair', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.runUntil(() => h.last('person')?.zone === 'chair', 40);
    const satAt = h.clock();
    h.runUntil(() => h.last('vitals')?.occupancy === 'occupied', 30);
    const lock = (h.clock() - satAt) / 1000;
    expect(lock).toBeGreaterThan(config.mock.vitalsLockS - 2);
    expect(lock).toBeLessThan(config.mock.vitalsLockS + 2);
    expect(tl.sitEnd - tl.sitStart).toBeGreaterThan(config.mock.vitalsLockS + 8);
  });

  it('person sitting in the rest zone is still for a long time without any alert', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.runUntil(() => h.last('person')?.zone === 'chair', 40);
    h.run(tl.sitEnd - tl.sitStart - 4);
    expect(h.last('alert')?.level).toBe('normal');
    expect(h.last('person')!.still_s!).toBeGreaterThan(T1);
  });

  it('room is learning for 3 s then ready; outline fills in', () => {
    const h = harness();
    expect(h.last('room')).toMatchObject({ status: 'learning', outline: [] });
    expect((h.last('room') as RoomMessage).zones.map((z) => `${z.id}:${z.kind}`)).toEqual(['chair:rest', 'doorway:exit']);
    h.run(4);
    const room = h.last('room') as RoomMessage;
    expect(room.status).toBe('ready');
    expect(room.outline.length).toBeGreaterThan(100);
    const rooms = h.msgs.filter((m): m is RoomMessage => m.type === 'room');
    expect(rooms.map((r) => r.status)).toEqual(['learning', 'ready']);
    // the doorway exit zone sits on the doorway gap of the left wall
    const exit = room.zones.find((z) => z.kind === 'exit')!;
    for (const [x, y] of [[-2000, 2200], [-1800, 2000]] as const) expect(pointInPolygon([x, y], exit.polygon)).toBe(true);
    expect(pointInPolygon([FALL_SPOT[0], FALL_SPOT[1]], exit.polygon)).toBe(false);
  });
});

describe('mock: alert sequence', () => {
  it('with no client input: normal -> warning(still_too_long) -> emergency -> normal -> warning(sensor_offline) -> normal', () => {
    const h = harness();
    h.run(buildTimeline(config).loopS);
    const alerts = h.msgs.filter((m): m is AlertMessage => m.type === 'alert');
    const seq: string[] = [];
    for (const a of alerts) {
      const key = `${a.level}:${a.reason}`;
      if (seq[seq.length - 1] !== key) seq.push(key);
    }
    expect(seq).toEqual([
      'normal:null',
      'warning:still_too_long',
      'emergency:still_too_long',
      'normal:null',
      'emergency:fall', // straight to an emergency, no warning first
      'normal:null',
      'warning:sensor_offline',
      'normal:null',
    ]);
    const warn = alerts.find((a) => a.level === 'warning' && a.reason === 'still_too_long')!;
    expect(warn.escalates_at_ts).not.toBeNull();
    expect(warn.escalates_at_ts! - warn.since_ts!).toBeGreaterThanOrEqual(T2 * 1000 - 100);
    expect(warn.escalates_at_ts! - warn.since_ts!).toBeLessThanOrEqual(T2 * 1000 + 100);
    const emerg = alerts.find((a) => a.level === 'emergency')!;
    expect(emerg.escalates_at_ts).toBeNull();
    // it escalated by itself, at the time the warning promised
    expect(Math.abs(emerg.since_ts! - warn.escalates_at_ts!)).toBeLessThanOrEqual(100);
    const normal = alerts.find((a) => a.level === 'normal' && a.ts > emerg.ts)!;
    expect(normal.escalates_at_ts).toBeNull();
    // the emergency starts about T1 + T2 after the person stopped
    const person = h.msgs.filter((m): m is PersonMessage => m.type === 'person');
    expect(person.find((p) => (p.still_s ?? 0) >= T1 && p.zone === null)).toBeDefined();
  });

  it('alert is re-sent about once a second while not normal, and on change', () => {
    const h = harness();
    h.runUntil(() => h.last('alert')?.level === 'warning', 90);
    const from = h.msgs.length;
    h.run(5);
    const n = h.msgs.slice(from).filter((m) => m.type === 'alert').length;
    expect(n).toBeGreaterThanOrEqual(4);
    expect(n).toBeLessThanOrEqual(6);
    // while normal and unchanged, it is not re-sent every second
    const h2 = harness('idle');
    h2.run(10);
    expect(h2.msgs.filter((m) => m.type === 'alert').length).toBeLessThanOrEqual(2);
  });

  it('returns to normal by itself the moment the person moves', () => {
    const h = harness();
    h.runUntil(() => h.last('alert')?.level === 'emergency', 90);
    h.runUntil(() => h.last('alert')?.level === 'normal', 30);
    h.run(0.3);
    expect(h.last('person')!.speed_mms!).toBeGreaterThan(0);
    expect(h.last('alert')).toMatchObject({ reason: null, since_ts: null, escalates_at_ts: null });
  });

  it('nothing a client sends changes the alert', () => {
    const h = harness();
    h.runUntil(() => h.last('alert')?.level === 'warning', 90);
    const before = h.msgs.length;
    h.src.handleClient({ type: 'ack' } as never);
    h.src.handleClient({ type: 'relearn' });
    h.run(1);
    expect(h.msgs.slice(before).filter((m): m is AlertMessage => m.type === 'alert').every((a) => a.level === 'warning')).toBe(true);
    h.runUntil(() => h.last('alert')?.level === 'emergency', 30);
  });

  it('history: one entry per level change, newest first, grows and is capped at 20', () => {
    const h = harness();
    const loopS = buildTimeline(config).loopS;
    expect(h.last('alert')!.history).toEqual([]);
    h.runUntil(() => h.last('alert')?.level === 'warning', 90);
    expect(h.last('alert')!.history.map((e) => e.level)).toEqual(['warning']);
    h.runUntil(() => h.last('alert')?.level === 'emergency', 30);
    expect(h.last('alert')!.history.map((e) => e.level)).toEqual(['emergency', 'warning']);
    h.runUntil(() => h.last('alert')?.level === 'normal' && h.last('alert')!.history.length === 3, 30);
    expect(h.last('alert')!.history[0]).toMatchObject({ level: 'normal', reason: null });
    // repeated sends while the level is unchanged do not add entries
    h.run(0);
    const lens: number[] = [];
    h.run(loopS * 6);
    for (const m of h.msgs) if (m.type === 'alert') lens.push(m.history.length);
    for (let i = 1; i < lens.length; i++) {
      expect(lens[i]!).toBeGreaterThanOrEqual(lens[i - 1]!);
      expect(lens[i]!).toBeLessThanOrEqual(20);
    }
    expect(lens[lens.length - 1]).toBe(20);
    expect(lens.some((n) => n > 5 && n < 20)).toBe(true);
    const hist = h.last('alert')!.history;
    for (let i = 1; i < hist.length; i++) expect(hist[i]!.ts).toBeLessThanOrEqual(hist[i - 1]!.ts);
    // consecutive entries differ in level
    for (let i = 1; i < hist.length; i++) expect(hist[i]!.level).not.toBe(hist[i - 1]!.level);
  });
});

describe('mock: fall check (script)', () => {
  const personsOf = (msgs: ServerMessage[]) => msgs.filter((m): m is PersonMessage => m.type === 'person');
  const alertsOf = (msgs: ServerMessage[]) => msgs.filter((m): m is AlertMessage => m.type === 'alert');
  const secs = (ts: number) => (ts - START) / 1000;

  it('even loop: walks in open space, lurches, vanishes at that spot with nulls, then the alert goes straight to emergency 6 s later', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.run(tl.loopS - 1);
    const persons = personsOf(h.msgs);
    const lostAt = tl.awayEnd + 3.5;
    // just before it: walking, outside every zone, and a sudden movement (a clearly higher speed)
    const before = persons.filter((p) => secs(p.ts) > lostAt - 2.5 && secs(p.ts) < lostAt - 0.7);
    expect(before.length).toBeGreaterThan(5);
    for (const p of before) {
      expect(p.present).toBe(true);
      expect(p.zone).toBeNull();
      expect(p.speed_mms!).toBeGreaterThan(0);
    }
    const walkSpeed = Math.max(...before.map((p) => p.speed_mms!));
    const lurch = persons.filter((p) => secs(p.ts) > lostAt - 0.45 && secs(p.ts) < lostAt - 0.05 && p.present);
    expect(lurch.length).toBeGreaterThan(0);
    for (const p of lurch) expect(p.speed_mms!).toBeGreaterThan(walkSpeed * 2);
    // last seen at FALL_SPOT
    const lastSeen = [...persons].filter((p) => p.present && secs(p.ts) < lostAt + 0.1).pop()!;
    expect(Math.hypot(lastSeen.x_mm! - FALL_SPOT[0], lastSeen.y_mm! - FALL_SPOT[1])).toBeLessThan(200); // a message every ~150 ms, a lurch moves 1 m/s
    // absent (all null) from then until they reappear
    const reappear = lostAt + config.fallNotSeenS + 4;
    const absent = persons.filter((p) => secs(p.ts) > lostAt + 0.1 && secs(p.ts) < reappear - 0.1);
    expect(absent.length).toBeGreaterThan(40);
    for (const p of absent) {
      expect(p.present).toBe(false);
      expect([p.x_mm, p.y_mm, p.bearing_deg, p.distance_mm, p.speed_mms, p.heading_deg, p.still_s, p.zone, p.predicted_path]).toEqual(Array(9).fill(null));
    }
    // the alert: normal until lost + 6 s, then emergency/fall at once
    const alerts = alertsOf(h.msgs);
    const fall = alerts.find((a) => a.reason === 'fall')!;
    expect(fall).toBeDefined();
    expect(fall.level).toBe('emergency');
    expect(secs(fall.ts)).toBeGreaterThanOrEqual(lostAt + config.fallNotSeenS - 0.1);
    expect(secs(fall.ts)).toBeLessThan(lostAt + config.fallNotSeenS + 0.3);
    expect(fall.escalates_at_ts).toBeNull();
    expect(Math.hypot(fall.location![0] - FALL_SPOT[0], fall.location![1] - FALL_SPOT[1])).toBeLessThan(5);
    expect(fall.message).toBe(
      `Check on them: they may be on the floor near the middle of the room. Not seen for ${config.fallNotSeenS} s after a sudden movement.`,
    );
    const before6 = alerts.filter((a) => secs(a.ts) > lostAt && secs(a.ts) < lostAt + config.fallNotSeenS - 0.1);
    expect(before6.every((a) => a.level === 'normal')).toBe(true);
    // history: the entry before the fall is the return to normal, not a warning
    expect(fall.history.slice(0, 2).map((e) => `${e.level}:${e.reason}`)).toEqual(['emergency:fall', 'normal:null']);
  });

  it('they reappear at that spot, and once visible for 10 s the alert returns to normal by itself', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.run(tl.loopS - 1);
    const persons = personsOf(h.msgs);
    const reappearT = tl.awayEnd + 3.5 + config.fallNotSeenS + 4;
    const back = persons.find((p) => p.present && secs(p.ts) >= reappearT - 0.01)!;
    expect(secs(back.ts)).toBeLessThan(reappearT + 0.3);
    expect(Math.hypot(back.x_mm! - FALL_SPOT[0], back.y_mm! - FALL_SPOT[1])).toBeLessThan(10);
    expect(back.speed_mms).toBe(0);
    const alerts = alertsOf(h.msgs);
    const clear = alerts.find((a) => a.level === 'normal' && secs(a.ts) > reappearT)!;
    expect(secs(clear.ts) - secs(back.ts)).toBeGreaterThanOrEqual(config.fallClearVisibleS - 0.2);
    expect(secs(clear.ts) - secs(back.ts)).toBeLessThan(config.fallClearVisibleS + 0.3);
    expect(clear).toMatchObject({ reason: null, location: null, since_ts: null });
    // between reappearing and clearing it is still the emergency
    const mid = alerts.filter((a) => secs(a.ts) > secs(back.ts) + 0.3 && secs(a.ts) < secs(clear.ts) - 0.3);
    expect(mid.length).toBeGreaterThan(5);
    expect(mid.every((a) => a.level === 'emergency' && a.reason === 'fall')).toBe(true);
    // no still_too_long warning for the person who is back and still: it is 10.5 s < T1 and the rule is off here
    expect(alerts.filter((a) => secs(a.ts) > secs(clear.ts) && a.reason === 'still_too_long')).toEqual([]);
  });

  it('vitals stay honest during the fall: unknown, never occupied, no numbers', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.run(tl.loopS - 1);
    const lostAt = tl.awayEnd + 3.5;
    const during = h.msgs.filter(
      (m): m is VitalsMessage => m.type === 'vitals' && secs(m.ts) > lostAt + 0.1 && secs(m.ts) < lostAt + config.fallNotSeenS + 4 - 0.1,
    );
    expect(during.length).toBeGreaterThan(30);
    for (const v of during) {
      expect(v.occupancy).toBe('unknown');
      expect([v.heart_bpm, v.breath_rpm, v.distance_mm]).toEqual([null, null, null]);
    }
  });

  it('odd loop: possible_fall as a warning beside the furniture, clearing when they reappear', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.run(tl.loopS);
    const n = h.msgs.length;
    h.run(tl.loopS - 1);
    const loop = h.msgs.slice(n);
    const alerts = alertsOf(loop);
    expect(alerts.some((a) => a.reason === 'fall')).toBe(false);
    const pf = alerts.filter((a) => a.reason === 'possible_fall');
    expect(pf.length).toBeGreaterThan(3);
    for (const a of pf) {
      expect(a).toMatchObject({ level: 'warning', escalates_at_ts: null, message: 'Check on them: lost from view beside the furniture.' });
      expect(a.location).toEqual([FURN_SPOT[0], FURN_SPOT[1]]);
    }
    const lostAt = tl.loopS + tl.awayEnd + 3.5;
    const reappear = lostAt + config.fallNotSeenS + 4;
    expect(secs(pf[0]!.ts)).toBeGreaterThan(lostAt + 1.8);
    expect(secs(pf[0]!.ts)).toBeLessThan(lostAt + 2.4);
    // the person is absent while it is up, and back when it clears
    const persons = personsOf(loop);
    for (const p of persons.filter((q) => secs(q.ts) > lostAt + 0.1 && secs(q.ts) < reappear - 0.1)) expect(p.present).toBe(false);
    const clear = alerts.find((a) => a.level === 'normal' && secs(a.ts) > secs(pf[pf.length - 1]!.ts))!;
    expect(secs(clear.ts)).toBeGreaterThanOrEqual(reappear - 0.1);
    expect(secs(clear.ts)).toBeLessThan(reappear + 0.3);
    const back = persons.find((p) => p.present && secs(p.ts) >= reappear)!;
    expect(Math.hypot(back.x_mm! - FURN_SPOT[0], back.y_mm! - FURN_SPOT[1])).toBeLessThan(10);
    expect(secs(clear.ts) - secs(back.ts)).toBeLessThan(0.4);
  });

  it('location: where they stand for still_too_long, null for sensor_offline and normal', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.run(tl.loopS * 2);
    const alerts = alertsOf(h.msgs);
    const still = alerts.filter((a) => a.reason === 'still_too_long');
    expect(still.length).toBeGreaterThan(10);
    const even = still.filter((a) => secs(a.ts) < tl.loopS);
    const odd = still.filter((a) => secs(a.ts) >= tl.loopS);
    for (const a of even) expect(a.location).toEqual([SPOT[0], SPOT[1]]);
    for (const a of odd) expect(a.location).toEqual([OTHER_SPOT[0], OTHER_SPOT[1]]);
    for (const a of alerts.filter((x) => x.reason === 'sensor_offline')) expect(a.location).toBeNull();
    for (const a of alerts.filter((x) => x.level === 'normal')) expect(a.location).toBeNull();
    // standing location is where the person actually is
    const p = personsOf(h.msgs).find((q) => secs(q.ts) > tl.awayStart + 5 && secs(q.ts) < tl.awayStart + 6)!;
    expect(Math.hypot(p.x_mm! - SPOT[0], p.y_mm! - SPOT[1])).toBeLessThan(10);
  });

  it('the person is in the exit zone at the doorway when stepping in', () => {
    const h = harness();
    h.run(10);
    expect(personsOf(h.msgs).some((p) => p.zone === 'doorway')).toBe(true);
  });

  it('wording: never certain, never heart or breathing, never entering or leaving', () => {
    const texts: string[] = [];
    for (const scenario of ['demo', 'fall', 'offline'] as const) {
      const h = harness(scenario);
      h.run(loopSeconds(config, scenario) * (scenario === 'demo' ? 2 : 1) + 2);
      for (const m of alertsOf(h.msgs)) texts.push(m.message, ...m.history.map((e) => e.message));
    }
    expect(new Set(texts).size).toBeGreaterThan(8);
    for (const t of texts) {
      expect(t).not.toMatch(/heart|breath|pulse/i);
      expect(t).not.toMatch(/fall detected|has fallen|\bfell\b|definitely|certain|confirmed/i);
      expect(t).not.toMatch(/entered|enters|exited|left the room|came in/i);
    }
  });
});

describe('mock: --scenario fall', () => {
  const alertsOf = (msgs: ServerMessage[]) => msgs.filter((m): m is AlertMessage => m.type === 'alert');
  const secs = (ts: number) => (ts - START) / 1000;

  it('is a short loop of walk, fall, recover, and everything validates', () => {
    const loopS = loopSeconds(config, 'fall');
    expect(loopS).toBeLessThan(60);
    expect(loopS).toBeGreaterThan(30);
    const h = harness('fall');
    h.run(loopS * 3);
    for (const m of h.msgs) {
      expect(parseServerMessage(JSON.parse(JSON.stringify(m))).ok, JSON.stringify(m)).toBe(true);
      expect(serverInvariantViolations(m), JSON.stringify(m)).toEqual([]);
    }
    const seq: string[] = [];
    for (const a of alertsOf(h.msgs)) {
      const key = `${a.level}:${a.reason}`;
      if (seq[seq.length - 1] !== key) seq.push(key);
    }
    expect(seq).toEqual(['normal:null', 'emergency:fall', 'normal:null', 'emergency:fall', 'normal:null', 'emergency:fall', 'normal:null']);
    // only the fall alert: no stillness warning, no offline sensor
    expect(alertsOf(h.msgs).every((a) => a.reason === null || a.reason === 'fall')).toBe(true);
    expect(h.msgs.filter((m): m is HealthMessage => m.type === 'health').every((m) => m.radar === 'online' && m.lidar === 'online')).toBe(true);
  });

  it('room ready after 3 s and does not relearn every loop; habits ready from the start', () => {
    const h = harness('fall');
    h.run(loopSeconds(config, 'fall') * 2);
    expect(h.msgs.filter((m): m is RoomMessage => m.type === 'room').map((r) => r.status)).toEqual(['learning', 'ready']);
    expect(h.msgs.filter((m) => m.type === 'habits')[0]).toMatchObject({ status: 'ready' });
  });

  it('walk, lurch, vanish at the fall spot, emergency after 6 s, back, clear after 10 s', () => {
    const h = harness('fall');
    const loopS = loopSeconds(config, 'fall');
    h.run(loopS - 1);
    const persons = h.msgs.filter((m): m is PersonMessage => m.type === 'person');
    const lostAt = 5 + 6 + 0.5;
    const last = persons.filter((p) => p.present && secs(p.ts) < lostAt + 0.1).pop()!;
    expect(Math.hypot(last.x_mm! - FALL_SPOT[0], last.y_mm! - FALL_SPOT[1])).toBeLessThan(200); // a message every ~150 ms, a lurch moves 1 m/s
    expect(persons.filter((p) => secs(p.ts) > lostAt + 0.1 && secs(p.ts) < lostAt + 9.9).every((p) => !p.present)).toBe(true);
    const fall = alertsOf(h.msgs).find((a) => a.reason === 'fall')!;
    expect(secs(fall.ts)).toBeGreaterThanOrEqual(lostAt + 5.9);
    expect(secs(fall.ts)).toBeLessThan(lostAt + 6.3);
    const clear = alertsOf(h.msgs).find((a) => a.level === 'normal' && a.ts > fall.ts)!;
    expect(secs(clear.ts)).toBeGreaterThan(lostAt + 10 + 9.8);
    expect(secs(clear.ts)).toBeLessThan(lostAt + 10 + 10.4);
    // door: two crossings per loop
    expect(h.last('doors')!.doors[0]!.crossings).toBe(2);
  });
});

describe('mock: heading and predicted path', () => {
  it('predicted_path is null exactly when present is false; 4 points otherwise; heading only while moving', () => {
    const h = harness();
    h.run(buildTimeline(config).loopS);
    const persons = h.msgs.filter((m): m is PersonMessage => m.type === 'person');
    expect(persons.some((p) => !p.present)).toBe(true);
    expect(persons.some((p) => p.present && p.speed_mms! > 0)).toBe(true);
    expect(persons.some((p) => p.present && p.speed_mms === 0)).toBe(true);
    for (const p of persons) {
      expect(p.predicted_path === null).toBe(!p.present);
      if (p.present) {
        expect(p.predicted_path).toHaveLength(4);
        expect(p.heading_deg === null).toBe(p.speed_mms === 0);
      } else {
        expect(p.heading_deg).toBeNull();
      }
    }
  });

  it('while seated the predicted points sit at the current position', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.runUntil(() => h.last('person')?.zone === 'chair' && h.last('person')?.speed_mms === 0, 40);
    h.run(3);
    const p = h.last('person')!;
    expect(p.speed_mms).toBe(0);
    for (const [x, y] of p.predicted_path!) expect(Math.hypot(x - p.x_mm!, y - p.y_mm!)).toBeLessThan(40);
    expect(tl.sitEnd).toBeGreaterThan(0);
  });

  it('prediction is mostly right: each point is near where the person actually is 0.5/1/1.5/2 s later', () => {
    const h = harness();
    h.run(buildTimeline(config).loopS - 1);
    const persons = h.msgs.filter((m): m is PersonMessage => m.type === 'person' && m.present);
    let checked = 0;
    let worst = 0;
    for (const p of persons) {
      for (let k = 1; k <= 4; k++) {
        const later = persons.find((q) => q.ts >= p.ts + k * 500);
        if (!later || later.ts > p.ts + k * 500 + 200) continue;
        const [px, py] = p.predicted_path![k - 1]!;
        worst = Math.max(worst, Math.hypot(px - later.x_mm!, py - later.y_mm!));
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1000);
    expect(worst).toBeLessThan(250); // noise plus the 150-200 ms sampling gap at walking speed
  });

  it('bends through a turn: the walk-in path turns, so the heading changes and predictions follow', () => {
    const h = harness();
    h.run(buildTimeline(config).sitStart + 0.5);
    const headings = h.msgs.filter((m): m is PersonMessage => m.type === 'person').map((p) => p.heading_deg).filter((x): x is number => x !== null);
    expect(new Set(headings.map((x) => Math.round(x / 5))).size).toBeGreaterThan(2);
    const moving = h.msgs.filter((m): m is PersonMessage => m.type === 'person' && m.speed_mms! > 0);
    // somewhere the 2 s prediction is not a straight continuation of the current heading
    const bent = moving.some((p) => {
      const [x4, y4] = p.predicted_path![3]!;
      const dir = (Math.atan2(x4 - p.x_mm!, y4 - p.y_mm!) * 180) / Math.PI;
      let d = Math.abs(dir - p.heading_deg!);
      if (d > 180) d = 360 - d;
      return d > 10;
    });
    expect(bent).toBe(true);
  });
});

describe('mock: habits', () => {
  const habitsOf = (msgs: ServerMessage[]) => msgs.filter((m): m is HabitsMessage => m.type === 'habits');

  it('learning with no places at first, then ready with three places that match the mock room', () => {
    const h = harness();
    const first = habitsOf(h.msgs)[0]!;
    expect(first).toMatchObject({ status: 'learning', places: [], likely_next: null });
    h.run(8);
    const ready = habitsOf(h.msgs).find((m) => m.status === 'ready')!;
    expect(ready).toBeDefined();
    expect(ready.places.map((p) => p.id)).toEqual(['chair', 'spot-2', 'doorway']);
    const rest = config.zones.find((z) => z.kind === 'rest')!;
    const byId = Object.fromEntries(ready.places.map((p) => [p.id, p]));
    expect(pointInPolygon([byId.chair!.x_mm, byId.chair!.y_mm], rest.polygon)).toBe(true);
    expect(pointInPolygon([byId['spot-2']!.x_mm, byId['spot-2']!.y_mm], rest.polygon)).toBe(false);
    expect(byId.doorway!.x_mm).toBe(-2000);
    expect(byId.doorway!.y_mm).toBeGreaterThan(1700);
    expect(byId.doorway!.y_mm).toBeLessThan(2700);
    expect(byId['spot-2']!.name).toBeNull();
    for (const p of ready.places) {
      expect(p.visits).toBeGreaterThan(0);
      expect(p.usual_stay_s).toBeGreaterThan(0);
    }
    expect(ready.learned_from).toEqual({ source: 'synthetic', minutes: 4320 });
    expect(first.learned_from).toEqual({ source: 'synthetic', minutes: 4320 });
  });

  it('likely_next is null while learning and while away from every place; follows the person between places', () => {
    const h = harness();
    h.run(buildTimeline(config).loopS - 1);
    const all = habitsOf(h.msgs);
    for (const m of all) {
      expect(serverInvariantViolations(m)).toEqual([]);
      if (m.status === 'learning') expect(m.likely_next).toBeNull();
    }
    const seen = all.filter((m) => m.likely_next).map((m) => `${m.likely_next!.place_id}:${m.likely_next!.probability}`);
    expect(new Set(seen).size).toBeGreaterThanOrEqual(2); // changes as they move between places
    // an emitted likely_next always matches where the person is at that moment
    const persons = h.msgs.filter((m): m is PersonMessage => m.type === 'person');
    for (const m of all) {
      const p = [...persons].reverse().find((q) => q.ts <= m.ts);
      if (m.likely_next === null || !p?.present) continue;
      const here = m.places.find((pl) => Math.hypot(pl.x_mm - p.x_mm!, pl.y_mm - p.y_mm!) <= 800);
      expect(here, JSON.stringify(m)).toBeDefined();
    }
    expect(all.some((m) => m.status === 'ready' && m.likely_next === null)).toBe(true);
  });

  it('is sent at most once every 5 s and not repeated while unchanged', () => {
    const h = harness();
    h.run(buildTimeline(config).loopS * 2);
    const all = habitsOf(h.msgs);
    expect(all.length).toBeGreaterThan(3);
    for (let i = 1; i < all.length; i++) expect(all[i]!.ts - all[i - 1]!.ts).toBeGreaterThanOrEqual(5000);
    const idle = harness('idle');
    idle.run(60);
    expect(habitsOf(idle.msgs)).toHaveLength(1);
  });

  it('the rate limit is real time even at --speed 10', () => {
    const h = harness('demo', 10);
    h.run(30);
    const all = habitsOf(h.msgs);
    for (let i = 1; i < all.length; i++) expect(all[i]!.ts - all[i - 1]!.ts).toBeGreaterThanOrEqual(5000);
  });

  it('idle: ready with places, likely_next null', () => {
    const h = harness('idle');
    expect(habitsOf(h.msgs)[0]).toMatchObject({ status: 'ready', likely_next: null });
    expect(habitsOf(h.msgs)[0]!.places).toHaveLength(3);
  });

  it('offline: still sends the last known habits', () => {
    const h = harness('offline');
    h.run(10);
    expect(habitsOf(h.msgs)[0]).toMatchObject({ status: 'ready', likely_next: null });
    expect(habitsOf(h.msgs)[0]!.places).toHaveLength(3);
  });
});

describe('mock: door sensor', () => {
  const doorsOf = (msgs: ServerMessage[]) => msgs.filter((m): m is DoorsMessage => m.type === 'doors');

  it('one door, id 1 "Room door", sent on connect and about once a second', () => {
    const h = harness();
    expect(doorsOf(h.msgs)[0]).toMatchObject({
      doors: [{ id: 1, name: 'Room door', online: true, blocked: false, crossings: 0, last_crossing_ts: null }],
    });
    h.run(20);
    const n = doorsOf(h.msgs).length;
    expect(n).toBeGreaterThanOrEqual(20);
    expect(n).toBeLessThanOrEqual(23);
  });

  it('two crossings per loop, each sent at once, with the server clock and a running count', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.run(tl.loopS * 2 - 1);
    const all = doorsOf(h.msgs);
    const counts = all.map((m) => m.doors[0]!.crossings);
    expect(Math.max(...counts)).toBe(4);
    for (let i = 1; i < counts.length; i++) expect(counts[i]! - counts[i - 1]!).toBeGreaterThanOrEqual(0);
    // the first message showing count 1 arrives when the person steps in, the 2nd when they are about to leave
    const first = all.find((m) => m.doors[0]!.crossings === 1)!;
    const second = all.find((m) => m.doors[0]!.crossings === 2)!;
    expect((first.ts - START) / 1000).toBeGreaterThan(tl.walkInStart);
    expect((first.ts - START) / 1000).toBeLessThan(tl.walkInStart + 1);
    expect((second.ts - START) / 1000).toBeGreaterThan(tl.walkOutEnd - 1);
    expect((second.ts - START) / 1000).toBeLessThan(tl.walkOutEnd);
    // last_crossing_ts is the crossing time and stays until the next one
    expect(Math.abs(first.doors[0]!.last_crossing_ts! - first.ts)).toBeLessThan(100);
    const between = all.filter((m) => m.doors[0]!.crossings === 1);
    for (const m of between) expect(m.doors[0]!.last_crossing_ts).toBe(first.doors[0]!.last_crossing_ts);
    expect(second.doors[0]!.last_crossing_ts).toBeGreaterThan(first.doors[0]!.last_crossing_ts!);
  });

  it('blocked for about half a second around each crossing, and only then', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.run(tl.loopS);
    const all = doorsOf(h.msgs);
    const blocked = all.filter((m) => m.doors[0]!.blocked);
    expect(blocked.length).toBeGreaterThanOrEqual(2);
    // group the blocked messages into episodes and measure each
    const episodes: number[][] = [];
    for (const m of blocked) {
      const lastEp = episodes[episodes.length - 1];
      if (lastEp && m.ts - lastEp[lastEp.length - 1]! < 300) lastEp.push(m.ts);
      else episodes.push([m.ts]);
    }
    expect(episodes).toHaveLength(2);
    for (const ep of episodes) {
      // the message when it becomes blocked and the one when it clears bracket about 0.5 s
      const startTs = ep[0]!;
      const clear = all.find((m) => m.ts > ep[ep.length - 1]! && !m.doors[0]!.blocked)!;
      expect((clear.ts - startTs) / 1000).toBeGreaterThan(0.3);
      expect((clear.ts - startTs) / 1000).toBeLessThan(0.8);
    }
  });

  it('is at the doorway: the person is near the door position at each crossing', () => {
    const h = harness();
    const tl = buildTimeline(config);
    h.run(tl.loopS);
    for (const n of [1, 2]) {
      const at = doorsOf(h.msgs).find((m) => m.doors[0]!.crossings === n)!;
      const p = [...h.msgs].reverse().find((m): m is PersonMessage => m.type === 'person' && m.ts <= at.ts)!;
      expect(p.present).toBe(true);
      expect(Math.hypot(p.x_mm! + 2000, p.y_mm! - 2200)).toBeLessThan(500);
    }
  });

  it('idle: online, no crossings, never blocked', () => {
    const h = harness('idle');
    h.run(60);
    for (const m of doorsOf(h.msgs)) expect(m.doors[0]).toMatchObject({ online: true, blocked: false, crossings: 0, last_crossing_ts: null });
    expect(doorsOf(h.msgs).length).toBeGreaterThan(55);
  });

  it('offline scenario: the door is offline, and that raises no alert of its own', () => {
    const h = harness('offline');
    h.run(5);
    for (const m of doorsOf(h.msgs)) expect(m.doors[0]).toMatchObject({ online: false, blocked: false });
    // the alert is about the radar and LiDAR (sensor_offline), the same as without a door
    expect(h.last('alert')!.message).not.toMatch(/door/i);
  });

  it('with the speed up the blocked window stays about half a REAL second', () => {
    const h = harness('demo', 10);
    h.run(10);
    const all = doorsOf(h.msgs);
    const firstBlocked = all.find((m) => m.doors[0]!.blocked)!;
    const clear = all.find((m) => m.ts > firstBlocked.ts && !m.doors[0]!.blocked)!;
    expect((clear.ts - firstBlocked.ts) / 1000).toBeLessThan(0.8);
  });
});

describe('mock: warnings follow the habits (wording only; the levels stay scripted)', () => {
  const warnings = (msgs: ServerMessage[]) =>
    msgs.filter((m): m is AlertMessage => m.type === 'alert' && m.reason === 'still_too_long' && m.level !== 'normal');

  it('where the habits cover the place: says the usual stay', () => {
    const h = harness();
    h.run(buildTimeline(config).loopS);
    const w = warnings(h.msgs).filter((m) => m.level === 'warning');
    expect(w.length).toBeGreaterThan(5);
    for (const m of w) expect(m.message).toMatch(/^Still for \d+ s at a spot it learned\. Usual stay here is about 5 s\.$/);
    expect(w[0]!.message).toContain(`Still for ${config.stillnessWarnS} s`);
    const e = warnings(h.msgs).filter((m) => m.level === 'emergency');
    for (const m of e) expect(m.message).toContain('Usual stay here is about 5 s. Check on them now.');
  });

  it('where they do not (every second loop): says there is no usual pattern yet', () => {
    const h = harness();
    const loopS = buildTimeline(config).loopS;
    h.run(loopS);
    const n = h.msgs.length;
    h.run(loopS);
    const w = warnings(h.msgs.slice(n));
    expect(w.length).toBeGreaterThan(10);
    for (const m of w) {
      expect(m.message).toMatch(/^Still for \d+ s\. No usual pattern here yet\./);
      expect(m.message).not.toContain('Usual stay');
    }
    // the levels are the same scripted ones either way
    const seq = [...new Set(w.map((m) => m.level))];
    expect(seq).toEqual(['warning', 'emergency']);
  });

  it('the message counts up with the stillness but the alert is still sent about once a second', () => {
    const h = harness();
    h.runUntil(() => h.last('alert')?.level === 'warning', 90);
    const from = h.msgs.length;
    h.run(4);
    const msgs = h.msgs.slice(from).filter((m): m is AlertMessage => m.type === 'alert');
    expect(msgs.length).toBeGreaterThanOrEqual(3);
    expect(msgs.length).toBeLessThanOrEqual(5);
    expect(new Set(msgs.map((m) => m.message)).size).toBeGreaterThan(1);
  });
});

describe('mock: wording', () => {
  it('no message text says anyone entered, left, exited or came in (a door sensor only knows someone crossed)', () => {
    const h = harness();
    h.run(buildTimeline(config).loopS * 3);
    h.src.handleClient({ type: 'relearn' });
    const texts: string[] = [];
    for (const m of h.msgs) {
      if (m.type === 'alert') texts.push(m.message, ...m.history.map((e) => e.message));
      if (m.type === 'doors') texts.push(...m.doors.map((d) => d.name ?? ''));
      if (m.type === 'habits') texts.push(...m.places.map((p) => p.name ?? ''));
    }
    expect(texts.length).toBeGreaterThan(50);
    for (const t of texts) expect(t).not.toMatch(/entered|enters|left the room|exited|came in|walked in|walked out/i);
  });
});

describe('mock: radar offline', () => {
  it('goes offline for 8 s: warning sensor_offline, vitals null with age growing, health says offline, then returns', () => {
    const h = harness();
    h.runUntil(() => h.last('alert')?.reason === 'sensor_offline', 120);
    const offAt = h.clock();
    const from = h.msgs.length;
    h.run(7);
    const during = h.msgs.slice(from);
    const v = during.filter((m): m is VitalsMessage => m.type === 'vitals');
    expect(v.length).toBeGreaterThan(20);
    for (const m of v) expect([m.occupancy, m.heart_bpm, m.breath_rpm, m.distance_mm]).toEqual(['unknown', null, null, null]);
    const ages = v.map((m) => m.age_ms!);
    expect(ages.every((a) => a !== null)).toBe(true);
    for (let i = 1; i < ages.length; i++) expect(ages[i]!).toBeGreaterThanOrEqual(ages[i - 1]!);
    expect(ages[ages.length - 1]! - ages[0]!).toBeGreaterThan(5000);
    const health = during.filter((m): m is HealthMessage => m.type === 'health');
    expect(health.every((m) => m.radar === 'offline' && m.lidar === 'online' && m.hub === 'online')).toBe(true);
    // back online
    h.runUntil(() => h.last('health')?.radar === 'online', 10);
    expect((h.clock() - offAt) / 1000).toBeGreaterThan(7);
    expect((h.clock() - offAt) / 1000).toBeLessThan(10);
    h.run(1);
    expect(h.last('vitals')!.age_ms!).toBeLessThan(500);
    expect(h.last('alert')!.level).toBe('normal');
  });
});

describe('mock: scenarios and speed', () => {
  it('idle: empty room, everything online, no alert, ever', () => {
    const h = harness('idle');
    h.run(120);
    expect(h.msgs.filter((m): m is PersonMessage => m.type === 'person').every((p) => !p.present)).toBe(true);
    expect(h.msgs.filter((m): m is VitalsMessage => m.type === 'vitals').every((v) => v.occupancy === 'vacant')).toBe(true);
    expect(h.msgs.filter((m): m is AlertMessage => m.type === 'alert').every((a) => a.level === 'normal')).toBe(true);
    expect(h.msgs.filter((m): m is HealthMessage => m.type === 'health').every((x) => x.radar === 'online' && x.lidar === 'online')).toBe(true);
    expect((h.last('room') as RoomMessage).status).toBe('ready');
  });

  it('offline: lidar and radar offline, no readings, a sensor_offline warning that escalates by itself', () => {
    const h = harness('offline');
    h.run(T2 / 2);
    expect(h.last('alert')).toMatchObject({ level: 'warning', reason: 'sensor_offline' });
    h.run(T2 + 10);
    for (const m of h.msgs) expect(serverInvariantViolations(m)).toEqual([]);
    expect(h.last('health')).toMatchObject({ hub: 'online', lidar: 'offline', radar: 'offline', source: 'mock' });
    expect(h.last('alert')).toMatchObject({ level: 'emergency', reason: 'sensor_offline' });
    expect(h.last('alert')!.history.map((e) => e.level)).toEqual(['emergency', 'warning']);
    expect(h.last('person')!.present).toBe(false);
    expect(h.last('vitals')).toMatchObject({ occupancy: 'unknown', heart_bpm: null, age_ms: null });
    expect((h.last('room') as RoomMessage).status).toBe('learning');
  });

  it('--speed scales script time but not message rates', () => {
    const h = harness('demo', 10);
    const loopS = buildTimeline(config).loopS;
    h.run(loopS / 10 + 0.5); // one loop in about 9.5 real seconds
    const seq = h.msgs.filter((m): m is AlertMessage => m.type === 'alert').map((a) => a.level);
    expect(seq).toContain('emergency');
    expect(seq).toContain('warning');
    const secs = loopS / 10 + 0.5;
    expect(h.msgs.filter((m) => m.type === 'vitals').length / secs).toBeLessThan(4.6);
    // escalation times are in real time: T2 script seconds at 10x is T2/10 real seconds
    const warn = h.msgs.find((m): m is AlertMessage => m.type === 'alert' && m.level === 'warning' && m.reason === 'still_too_long')!;
    expect(warn.escalates_at_ts! - warn.since_ts!).toBeGreaterThan((T2 * 1000) / 10 - 100);
    expect(warn.escalates_at_ts! - warn.since_ts!).toBeLessThan((T2 * 1000) / 10 + 100);
  });
});

describe('mock: relearn', () => {
  it('forgets and relearns the room when it is empty', () => {
    const h = harness('idle');
    h.run(5);
    expect((h.last('room') as RoomMessage).status).toBe('ready');
    h.src.handleClient({ type: 'relearn' });
    expect((h.last('room') as RoomMessage)).toMatchObject({ status: 'learning', outline: [] });
    h.run(4);
    expect((h.last('room') as RoomMessage).status).toBe('ready');
  });

  it('refuses while a person is in the room', () => {
    const h = harness();
    h.runUntil(() => h.last('person')?.present === true, 30);
    h.src.handleClient({ type: 'relearn' });
    expect((h.last('room') as RoomMessage).status).toBe('ready');
  });
});

describe('mock outline sanity', () => {
  it('outline has no NaN and bins constant is the contract one', () => {
    expect(SCAN_BIN_COUNT).toBe(720);
    for (const [x, y] of buildOutline()) {
      expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
    }
  });
});
