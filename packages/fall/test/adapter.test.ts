/**
 * Tests for the adaptation to docs/contract.md: 720-bin scans, the frame convention, the
 * radar line mapping and polygon zones.
 */
import { describe, expect, it } from 'vitest';
import { AdapterK } from '../src/config.js';
import { downBin, fromContract, toContract } from '../src/frame.js';
import { PlaneScene, type LidarScan } from '../src/plane-scene.js';
import { YdlidarX3 } from '../src/x3-decoder.js';
import type { ContractZone, FrameConfig, Point } from '../src/types.js';
import { LiveSim } from './live-sim.js';
import { addTorso, FRAME_CW, Harness, Noise, Room, scan720, simToContract, x3Revolution } from './sim.js';

/** Learn an empty room, then return the torso clusters a scene finds for `room`. */
function clustersVia(feed: (room: Room, at: number) => LidarScan | null, room: Room) {
  const scene = new PlaneScene();
  let at = 1000;
  for (; at < 9000; at += 143) {
    const s = feed(new Room(), at);
    if (s) scene.update(s);
  }
  let out = scene.update(feed(room, (at += 143))!);
  out = scene.update(feed(room, (at += 143))!);
  return out.torsos;
}

/** The original path: X3 bytes -> the original decoder's 360 one-degree bins. */
function originalScan(room: Room, at: number): LidarScan | null {
  const lidar = new YdlidarX3();
  lidar.angleCorrection = false;
  const noise = new Noise(1);
  const rev = x3Revolution(room, noise, 0);
  for (const b of rev) lidar.feed(b, at);
  for (const b of rev.slice(0, 12)) lidar.feed(b, at); // next zero packet hands the revolution over
  const s = lidar.lastScan();
  return { rangeMm: s.rangeMm.slice(), samples: s.samples, at };
}

/** This port's path: hub-style 720 bins -> downBin. */
function contractScan(room: Room, at: number): LidarScan | null {
  const r = downBin(scan720(room, new Noise(1), 0), at);
  return r.ok ? r.scan : null;
}

/** Detector frame -> the LiDAR's own frame (undo the +0.25 deg internal rotation). */
function unrotate(x: number, y: number): [number, number] {
  const a = (-AdapterK.kInternalRotationDeg * Math.PI) / 180;
  return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
}

describe('720-bin scan mapping', () => {
  for (const [x, y] of [[1.0, -0.5], [-1.2, 1.0], [0.5, -0.8], [1.2, 0.02], [-0.6, -1.3]] as const) {
    it(`a torso at (${x}, ${y}) m lands where the original's 1-degree path puts it`, () => {
      const room = new Room();
      addTorso(room, x, y);
      const orig = clustersVia(originalScan, room);
      const port = clustersVia(contractScan, room);
      expect(orig).toHaveLength(1);
      expect(port).toHaveLength(1);
      const [px, py] = unrotate(port[0]!.cx, port[0]!.cy);
      // The two paths bin the same samples on grids 0.25 deg apart, so a few samples land in
      // different bins; 30 mm is well inside kJoinGapM (150 mm) and kReturnM (700 mm).
      expect(Math.hypot(px - orig[0]!.cx, py - orig[0]!.cy)).toBeLessThan(0.03);
      expect(Math.abs(port[0]!.length - orig[0]!.length)).toBeLessThan(0.05);
    });
  }

  it('refuses scans of the wrong length, bad values or too few returns', () => {
    expect(downBin(new Array(360).fill(1000), 0)).toEqual({ ok: false, why: 'bad_length' });
    expect(downBin([...new Array(719).fill(1000), -1], 0)).toEqual({ ok: false, why: 'bad_value' });
    expect(downBin([...new Array(719).fill(1000), 'x'], 0)).toEqual({ ok: false, why: 'bad_value' });
    const sparse = new Array(720).fill(0);
    for (let i = 0; i < 178; i += 2) sparse[i] = 1500; // 89 one-degree bins
    expect(downBin(sparse, 0)).toEqual({ ok: false, why: 'too_few_returns' });
  });

  it('keeps the nearest in-range return of each pair, dropping returns under 120 mm', () => {
    const mm = new Array(720).fill(2000);
    mm[10] = 1500; mm[11] = 1600; // bin 5
    mm[20] = 100; mm[21] = 1800; // bin 10: 100 mm is in the X3 blind zone
    const r = downBin(mm, 5);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.scan.rangeMm[5]).toBe(1500);
    expect(r.scan.rangeMm[10]).toBe(1800);
    expect(r.scan.at).toBe(5);
  });
});

