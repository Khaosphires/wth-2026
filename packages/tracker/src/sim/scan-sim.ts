/**
 * LiDAR scan simulator: ray-casts a room (walls + furniture polygons) and people (discs) from the
 * device at the origin and produces contract-A `scan` lines.
 *
 * Sensor model (YDLIDAR X3 figures from the package brief, NOT measured by us):
 * - one revolution per `periodMs` (6 Hz default); the hub stamps `ms` at the END of a revolution
 *   (firmware/hub-s3/src/core/scan_assembler.h);
 * - one sample every `sampleStepDeg` (0.72 deg default, inside the stated 0.6-1 deg), random phase
 *   per revolution, so roughly a third of the 0.5-deg bins are empty in any one scan;
 * - a sample goes to the nearest bin; several samples in one bin keep the smallest distance (as the hub);
 * - range noise: Gaussian, sigma 20 mm under 1 m, 1 % of range beyond (treated as 1 sigma);
 * - random dropouts with probability `dropout`; nothing outside 0.12-8 m;
 * - each sample is taken at its own time inside the revolution, so moving people are smeared as on
 *   the real sensor.
 */
import { bearingToLidarDeg, lidarDegToBin, rayCircle, raySegment, type LidarMount } from '../geometry.js';
import { makeRng, type Rng } from '../rng.js';
import { SCAN_BINS, type Point, type ScanLine } from '../types.js';

export interface Disc {
  x: number;
  y: number;
  r: number;
}

export interface World {
  /** Room outline, closed polygon (last point joins the first). */
  walls: Point[];
  /** Furniture outlines at table height, closed polygons. */
  furniture: Point[][];
}

export interface ScanSimOptions {
  mount: LidarMount;
  periodMs: number;
  sampleStepDeg: number;
  dropout: number;
  sigmaNearMm: number;
  sigmaNearLimitMm: number;
  sigmaFarFrac: number;
  minRangeMm: number;
  maxRangeMm: number;
  seed: number;
}

export const DEFAULT_SIM: ScanSimOptions = {
  mount: { lidar_zero_offset_deg: 0, lidar_clockwise: true },
  periodMs: 1000 / 6,
  sampleStepDeg: 0.72,
  dropout: 0.03,
  sigmaNearMm: 20,
  sigmaNearLimitMm: 1000,
  sigmaFarFrac: 0.01,
  minRangeMm: 120,
  maxRangeMm: 8000,
  seed: 1,
};

/** People (and other moving blobs) at time t ms. */
export type PeopleAt = (tMs: number) => Disc[];

export class ScanSimulator {
  private readonly segs: [Point, Point][] = [];
  private readonly rng: Rng;
  readonly opts: ScanSimOptions;

  constructor(world: World, opts: Partial<ScanSimOptions> = {}) {
    this.opts = { ...DEFAULT_SIM, ...opts, mount: { ...DEFAULT_SIM.mount, ...opts.mount } };
    this.rng = makeRng(this.opts.seed);
    for (const poly of [world.walls, ...world.furniture]) {
      for (let i = 0; i < poly.length; i++) this.segs.push([poly[i]!, poly[(i + 1) % poly.length]!]);
    }
  }

  /** Range of the first surface along a bearing at time t, or Infinity. */
  castRay(bearingDeg: number, people: readonly Disc[]): number {
    const b = (bearingDeg * Math.PI) / 180;
    const dx = Math.sin(b);
    const dy = Math.cos(b);
    let best = Infinity;
    for (const [a, c] of this.segs) {
      const t = raySegment(0, 0, dx, dy, a, c);
      if (t < best) best = t;
    }
    for (const p of people) {
      const t = rayCircle(0, 0, dx, dy, p.x, p.y, p.r);
      if (t < best) best = t;
    }
    return best;
  }

  /** One revolution that ENDS at `endMs`. */
  scan(endMs: number, peopleAt: PeopleAt = () => []): ScanLine {
    const o = this.opts;
    const mm = new Array<number>(SCAN_BINS).fill(0);
    const startMs = endMs - o.periodMs;
    const phase = this.rng.uniform(0, o.sampleStepDeg);
    const n = Math.floor((360 - phase) / o.sampleStepDeg) + 1;
    // People move during a revolution: sample their positions at a few instants and use the nearest.
    const slices = 8;
    const peopleSlices: Disc[][] = [];
    for (let k = 0; k < slices; k++) peopleSlices.push(peopleAt(startMs + ((k + 0.5) / slices) * o.periodMs));
    for (let s = 0; s < n; s++) {
      const lidarDeg = phase + s * o.sampleStepDeg;
      if (lidarDeg >= 360) break;
      if (this.rng.next() < o.dropout) continue;
      const frac = lidarDeg / 360;
      const people = peopleSlices[Math.min(slices - 1, Math.floor(frac * slices))]!;
      const bearing = o.mount.lidar_clockwise
        ? lidarDeg + o.mount.lidar_zero_offset_deg
        : -lidarDeg + o.mount.lidar_zero_offset_deg;
      const r = this.castRay(bearing, people);
      if (!Number.isFinite(r)) continue;
      const sigma = r < o.sigmaNearLimitMm ? o.sigmaNearMm : o.sigmaFarFrac * r;
      const meas = Math.round(r + sigma * this.rng.gauss());
      if (meas < o.minRangeMm || meas > o.maxRangeMm) continue;
      const bin = lidarDegToBin(lidarDeg);
      if (mm[bin] === 0 || meas < mm[bin]!) mm[bin] = meas;
    }
    return { t: 'scan', ms: Math.round(endMs), mm };
  }

  /** Bin index that looks along a bearing (for hand-made tests). */
  binFor(bearingDeg: number): number {
    return lidarDegToBin(bearingToLidarDeg(bearingDeg, this.opts.mount));
  }
}

/** A sequence of scans at the simulator rate from `startMs` for `durationMs`. */
export function* scanSequence(sim: ScanSimulator, startMs: number, durationMs: number, peopleAt: PeopleAt = () => []): Generator<ScanLine> {
  const p = sim.opts.periodMs;
  for (let k = 1; k * p <= durationMs; k++) yield sim.scan(startMs + k * p, peopleAt);
}
