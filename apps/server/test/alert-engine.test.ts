import { describe, expect, it } from 'vitest';
import { parseServerMessage, serverInvariantViolations, type AlertMessage, type HealthMessage, type PersonMessage, type Zone } from '@wth/contract';
import { RuleAlertEngine } from '../src/alert/engine.js';
import type { AlertInput, FallSignal, PlaceRef, StayVerdict } from '../src/seams.js';

const ZONES: Zone[] = [
  { id: 'chair', name: 'Chair', kind: 'rest', polygon: [[-400, 300], [400, 300], [400, 1000], [-400, 1000]] },
  { id: 'doorway', name: 'Doorway', kind: 'exit', polygon: [[-2000, 1700], [-1500, 1700], [-1500, 2700], [-2000, 2700]] },
];
const T0 = 1_764_000_000_000;
const T1 = 12;
const T2 = 10;

type Alert = Omit<AlertMessage, 'type' | 'ts'>;
interface PersonSpec { x?: number; y?: number; still?: number; present?: boolean; zone?: string | null }

function personAt(now: number, p: PersonSpec | null): PersonMessage | null {
  if (p === null) return null;
  if (p.present === false) {
    return { type: 'person', ts: now, present: false, x_mm: null, y_mm: null, bearing_deg: null, distance_mm: null, speed_mms: null, heading_deg: null, still_s: null, zone: null, predicted_path: null };
  }
  const x = p.x ?? 900;
  const y = p.y ?? 2300;
  return {
    type: 'person', ts: now, present: true, x_mm: x, y_mm: y, bearing_deg: 0, distance_mm: Math.hypot(x, y), speed_mms: 0, heading_deg: null,
    still_s: p.still ?? 0, zone: p.zone ?? null, predicted_path: [[x, y], [x, y], [x, y], [x, y]],
  };
}

interface Tick {
  person?: PersonSpec | null;
  health?: Partial<HealthMessage>;
  roomStatus?: AlertInput['roomStatus'];
  verdict?: (placeId: string, s: number) => StayVerdict;
  place?: PlaceRef | null;
  fall?: FallSignal;
}

/** Drives an engine on a stepped clock and keeps the latest alert it sent. */
class Harness {
  readonly engine = new RuleAlertEngine({ zones: ZONES });
  now = T0;
  last: Alert | null = null;
  sent: Array<Alert & { ts: number }> = [];

  tick(t: Tick = {}): Alert {
    const out = this.engine.update({
      nowMs: this.now,
      person: personAt(this.now, t.person === undefined ? {} : t.person),
      roomStatus: t.roomStatus === undefined ? 'ready' : t.roomStatus,
      health: { type: 'health', ts: this.now, hub: 'online', lidar: 'online', radar: 'online', source: 'replay', ...t.health },
      unusualStay: t.verdict ?? (() => 'not_enough_history'),
      ...(t.place !== undefined ? { placeAt: () => t.place ?? null } : {}),
      fallbackLimitS: T1,
      escalationS: T2,
      ...(t.fall ? { fall: t.fall } : {}),
    });
    if (out) {
      const msg = { type: 'alert' as const, ts: this.now, ...out };
      // every message the engine sends is a valid contract message
      expect(parseServerMessage(msg).ok).toBe(true);
      expect(serverInvariantViolations(msg)).toEqual([]);
      this.last = out;
      this.sent.push({ ...out, ts: this.now });
    }
    return this.last!;
  }

  /** Advance `ms` in steps of `step`, calling `f(elapsedMs)` for each tick's input. */
  run(ms: number, f: (elapsed: number) => Tick, step = 100): Alert {
    const start = this.now;
    while (this.now - start < ms) {
      this.now += step;
      this.tick(f(this.now - start));
    }
    return this.last!;
  }
}

/** A person standing still since `t0` (ms, engine clock) at the spot. */
const stillSince = (h: Harness, t0: number, extra: PersonSpec = {}): PersonSpec => ({ still: (h.now - t0) / 1000, ...extra });