describe('frame convention (lidar_zero_offset_deg, lidar_clockwise)', () => {
  const configs: FrameConfig[] = [
    { lidar_zero_offset_deg: 0, lidar_clockwise: true },
    { lidar_zero_offset_deg: 0, lidar_clockwise: false },
    { lidar_zero_offset_deg: 90, lidar_clockwise: true },
    { lidar_zero_offset_deg: -135, lidar_clockwise: false },
  ];

  for (const cfg of configs) {
    it(`toContract and fromContract invert each other (${JSON.stringify(cfg)})`, () => {
      for (const p of [[1.0, -0.5], [-2.0, 0.3], [0.1, 1.9]] as const) {
        const c = toContract(p[0], p[1], cfg);
        const back = fromContract(c[0], c[1], cfg);
        expect(back[0]).toBeCloseTo(p[0], 9);
        expect(back[1]).toBeCloseTo(p[1], 9);
      }
    });
  }

  it('LiDAR angle 0 maps to the zero-offset bearing, and the clockwise flag sets the turn', () => {
    // A point at LiDAR angle 30 deg, 2 m away (detector frame adds the 0.25 deg rotation).
    const a = ((30 + AdapterK.kInternalRotationDeg) * Math.PI) / 180;
    const x = 2 * Math.cos(a), y = 2 * Math.sin(a);
    const cw = toContract(x, y, { lidar_zero_offset_deg: 0, lidar_clockwise: true });
    const ccw = toContract(x, y, { lidar_zero_offset_deg: 0, lidar_clockwise: false });
    const off = toContract(x, y, { lidar_zero_offset_deg: 90, lidar_clockwise: true });
    const bearing = (p: Point) => (Math.atan2(p[0], p[1]) * 180) / Math.PI;
    expect(bearing(cw)).toBeCloseTo(30, 6); // clockwise: +30 deg = to the right
    expect(cw[0]).toBeGreaterThan(0);
    expect(bearing(ccw)).toBeCloseTo(-30, 6); // counter-clockwise: to the left
    expect(ccw[0]).toBeLessThan(0);
    expect(bearing(off)).toBeCloseTo(120, 6);
    expect(Math.hypot(...cw)).toBeCloseTo(2000, 6);
  });

  for (const clockwise of [true, false]) {
    it(`a fall is located in contract mm with lidar_clockwise=${clockwise}, and zones follow`, () => {
      const cfg: FrameConfig = { lidar_zero_offset_deg: 0, lidar_clockwise: clockwise };
      const run = (zones: ContractZone[]) => {
        const h = new Harness(cfg);
        h.monitor.setZones(zones);
        h.learn();
        const standing = new Room(); addTorso(standing, 1.0, -0.5);
        h.run(standing, 2000);
        h.step(standing, 220);
        h.run(new Room(), 7000);
        return h.monitor.status(h.now);
      };
      const st = run([]);
      expect(st.state).toBe('fall');
      // The cluster is the visible face of the torso, a little nearer than its centre.
      const expected = simToContract(1.0, -0.5, cfg);
      expect(Math.hypot(st.location![0] - expected[0], st.location![1] - expected[1])).toBeLessThan(150);
      expect(Math.sign(st.location![0])).toBe(clockwise ? -1 : 1);
      // A rest zone drawn around that spot in contract coordinates suppresses it ...
      const box = (cx: number, cy: number): ContractZone => ({
        id: 'bed', name: 'Bed', kind: 'rest',
        polygon: [[cx - 400, cy - 400], [cx + 400, cy - 400], [cx + 400, cy + 400], [cx - 400, cy + 400]],
      });
      expect(run([box(expected[0], expected[1])]).state).toBe('none');
      // ... and the same zone mirrored to the other side does not.
      expect(run([box(-expected[0], expected[1])]).state).toBe('fall');
    });
  }
});

