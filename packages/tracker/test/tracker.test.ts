import { describe, expect, it } from 'vitest';
import { PersonTracker, type PersonFields } from '../src/index.js';
import { ScanSimulator, type Disc } from '../src/sim/scan-sim.js';
import { makeRng } from '../src/rng.js';
import { rect, truthAt, walk, type Trajectory } from '../src/sim/trajectories.js';
import type { Point } from '../src/types.js';
import { feed, LAG, learnedRun, PERIOD, ROOM } from './helpers.js';

const WALKER = { cruise: 1000, accel: 1000, turnRateDeg: 150, radius: 160 };

function trajectory(start: Point, legs: { target: Point; dwellS: number }[], seed = 5): Trajectory {
  return walk(start, legs.map((l) => ({ ...l, label: null })), WALKER, makeRng(seed));
}

/** Person discs at sim time for a trajectory that starts at `offset` ms (nobody before or after). */
function discsOf(tr: Trajectory, offset: number): (t: number) => Disc[] {
  const end = tr.samples[tr.samples.length - 1]!.t;
  return (t) => (t - offset < 0 || t - offset > end ? [] : [{ x: truthAt(tr, t - offset).x, y: truthAt(tr, t - offset).y, r: tr.radius }]);
}

describe('empty room', () => {
  it('gives present = false on every scan for 2 minutes after learning (no ghosts), on 3 seeds', () => {
    for (const seed of [1, 2, 3]) {
      const run = learnedRun({}, ROOM, seed);
      let n = 0;
      feed(run, 120_000, () => [], (u) => {
        n++;
        expect(u.person?.present).toBe(false);
      });
      expect(n).toBe(720);
    }
  });

  it('says nothing about a person while the room is still learning', () => {
    const t = new PersonTracker();
    const sim = new ScanSimulator(ROOM, { seed: 4 });
    const u = t.onScan(sim.scan(PERIOD));
    expect(u.room?.status).toBe('learning');
    expect(u.person).toBeUndefined();
  });
});

describe('tracking a walking person', () => {
  // A known path: in, a right-angle turn, across, out of view of no-one (all inside the room).
  const tr = trajectory([-2000, 1000], [
    { target: [-2000, 3500], dwellS: 0.5 },
    { target: [2000, 3500], dwellS: 0.5 },
    { target: [2000, 1200], dwellS: 1 },
  ]);

  it('follows the true centre within 100 mm RMS and 250 mm worst case, and keeps one track', () => {
    // Bound from the noise model: centre noise ~60 mm per scan before filtering, plus the
    // surface_to_centre_mm estimate (120) vs the true offset of a 160 mm disc (pi r / 4 = 126),
    // plus filter lag in the turns (accel sigma 1.5 m/s^2). Settling (first 1 s) is excluded.
    const run = learnedRun({}, ROOM, 11);
    const offset = run.ms + 500;
    const errs: number[] = [];
    const ids = new Set<number>();
    feed(run, tr.samples[tr.samples.length - 1]!.t + 1000, discsOf(tr, offset), (u, tEff) => {
      const truth = discsOf(tr, offset)(tEff)[0];
      if (!truth || tEff - offset < 1000) return;
      expect(u.person?.present).toBe(true);
      errs.push(Math.hypot(u.person!.x_mm! - truth.x, u.person!.y_mm! - truth.y));
      ids.add(run.tracker.frame!.trackId);
    });
    const rms = Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / errs.length);
    expect(errs.length).toBeGreaterThan(50);
    expect(rms).toBeLessThan(100);
    expect(Math.max(...errs)).toBeLessThan(250);
    expect(ids.size).toBe(1);
  });

  it('keeps the person through one or two missed scans (scans skipped entirely)', () => {
    const run = learnedRun({}, ROOM, 12);
    const offset = run.ms;
    const seen: boolean[] = [];
    feed(run, 12_000, discsOf(tr, offset), (u) => seen.push(u.person!.present), (s, k) => (k === 30 || k === 40 || k === 41 ? null : s));
    expect(seen.slice(6).every(Boolean)).toBe(true);
  });

  it('bins with no returns neither create nor kill a track', () => {
    const run = learnedRun({}, ROOM, 13);
    const offset = run.ms;
    const rng = makeRng(99);
    const present: boolean[] = [];
    // Every scan: 40 % of all bins blanked at random; scans 30-31: the person's own bins all blanked.
    feed(run, 12_000, discsOf(tr, offset), (u) => present.push(u.person!.present), (s, k) => {
      const mm = s.mm.map((v) => (rng.next() < 0.4 ? 0 : v));
      if (k === 30 || k === 31) {
        const p = discsOf(tr, offset)(s.ms)[0]!;
        const b = run.sim.binFor((Math.atan2(p.x, p.y) * 180) / Math.PI);
        for (let d = -25; d <= 25; d++) mm[(b + d + 720) % 720] = 0;
      }
      return { ...s, mm };
    });
    expect(present.slice(6).every(Boolean)).toBe(true);
    // And blank scans in an empty room never create one.
    const empty = learnedRun({}, ROOM, 14);
    feed(empty, 5000, () => [], (u) => expect(u.person!.present).toBe(false), (s, k) => (k % 2 ? { ...s, mm: new Array<number>(720).fill(0) } : s));
  });

  it('heading is null when still, set when walking; predicted_path is null exactly when not present and has 4 points otherwise', () => {
    const run = learnedRun({}, ROOM, 15);
    const stopTr = trajectory([-1500, 1500], [{ target: [1500, 2500], dwellS: 8 }, { target: [-1000, 3000], dwellS: 1 }]);
    const offset = run.ms + 2000;
    let walkingHeadings = 0;
    feed(run, 2000 + stopTr.samples[stopTr.samples.length - 1]!.t + 3000, discsOf(stopTr, offset), (u, tEff) => {
      const p = u.person!;
      if (!p.present) expect(p.predicted_path).toBeNull();
      else expect(p.predicted_path).toHaveLength(4);
      const truth = truthAt(stopTr, tEff - offset);
      const stopStart = stopTr.stops[0]!.startMs;
      const inStop = tEff - offset > stopStart + 1500 && tEff - offset < stopTr.stops[0]!.endMs;
      if (p.present && inStop) {
        expect(p.heading_deg).toBeNull();
        for (const pt of p.predicted_path!) expect(pt).toEqual([p.x_mm, p.y_mm]);
      }
      if (p.present && truth.moving && Math.hypot(truth.vx, truth.vy) > 700 && p.heading_deg !== null) walkingHeadings++;
    });
    expect(walkingHeadings).toBeGreaterThan(10);
  });
});