describe('still_too_long with the fixed limit (no habit history)', () => {
  it('is normal just below the limit and a warning exactly at it, with location, since and escalation', () => {
    const h = new Harness();
    expect(h.tick({ person: { still: 11.9 } }).level).toBe('normal');
    h.now += 100;
    const a = h.tick({ person: { still: 12 } });
    expect(a).toMatchObject({ level: 'warning', reason: 'still_too_long', location: [900, 2300], since_ts: h.now, escalates_at_ts: h.now + T2 * 1000 });
    expect(a.message).toBe('Still for 12 s. No usual pattern here yet.');
  });

  it('becomes an emergency by itself exactly at escalates_at_ts, not one tick before', () => {
    const h = new Harness();
    const t0 = h.now - 12_000;
    const w = h.tick({ person: stillSince(h, t0) });
    const at = w.escalates_at_ts!;
    h.run(T2 * 1000 - 100, () => ({ person: stillSince(h, t0) }));
    expect(h.last!.level).toBe('warning');
    expect(h.now).toBe(at - 100);
    h.now += 100;
    const e = h.tick({ person: stillSince(h, t0) });
    expect(e).toMatchObject({ level: 'emergency', reason: 'still_too_long', since_ts: at, escalates_at_ts: null });
    expect(e.message).toBe('Still for 22 s. No usual pattern here yet. Check on them now.');
    expect(e.history.map((x) => x.level)).toEqual(['emergency', 'warning']);
  });

  it('cause clears one tick before escalation: back to normal, never an emergency', () => {
    const h = new Harness();
    const t0 = h.now - 12_000;
    const w = h.tick({ person: stillSince(h, t0) });
    h.run(T2 * 1000 - 200, () => ({ person: stillSince(h, t0) }));
    h.now += 100; // the tick before escalates_at: the person moves (still_s resets)
    expect(h.now).toBe(w.escalates_at_ts! - 100);
    expect(h.tick({ person: { still: 0.1 } })).toMatchObject({ level: 'normal', reason: null, since_ts: null, escalates_at_ts: null, location: null });
    h.run(5000, () => ({ person: { still: 0.2 } }));
    expect(h.sent.some((a) => a.level === 'emergency')).toBe(false);
    expect(h.last!.history.map((x) => x.level)).toEqual(['normal', 'warning']);
  });

  it('an emergency returns to normal by itself as soon as the person moves', () => {
    const h = new Harness();
    const t0 = h.now - 12_000;
    h.run(11_000, () => ({ person: stillSince(h, t0) }));
    expect(h.last!.level).toBe('emergency');
    h.now += 100;
    expect(h.tick({ person: { x: 1300, still: 0 } }).level).toBe('normal');
  });
});