describe('radar line mapping', () => {
  /** A person standing at sim (1.5, 1.0): about 1.8 m away, so the radar says `vacant`. */
  function standingAt(sim: LiveSim): void {
    sim.learn();
    sim.room = new Room(); addTorso(sim.room, 1.5, 1.0);
    sim.radar = { occ: 'vacant', targets: 1, motion: 20 };
    sim.advance(3000);
  }

  it('motion: null is not a target report: never a trigger, never an empty report', () => {
    const sim = new LiveSim();
    standingAt(sim);
    sim.queueRadar(
      { occ: 'vacant', targets: 1, motion: 65 },
      { occ: 'vacant', targets: 0, motion: null },
      { occ: 'vacant', targets: 0, motion: null },
      { occ: 'vacant', targets: 0, motion: null },
    );
    sim.room = new Room();
    sim.radar = { occ: 'vacant', targets: 0, motion: null };
    sim.advance(8000);
    const st = sim.monitor.status(sim.now);
    expect(st.counters.triggers).toBe(0);
    expect(st.counters.radar_lines_without_motion).toBeGreaterThan(20);
    expect(st.state).toBe('none');
  });

  it('a lone motion: null line with a target still keeps presence alive', () => {
    const sim = new LiveSim();
    standingAt(sim);
    sim.radar = { occ: 'vacant', targets: 1, motion: null };
    sim.advance(2000);
    expect(sim.monitor.status(sim.now).health.radar_senses_someone).toBe(true);
  });

  it('a trigger can arrive only through the dropout rule at 4 lines a second', () => {
    const sim = new LiveSim();
    standingAt(sim);
    // 65 is under the sudden-motion bar (70) but over the dropout bar (60).
    sim.queueRadar(
      { occ: 'vacant', targets: 1, motion: 65 },
      { occ: 'vacant', targets: 0, motion: 0 },
      { occ: 'vacant', targets: 0, motion: 0 },
      { occ: 'vacant', targets: 0, motion: 0 },
    );
    sim.room = new Room(); // the torso leaves the plane at the same time
    sim.radar = { occ: 'vacant', targets: 0, motion: 0 };
    sim.advance(1500);
    expect(sim.monitor.status(sim.now).counters.triggers).toBe(1);
    sim.advance(6000);
    const st = sim.monitor.status(sim.now);
    expect(st.state).toBe('fall');
    expect(st.detector_reason).toBe('verified');
  });

  it('the dropout rule needs motion of 60 or more just before', () => {
    const sim = new LiveSim();
    standingAt(sim);
    sim.queueRadar({ occ: 'vacant', targets: 1, motion: 55 });
    sim.room = new Room();
    sim.radar = { occ: 'vacant', targets: 0, motion: 0 };
    sim.advance(8000);
    const st = sim.monitor.status(sim.now);
    expect(st.counters.triggers).toBe(0);
    expect(st.state).toBe('none');
  });

  it('occ "unknown" with no target reports nothing about presence', () => {
    const sim = new LiveSim();
    sim.learn();
    sim.radar = { occ: 'unknown', targets: 0, motion: 0 };
    sim.advance(5000);
    expect(sim.monitor.status(sim.now).health.radar_senses_someone).toBe(false);
  });
});

describe('zones as contract polygons', () => {
  const dropAt = (zones: ContractZone[]) => {
    const h = new Harness();
    h.monitor.setZones(zones);
    h.learn();
    const standing = new Room(); addTorso(standing, -1.0, 0.8);
    h.run(standing, 2000);
    h.step(standing, 220);
    h.run(new Room(), 8000);
    return h.monitor.status(h.now);
  };
  const spot = simToContract(-1.0, 0.8);

  it('a non-rectangular polygon (a triangle) around the spot is honoured', () => {
    const tri: ContractZone = {
      id: 'chair', name: 'Armchair', kind: 'rest',
      polygon: [[spot[0] - 700, spot[1] - 500], [spot[0] + 700, spot[1] - 500], [spot[0], spot[1] + 800]],
    };
    const st = dropAt([tri]);
    expect(st.state).toBe('none');
    expect(st.counters.zones_used).toBe(1);
  });

  it('an "other" zone is ignored, and so is anything past eight', () => {
    const other: ContractZone = {
      id: 'desk', name: 'Desk', kind: 'other',
      polygon: [[spot[0] - 500, spot[1] - 500], [spot[0] + 500, spot[1] - 500], [spot[0] + 500, spot[1] + 500], [spot[0] - 500, spot[1] + 500]],
    };
    const far: ContractZone = { id: 'far', name: 'far', kind: 'exit', polygon: [[5000, 5000], [5100, 5000], [5100, 5100]] };
    const st = dropAt([other, ...Array.from({ length: 9 }, (_, i) => ({ ...far, id: `far${i}` }))]);
    expect(st.state).toBe('fall');
    expect(st.counters.zones_used).toBe(8);
    expect(st.counters.zones_ignored).toBe(2);
  });
});

describe('frame default', () => {
  it('FRAME_CW is the tracker default (offset 0, clockwise)', () => {
    expect(FRAME_CW).toEqual({ lidar_zero_offset_deg: 0, lidar_clockwise: true });
  });
});