describe('still_s', () => {
  it('is within 1 s of the truth after 30 s standing still, and resets when the person walks off', () => {
    const run = learnedRun({}, ROOM, 21);
    const tr = trajectory([-2000, 1200], [{ target: [500, 2500], dwellS: 30 }, { target: [2000, 3500], dwellS: 2 }]);
    const stop = tr.stops[0]!;
    const offset = run.ms + 500;
    let checked = 0;
    const afterWalkOff: number[] = [];
    feed(run, tr.samples[tr.samples.length - 1]!.t + 1500, discsOf(tr, offset), (u, tEff) => {
      const t = tEff - offset;
      const p = u.person!;
      if (t > stop.startMs + 2000 && t < stop.endMs) {
        const truthStill = (t - stop.startMs) / 1000;
        expect(Math.abs(p.still_s! - truthStill)).toBeLessThan(1);
        checked++;
      }
      if (t > stop.endMs && t < stop.endMs + 2000) afterWalkOff.push(p.still_s!);
    });
    expect(checked).toBeGreaterThan(150);
    expect(afterWalkOff.length).toBeGreaterThan(5);
    // Leaving the 250 mm radius from standstill takes ~0.7 s at 1 m/s^2, then still_s restarts near 0.
    expect(Math.min(...afterWalkOff)).toBeLessThan(0.5);
    expect(afterWalkOff[afterWalkOff.length - 1]!).toBeLessThan(1);
  });
});

describe('a second moving blob', () => {
  it('does not steal the track from the person already followed', () => {
    const run = learnedRun({}, ROOM, 31);
    const a = trajectory([-2000, 2000], [{ target: [2000, 2000], dwellS: 6 }], 1);
    // B walks the other way on a parallel line 0.9 m away, so the two pass each other.
    const b = trajectory([2000, 2900], [{ target: [-2000, 2900], dwellS: 1 }], 2);
    const offset = run.ms + 500;
    const offsetB = offset;
    const discs = (t: number): Disc[] => [...discsOf(a, offset)(t), ...discsOf(b, offsetB)(t)];
    let checked = 0;
    let minSep = Infinity;
    let firstId: number | null = null;
    feed(run, 12_000, discs, (u, tEff) => {
      const ta = discsOf(a, offset)(tEff)[0];
      const tb = discsOf(b, offsetB)(tEff)[0];
      if (!ta || tEff - offset < 1500 || !u.person!.present) return;
      firstId ??= run.tracker.frame!.trackId;
      if (tb) minSep = Math.min(minSep, Math.hypot(ta.x - tb.x, ta.y - tb.y));
      expect(Math.hypot(u.person!.x_mm! - ta.x, u.person!.y_mm! - ta.y)).toBeLessThan(400);
      expect(run.tracker.frame!.trackId).toBe(firstId);
      checked++;
    });
    expect(checked).toBeGreaterThan(40);
    expect(minSep).toBeLessThan(1000); // the second blob really came close
  });
});