describe('still_too_long with the habit model', () => {
  const window: PlaceRef = { id: 'place-1', name: 'Window', usual_stay_s: 15 };
  const verdict = (_: string, s: number): StayVerdict => (s > 20 ? 'unusual' : 'usual');

  it('enough history: the habit judges; past the fixed limit but usual is not a warning', () => {
    const h = new Harness();
    expect(h.tick({ person: { still: 19 }, place: window, verdict }).level).toBe('normal');
    h.now += 100;
    const a = h.tick({ person: { still: 21 }, place: window, verdict });
    expect(a).toMatchObject({ level: 'warning', reason: 'still_too_long' });
    expect(a.message).toBe('Still for 21 s at the window. Usual stay here is about 15 s.');
  });

  it('a discovered place without a name is "a spot it learned"', () => {
    const h = new Harness();
    const a = h.tick({ person: { still: 30 }, place: { id: 'place-2', name: null, usual_stay_s: 5 }, verdict: () => 'unusual' });
    expect(a.message).toBe('Still for 30 s at a spot it learned. Usual stay here is about 5 s.');
  });

  it('too little history at a known place: the fixed limit applies and the message says so', () => {
    const h = new Harness();
    expect(h.tick({ person: { still: 11.9 }, place: window }).level).toBe('normal');
    h.now += 100;
    const a = h.tick({ person: { still: 12 }, place: window });
    expect(a.level).toBe('warning');
    expect(a.message).toBe('Still for 12 s at the window. No usual pattern here yet.');
  });

  it('a rest zone with no history never uses the fixed limit (an hour in the chair is fine)', () => {
    const h = new Harness();
    const a = h.tick({ person: { x: 0, y: 650, zone: 'chair', still: 3600 } });
    expect(a.level).toBe('normal');
    h.run(30_000, (e) => ({ person: { x: 0, y: 650, zone: 'chair', still: 3600 + e / 1000 } }));
    expect(h.sent.every((x) => x.level === 'normal')).toBe(true);
  });

  it('a rest zone with history: unusually long there is a warning', () => {
    const h = new Harness();
    const chair: PlaceRef = { id: 'chair', name: 'Chair', usual_stay_s: 600 };
    expect(h.tick({ person: { x: 0, y: 650, zone: 'chair', still: 900 }, place: chair, verdict: (_, s) => (s > 1200 ? 'unusual' : 'usual') }).level).toBe('normal');
    h.now += 100;
    const a = h.tick({ person: { x: 0, y: 650, zone: 'chair', still: 1201 }, place: chair, verdict: (_, s) => (s > 1200 ? 'unusual' : 'usual') });
    expect(a).toMatchObject({ level: 'warning', reason: 'still_too_long', location: [0, 650] });
    expect(a.message).toBe('Still for 1201 s at the chair. Usual stay here is about 600 s.');
  });

  it('a non-rest zone without a habit place is named from the zone, with the fixed limit', () => {
    const h = new Harness();
    const a = h.tick({ person: { x: -1750, y: 2200, zone: 'doorway', still: 13 } });
    expect(a.message).toBe('Still for 13 s at the doorway. No usual pattern here yet.');
  });
});

describe('sensor_offline', () => {
  it('radar offline: a warning with no location, an emergency after T2, normal when it is back', () => {
    const h = new Harness();
    const a = h.tick({ health: { radar: 'offline' } });
    expect(a).toMatchObject({ level: 'warning', reason: 'sensor_offline', location: null, escalates_at_ts: h.now + 10_000 });
    expect(a.message).toBe('Radar offline: vitals are unavailable.');
    const e = h.run(10_000, () => ({ health: { radar: 'offline' } }));
    expect(e).toMatchObject({ level: 'emergency', reason: 'sensor_offline' });
    expect(e.message).toMatch(/Still offline: check the device now\.$/);
    h.now += 100;
    expect(h.tick().level).toBe('normal');
  });

  it('an unpaired radar counts as offline; the hub offline says nothing is monitored', () => {
    const h = new Harness();
    expect(h.tick({ health: { radar: 'unpaired' } }).message).toBe('Radar not paired: vitals are unavailable.');
    h.now += 100;
    expect(h.tick({ health: { hub: 'offline', lidar: 'offline', radar: 'offline' } }).message).toBe('Hub offline: nothing is being monitored.');
  });
});