describe('room learning', () => {
  it('relearn forgets the room: a moved chair is a "person" until relearn, then it is background', () => {
    const run = learnedRun({}, ROOM, 41);
    const moved = { walls: ROOM.walls, furniture: [...ROOM.furniture, rect(800, 2000, 1250, 2450)] };
    run.sim = new ScanSimulator(moved, { seed: 42 });
    let last: PersonFields | undefined;
    feed(run, 3000, () => [], (u) => (last = u.person));
    expect(last!.present).toBe(true); // a 45 cm box looks like a still person: a stated limitation
    const r = run.tracker.relearn(0);
    expect(r.room?.status).toBe('learning');
    let ready = false;
    const afterReady: boolean[] = [];
    feed(run, 20_000, () => [], (u) => {
      if (u.room?.status === 'ready') ready = true;
      else if (ready && u.person) afterReady.push(u.person.present);
    });
    expect(ready).toBe(true);
    expect(afterReady.length).toBeGreaterThan(40);
    expect(afterReady.every((p) => !p)).toBe(true);
  });

  it('a person standing still during learning becomes background (stated behaviour) and the outline is in the contract frame', () => {
    const t = new PersonTracker();
    const sim = new ScanSimulator(ROOM, { seed: 43 });
    const still: Disc[] = [{ x: 0, y: 2500, r: 160 }];
    let ms = 0;
    for (let k = 0; k < 75; k++) t.onScan(sim.scan((ms += PERIOD), () => still));
    expect(t.room.status).toBe('ready');
    expect(t.roomQuality.coverage).toBeGreaterThan(0.95);
    const u = t.onScan(sim.scan((ms += PERIOD), () => still));
    expect(u.person!.present).toBe(false);
    // Outline: the back wall (y = -800) appears behind the device, the far wall (y = 4700) ahead.
    const ys = t.roomFields().outline.map((p) => p[1]);
    expect(Math.min(...ys)).toBeLessThan(-700);
    expect(Math.max(...ys)).toBeGreaterThan(4500);
  });

  it('returns in an open sector (nothing seen there during learning) need a person-sized cluster', () => {
    // No wall at all on the right-hand side beyond the room: a 3 m gap in the right wall.
    const open = { walls: [[-3000, -800], [3000, -800], [3000, 1000], [9000, 1000], [9000, 4000], [3000, 4000], [3000, 4700], [-3000, 4700]] as Point[], furniture: [] };
    const run = learnedRun({}, open, 51);
    const rng = makeRng(5);
    let presentNoise = 0;
    feed(run, 10_000, () => [], (u) => (presentNoise += u.person!.present ? 1 : 0), (s) => {
      const mm = [...s.mm];
      const b = run.sim.binFor(70 + rng.uniform(-5, 5));
      mm[b] = 3000 + Math.round(rng.uniform(0, 3000));
      return { ...s, mm };
    });
    expect(presentNoise).toBe(0);
    let seen = 0;
    feed(run, 3000, () => [{ x: 3800, y: 2500, r: 160 }], (u) => (seen += u.person!.present ? 1 : 0));
    expect(seen).toBeGreaterThan(10);
  });
});

describe('zones', () => {
  it('reports the zone id by point-in-polygon, null outside', () => {
    const zones = [{ id: 'bed', name: 'Bed', kind: 'rest' as const, polygon: [[-2500, 3000], [-1000, 3000], [-1000, 3600], [-2500, 3600]] as Point[] }];
    const run = learnedRun({ zones }, ROOM, 61);
    let last: PersonFields | undefined;
    feed(run, 2000, () => [{ x: -1700, y: 3150, r: 160 }], (u) => (last = u.person));
    expect(last!.zone).toBe('bed');
    feed(run, 4000, () => [{ x: 1500, y: 2000, r: 160 }], (u) => (last = u.person));
    expect(last!.present).toBe(true);
    expect(last!.zone).toBeNull();
  });
});

describe('robustness', () => {
  it('a hub clock jump (reboot) restarts the track instead of predicting across the gap', () => {
    const run = learnedRun({}, ROOM, 71);
    feed(run, 3000, () => [{ x: 0, y: 2000, r: 160 }]);
    const id = run.tracker.frame!.trackId;
    const u = run.tracker.onScan({ ...run.sim.scan(run.ms + PERIOD, () => [{ x: 0, y: 2000, r: 160 }]), ms: 500 });
    expect(u.person!.present).toBe(false);
    expect(run.tracker.frame!.trackId).toBe(id + 1);
  });
  it('LAG constant in the tests matches the default config', () => {
    expect(new PersonTracker().config.scan_time_lag_ms).toBe(LAG);
  });
});