describe('the LiDAR offline (or the person out of view) during a stillness count', () => {
  it('before the limit: the count pauses (no warning from unseen time), then continues where it was at the same spot', () => {
    const h = new Harness();
    h.tick({ person: { still: 8 } });
    // 30 s offline: the tracker sends nothing new; the engine must not count this time
    const off = h.run(30_000, () => ({ person: null, health: { lidar: 'offline' } }));
    expect(off.reason).toBe('sensor_offline');
    expect(h.sent.some((a) => a.reason === 'still_too_long')).toBe(false);
    // back: the tracker restarted its count at 0 at the same spot; 8 s were already counted
    const back = h.now;
    h.run(3900, () => ({ person: { x: 910, still: (h.now - back) / 1000 } }));
    expect(h.last!.level).toBe('normal');
    h.run(200, () => ({ person: { x: 910, still: (h.now - back) / 1000 } }));
    expect(h.last).toMatchObject({ level: 'warning', reason: 'still_too_long' });
    expect(h.last!.message).toBe('Still for 12 s. No usual pattern here yet.');
  });

  it('seen again somewhere else: that stop is over and the count starts again', () => {
    const h = new Harness();
    h.tick({ person: { still: 11 } });
    h.run(5000, () => ({ person: null, health: { lidar: 'offline' } }));
    const back = h.now;
    h.run(5000, () => ({ person: { x: 2000, still: (h.now - back) / 1000 } }));
    expect(h.last!.level).toBe('normal');
  });

  it('a warning already up stays up while the LiDAR is offline, says so, and keeps its escalation clock', () => {
    const h = new Harness();
    const w = h.tick({ person: { still: 13 } });
    expect(w.level).toBe('warning');
    h.now += 100;
    const held = h.tick({ person: null, health: { lidar: 'offline' } });
    expect(held).toMatchObject({ level: 'warning', reason: 'still_too_long', location: [900, 2300], escalates_at_ts: w.escalates_at_ts });
    expect(held.message).toBe('Still for 13 s. No usual pattern here yet. Not seen since: the LiDAR is offline.');
    h.run(w.escalates_at_ts! - h.now, () => ({ person: null, health: { lidar: 'offline' } }));
    expect(h.last).toMatchObject({ level: 'emergency', reason: 'still_too_long' });
    // the LiDAR is back and the person has moved away: over
    h.now += 100;
    expect(h.tick({ person: { x: 2500, still: 0 } }).level).toBe('normal');
  });

  it('lost from view while still (not present): the cause is held, never read as an empty room', () => {
    const h = new Harness();
    h.tick({ person: { still: 14 } });
    h.now += 100;
    const a = h.tick({ person: { present: false } });
    expect(a).toMatchObject({ level: 'warning', reason: 'still_too_long' });
    expect(a.message).toMatch(/Not seen since: lost from view\.$/);
  });
});

describe('the room learning (or relearning)', () => {
  it('learning: normal level, but the message says nobody can be checked, never "nobody in view"', () => {
    const h = new Harness();
    const a = h.tick({ roomStatus: 'learning', person: { present: false } });
    expect(a).toMatchObject({ level: 'normal', reason: null });
    expect(a.message).toBe('Learning the room. Nobody can be checked yet.');
    expect(a.message).not.toMatch(/nobody in view|all fine/i);
  });

  it('a relearn during a warning does not clear it: learning is unknown, not empty', () => {
    const h = new Harness();
    h.tick({ person: { still: 13 } });
    const a = h.run(3000, () => ({ roomStatus: 'learning', person: { present: false } }));
    expect(a).toMatchObject({ level: 'warning', reason: 'still_too_long' });
    expect(a.message).toMatch(/Not seen since: the room is being learned again\.$/);
  });

  it('room status null (no room yet) is also learning', () => {
    const h = new Harness();
    expect(h.tick({ roomStatus: null, person: null }).message).toBe('Learning the room. Nobody can be checked yet.');
  });
});

describe('the fall signal and several causes at once', () => {
  const fall = (state: FallSignal['state'], location: [number, number] | null = [700, 1900]): FallSignal => ({ state, location, message: `Check on them (${state}).` });

  it('fall: an emergency at once (no warning first), at its location', () => {
    const h = new Harness();
    const a = h.tick({ fall: fall('fall') });
    expect(a).toMatchObject({ level: 'emergency', reason: 'fall', location: [700, 1900], since_ts: h.now, escalates_at_ts: null, message: 'Check on them (fall).' });
    h.now += 100;
    expect(h.tick({ fall: fall('none') }).level).toBe('normal');
  });

  it('possible_fall: a warning that never escalates by time', () => {
    const h = new Harness();
    expect(h.tick({ fall: fall('possible_fall') })).toMatchObject({ level: 'warning', reason: 'possible_fall', escalates_at_ts: null });
    h.run(120_000, () => ({ fall: fall('possible_fall') }), 1000);
    expect(h.last).toMatchObject({ level: 'warning', reason: 'possible_fall' });
  });

  it('two warnings at once: still_too_long wins over sensor_offline', () => {
    const h = new Harness();
    const a = h.tick({ person: { still: 13 }, health: { radar: 'offline' } });
    expect(a).toMatchObject({ level: 'warning', reason: 'still_too_long' });
  });

  it('fall wins over a still_too_long emergency', () => {
    const h = new Harness();
    const t0 = h.now - 12_000;
    h.run(10_100, () => ({ person: stillSince(h, t0) }));
    expect(h.last!.level).toBe('emergency');
    h.now += 100;
    expect(h.tick({ person: stillSince(h, t0), fall: fall('fall') })).toMatchObject({ level: 'emergency', reason: 'fall' });
  });

  it('a higher-precedence warning never lowers an emergency: possible_fall beside a still_too_long emergency', () => {
    const h = new Harness();
    const t0 = h.now - 12_000;
    h.run(10_000, () => ({ person: stillSince(h, t0) }));
    h.now += 100;
    const a = h.tick({ person: stillSince(h, t0), fall: fall('possible_fall') });
    expect(a).toMatchObject({ level: 'emergency', reason: 'still_too_long' });
  });

  it('a sensor_offline emergency stays an emergency when a still_too_long warning starts', () => {
    const h = new Harness();
    h.run(10_100, () => ({ health: { radar: 'offline' } }));
    expect(h.last).toMatchObject({ level: 'emergency', reason: 'sensor_offline' });
    h.now += 100;
    expect(h.tick({ person: { still: 13 }, health: { radar: 'offline' } })).toMatchObject({ level: 'emergency', reason: 'sensor_offline' });
  });

  it('when the stronger cause clears, the other one shows with its own escalation clock', () => {
    const h = new Harness();
    h.tick({ health: { radar: 'offline' } });
    const startOffline = h.now;
    h.run(3000, () => ({ person: { still: 13 }, health: { radar: 'offline' } }));
    h.now += 100;
    const a = h.tick({ person: { still: 16.1 } });
    expect(a).toMatchObject({ level: 'warning', reason: 'still_too_long', since_ts: startOffline });
    expect(a.escalates_at_ts).toBe(startOffline + 100 + 10_000); // the still cause began one tick after the radar went
  });
});

describe('history and sending', () => {
  it('one entry per level change, newest first, at most 20', () => {
    const h = new Harness();
    for (let i = 0; i < 15; i++) {
      h.now += 1000;
      h.tick({ person: { still: 13 } });
      h.now += 1000;
      h.tick({ person: { still: 0 } });
    }
    const hist = h.last!.history;
    expect(hist).toHaveLength(20);
    expect(hist[0]).toMatchObject({ level: 'normal', reason: null, ts: h.now });
    expect(hist[1]).toMatchObject({ level: 'warning', reason: 'still_too_long' });
    for (let i = 1; i < hist.length; i++) expect(hist[i]!.ts).toBeLessThan(hist[i - 1]!.ts);
  });

  it('sends on change and once a second while not normal; normal does not repeat', () => {
    const h = new Harness();
    h.tick({ person: { still: 1 } });
    h.run(5000, (e) => ({ person: { still: 1 + e / 1000 } }));
    expect(h.sent).toHaveLength(1); // the first normal only
    h.sent.length = 0;
    h.run(4000, (e) => ({ person: { still: 13 + e / 1000 } }));
    expect(h.sent).toHaveLength(4); // the change, then 1/s
    expect(h.sent.map((a) => a.message)).toEqual([
      'Still for 13 s. No usual pattern here yet.',
      'Still for 14 s. No usual pattern here yet.',
      'Still for 15 s. No usual pattern here yet.',
      'Still for 16 s. No usual pattern here yet.',
    ]);
  });
});

describe('the demo switch: still_too_long paused', () => {
  const fall = (state: FallSignal['state']): FallSignal => ({ state, location: [700, 1900], message: `Check on them (${state}).` });

  it('starts unpaused, and every message says so', () => {
    const h = new Harness();
    expect(h.engine.stillAlertsPaused).toBe(false);
    expect(h.tick().still_alerts_paused).toBe(false);
  });

  it('paused: no still_too_long however long the person is still, and the flag is in every message', () => {
    const h = new Harness();
    const t0 = h.now;
    h.engine.setStillAlertsPaused(true, h.now);
    h.run(600_000, () => ({ person: stillSince(h, t0) }), 1000);
    expect(h.sent.some((a) => a.reason === 'still_too_long')).toBe(false);
    expect(h.sent.every((a) => a.still_alerts_paused)).toBe(true);
    expect(h.last).toMatchObject({ level: 'normal', still_alerts_paused: true });
  });

  it('paused: a fall is still an emergency at once, and sensor offline still alerts', () => {
    const h = new Harness();
    const t0 = h.now - 60_000;
    h.engine.setStillAlertsPaused(true, h.now);
    h.tick({ person: stillSince(h, t0) });
    h.now += 100;
    expect(h.tick({ person: stillSince(h, t0), fall: fall('fall') })).toMatchObject({ level: 'emergency', reason: 'fall', still_alerts_paused: true });
    h.now += 100;
    expect(h.tick({ person: stillSince(h, t0), fall: fall('possible_fall') })).toMatchObject({ level: 'warning', reason: 'possible_fall' });
    h.now += 100;
    expect(h.tick({ person: stillSince(h, t0), health: { radar: 'offline' } })).toMatchObject({ level: 'warning', reason: 'sensor_offline' });
  });

  it('an active still_too_long emergency clears at once on pause, with one history entry', () => {
    const h = new Harness();
    const t0 = h.now - 12_000;
    h.run(10_100, () => ({ person: stillSince(h, t0) }));
    expect(h.last).toMatchObject({ level: 'emergency', reason: 'still_too_long' });
    const before = h.last!.history.length;
    h.now += 100;
    h.engine.setStillAlertsPaused(true, h.now);
    const a = h.tick({ person: stillSince(h, t0) });
    expect(a).toMatchObject({ level: 'normal', reason: null, since_ts: null, escalates_at_ts: null, location: null, still_alerts_paused: true });
    expect(a.history.length).toBe(before + 1);
    expect(a.history[0]).toEqual({ ts: h.now, level: 'normal', reason: null, message: 'Still-too-long alerts paused for the demo' });
  });

  it('pausing during a still_too_long emergency falls back to the next cause by precedence (sensor_offline)', () => {
    const h = new Harness();
    const t0 = h.now - 12_000;
    h.run(10_100, () => ({ person: stillSince(h, t0), health: { radar: 'offline' } }));
    expect(h.last).toMatchObject({ level: 'emergency', reason: 'still_too_long' });
    h.now += 100;
    h.engine.setStillAlertsPaused(true, h.now);
    // the radar has been offline as long as the stillness, so its own escalation is due too
    expect(h.tick({ person: stillSince(h, t0), health: { radar: 'offline' } })).toMatchObject({ level: 'emergency', reason: 'sensor_offline', still_alerts_paused: true });
  });

  it('after resuming, a new warning needs the full warning time again, then escalates as usual', () => {
    const h = new Harness();
    const t0 = h.now;
    h.engine.setStillAlertsPaused(true, h.now);
    h.run(60_000, () => ({ person: stillSince(h, t0) }));
    h.now += 100;
    h.engine.setStillAlertsPaused(false, h.now);
    const resumedAt = h.now;
    const r = h.tick({ person: stillSince(h, t0) });
    expect(r).toMatchObject({ level: 'normal', still_alerts_paused: false });
    expect(r.history[0]!.message).toBe('Still-too-long alerts resumed');
    h.run(T1 * 1000 - 100, () => ({ person: stillSince(h, t0) }));
    expect(h.last!.level).toBe('normal');
    h.now += 100;
    const w = h.tick({ person: stillSince(h, t0) });
    expect(h.now - resumedAt).toBe(T1 * 1000);
    expect(w).toMatchObject({ level: 'warning', reason: 'still_too_long', escalates_at_ts: h.now + T2 * 1000 });
    expect(w.message).toBe(`Still for ${T1} s. No usual pattern here yet.`);
  });

  it('setting the value it already has does nothing (no history entry)', () => {
    const h = new Harness();
    h.tick();
    h.engine.setStillAlertsPaused(false, h.now);
    h.now += 100;
    h.tick();
    expect(h.last!.history).toEqual([]);
  });
});
