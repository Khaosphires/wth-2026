/**
 * Synthetic rooms and people. Everything here is invented for training and tests; nothing is measured.
 *
 * Walker model (all numbers are assumptions, drawn per person from the ranges below):
 * - walks between waypoints at a cruise speed of 0.5-1.3 m/s, acceleration 0.6-1.4 m/s^2;
 * - turns at most 90-220 deg/s, slows down for sharp turns and for the final approach;
 * - stops at each waypoint for a mixture of short pauses (0.5-3 s), stops (3-15 s) and sits (20-90 s);
 * - 20 mm lateral body sway at about 1 Hz while walking, a few mm of jitter while still;
 * - the torso at table height is a disc of radius 140-200 mm.
 */
import { pointInPolygon } from '../geometry.js';
import { makeRng, type Rng } from '../rng.js';
import type { Point } from '../types.js';
import type { Disc, World } from './scan-sim.js';

export interface TruthSample {
  t: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  moving: boolean;
}

export interface Trajectory {
  dtMs: number;
  radius: number;
  samples: TruthSample[];
  /** Stops (start ms, end ms, x, y) with their waypoint label when the walker had one. */
  stops: { startMs: number; endMs: number; x: number; y: number; label: string | null }[];
}

export function rect(x0: number, y0: number, x1: number, y1: number): Point[] {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

export interface RoomSpec extends World {
  /** Free floor box for waypoints. */
  bounds: { x0: number; y0: number; x1: number; y1: number };
}

/** A random rectangular room with the device near the back wall and 2-4 pieces of furniture. */
export function randomRoom(rng: Rng): RoomSpec {
  const w = rng.uniform(4500, 7000);
  const d = rng.uniform(4000, 6500);
  const back = rng.uniform(500, 1100);
  const shift = rng.uniform(-800, 800);
  const x0 = -w / 2 + shift;
  const x1 = w / 2 + shift;
  const y0 = -back;
  const y1 = d - back;
  const furniture: Point[][] = [];
  const n = rng.int(2, 5);
  for (let k = 0; k < n * 10 && furniture.length < n; k++) {
    const fw = rng.uniform(500, 2000);
    const fd = rng.uniform(400, 900);
    const side = rng.int(0, 3); // 0 left wall, 1 right wall, 2 far wall
    let fx = 0;
    let fy = 0;
    let rx = fw;
    let ry = fd;
    if (side === 0) { rx = fd; ry = fw; fx = x0 + 50; fy = rng.uniform(y0 + 200, y1 - fw - 200); }
    else if (side === 1) { rx = fd; ry = fw; fx = x1 - fd - 50; fy = rng.uniform(y0 + 200, y1 - fw - 200); }
    else { fx = rng.uniform(x0 + 200, x1 - fw - 200); fy = y1 - fd - 50; }
    const poly = rect(fx, fy, fx + rx, fy + ry);
    const clearOfDevice = Math.hypot(fx + rx / 2, fy + ry / 2) > 1500;
    const overlaps = furniture.some((f) => boxesOverlap(f, poly, 300));
    if (clearOfDevice && !overlaps) furniture.push(poly);
  }
  return { walls: rect(x0, y0, x1, y1), furniture, bounds: { x0: x0 + 400, y0: Math.max(y0 + 400, 600), x1: x1 - 400, y1: y1 - 400 } };
}

function boxesOverlap(a: Point[], b: Point[], pad: number): boolean {
  const ax0 = Math.min(...a.map((p) => p[0])) - pad;
  const ax1 = Math.max(...a.map((p) => p[0])) + pad;
  const ay0 = Math.min(...a.map((p) => p[1])) - pad;
  const ay1 = Math.max(...a.map((p) => p[1])) + pad;
  const bx0 = Math.min(...b.map((p) => p[0]));
  const bx1 = Math.max(...b.map((p) => p[0]));
  const by0 = Math.min(...b.map((p) => p[1]));
  const by1 = Math.max(...b.map((p) => p[1]));
  return ax0 < bx1 && bx0 < ax1 && ay0 < by1 && by0 < ay1;
}

function inflatedHit(room: World, x: number, y: number, pad: number): boolean {
  return room.furniture.some((f) => {
    const xs = f.map((p) => p[0]);
    const ys = f.map((p) => p[1]);
    return x > Math.min(...xs) - pad && x < Math.max(...xs) + pad && y > Math.min(...ys) - pad && y < Math.max(...ys) + pad;
  });
}

function segmentClear(room: World, a: Point, b: Point, pad: number): boolean {
  const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 100);
  for (let i = 0; i <= n; i++) {
    const x = a[0] + ((b[0] - a[0]) * i) / n;
    const y = a[1] + ((b[1] - a[1]) * i) / n;
    if (inflatedHit(room, x, y, pad) || Math.hypot(x, y) < 500) return false;
  }
  return true;
}

export function randomFreePoint(room: RoomSpec, rng: Rng, from: Point | null): Point {
  const { x0, y0, x1, y1 } = room.bounds;
  for (let k = 0; k < 200; k++) {
    const p: Point = [rng.uniform(x0, x1), rng.uniform(y0, y1)];
    if (inflatedHit(room, p[0], p[1], 350) || Math.hypot(p[0], p[1]) < 700) continue;
    if (!pointInPolygon(p[0], p[1], room.walls)) continue;
    if (from && (Math.hypot(p[0] - from[0], p[1] - from[1]) < 800 || !segmentClear(room, from, p, 250))) continue;
    return p;
  }
  return from ?? [(x0 + x1) / 2, (y0 + y1) / 2];
}

export interface WalkerParams {
  cruise: number;
  accel: number;
  turnRateDeg: number;
  radius: number;
}

export function randomWalker(rng: Rng): WalkerParams {
  return { cruise: rng.uniform(500, 1300), accel: rng.uniform(600, 1400), turnRateDeg: rng.uniform(90, 220), radius: rng.uniform(140, 200) };
}

/** A dwell time drawn from the stop mixture. */
export function randomDwellS(rng: Rng): number {
  const u = rng.next();
  if (u < 0.4) return rng.uniform(0.5, 3);
  if (u < 0.8) return rng.uniform(3, 15);
  return rng.uniform(20, 90);
}

export interface Leg {
  target: Point;
  dwellS: number;
  label: string | null;
  /** Optional detour point passed through without stopping. */
  via?: Point;
}

const DT_MS = 20;

/** Integrate the walker along a list of legs, starting still at `start`. */
export function walk(start: Point, legs: readonly Leg[], wp: WalkerParams, rng: Rng, startMs = 0, startDwellS = 0): Trajectory {
  const samples: TruthSample[] = [];
  const stops: Trajectory['stops'] = [];
  let x = start[0];
  let y = start[1];
  let heading = rng.uniform(-Math.PI, Math.PI);
  let v = 0;
  let t = startMs;
  const dt = DT_MS / 1000;
  const swayF = rng.uniform(0.8, 1.1);
  const push = (vx: number, vy: number, moving: boolean, sway: number): void => {
    const nx = -Math.sin(heading);
    const ny = Math.cos(heading);
    samples.push({ t, x: x + nx * sway, y: y + ny * sway, vx, vy, moving });
  };
  const dwell = (seconds: number, label: string | null): void => {
    const s0 = t;
    const end = t + seconds * 1000;
    let jx = 0;
    let jy = 0;
    while (t < end) {
      jx = 0.9 * jx + rng.gauss() * 1.5;
      jy = 0.9 * jy + rng.gauss() * 1.5;
      samples.push({ t, x: x + jx, y: y + jy, vx: 0, vy: 0, moving: false });
      t += DT_MS;
    }
    stops.push({ startMs: s0, endMs: t, x, y, label });
  };
  if (startDwellS > 0) dwell(startDwellS, null);
  for (const leg of legs) {
    const points = leg.via ? [leg.via, leg.target] : [leg.target];
    for (let pi = 0; pi < points.length; pi++) {
      const target = points[pi]!;
      const final = pi === points.length - 1;
      let guard = 0;
      for (;;) {
        const dx = target[0] - x;
        const dy = target[1] - y;
        const d = Math.hypot(dx, dy);
        if ((final && d < 60 && v < 80) || (!final && d < 250) || guard++ > 60_000 / DT_MS) break;
        // heading here is the math angle of travel in the x-y plane (atan2(dy, dx)).
        const want = Math.atan2(dy, dx);
        let err = want - heading;
        while (err > Math.PI) err -= 2 * Math.PI;
        while (err < -Math.PI) err += 2 * Math.PI;
        const maxTurn = ((wp.turnRateDeg * Math.PI) / 180) * dt * (v < 200 ? 3 : 1);
        heading += Math.max(-maxTurn, Math.min(maxTurn, err));
        const turnFactor = Math.max(0.25, Math.cos(Math.min(Math.abs(err), Math.PI / 2)));
        const stopping = final ? Math.sqrt(2 * wp.accel * 0.8 * Math.max(0, d - 40)) : wp.cruise;
        const vDes = Math.min(wp.cruise * turnFactor, stopping);
        const dv = Math.max(-wp.accel * dt * 1.5, Math.min(wp.accel * dt, vDes - v));
        v = Math.max(0, v + dv);
        const vx = v * Math.cos(heading);
        const vy = v * Math.sin(heading);
        x += vx * dt;
        y += vy * dt;
        const sway = 20 * Math.sin((2 * Math.PI * swayF * t) / 1000) * Math.min(1, v / 400);
        push(vx, vy, v > 50, sway);
        t += DT_MS;
      }
    }
    v = 0;
    dwell(leg.dwellS, leg.label);
  }
  return { dtMs: DT_MS, radius: wp.radius, samples, stops };
}

/** Random wandering in a room for about `durationS` seconds. */
export function randomTrajectory(room: RoomSpec, seed: number, durationS: number): Trajectory {
  const rng = makeRng(seed);
  const wp = randomWalker(rng);
  let cur = randomFreePoint(room, rng, null);
  const start = cur;
  const legs: Leg[] = [];
  let total = 0;
  while (total < durationS) {
    const next = randomFreePoint(room, rng, cur);
    const dwellS = randomDwellS(rng);
    let via: Point | undefined;
    if (rng.next() < 0.35) {
      const mid: Point = [(cur[0] + next[0]) / 2, (cur[1] + next[1]) / 2];
      const off = rng.uniform(-900, 900);
      const len = Math.hypot(next[0] - cur[0], next[1] - cur[1]) || 1;
      const cand: Point = [mid[0] + (-(next[1] - cur[1]) / len) * off, mid[1] + ((next[0] - cur[0]) / len) * off];
      if (segmentClear(room, cur, cand, 250) && segmentClear(room, cand, next, 250) && pointInPolygon(cand[0], cand[1], room.walls)) via = cand;
    }
    legs.push({ target: next, dwellS, label: null, ...(via ? { via } : {}) });
    total += dwellS + Math.hypot(next[0] - cur[0], next[1] - cur[1]) / wp.cruise + 1.5;
    cur = next;
  }
  return walk(start, legs, wp, rng, 0, rng.uniform(0, 2));
}

/** Truth position at time t (linear interpolation; clamps at the ends). */
export function truthAt(tr: Trajectory, tMs: number): TruthSample {
  const s = tr.samples;
  const t0 = s[0]!.t;
  const f = (tMs - t0) / tr.dtMs;
  if (f <= 0) return s[0]!;
  if (f >= s.length - 1) return s[s.length - 1]!;
  const i = Math.floor(f);
  const a = s[i]!;
  const b = s[i + 1]!;
  const u = f - i;
  return { t: tMs, x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, vx: a.vx + (b.vx - a.vx) * u, vy: a.vy + (b.vy - a.vy) * u, moving: a.moving };
}

export function trajectoryEndMs(tr: Trajectory): number {
  return tr.samples[tr.samples.length - 1]!.t;
}

/** People-at-time function for the scan simulator; nobody before `enterMs` or after the end. */
export function peopleFromTrajectory(tr: Trajectory, offsetMs = 0): (tMs: number) => Disc[] {
  const end = trajectoryEndMs(tr);
  return (tMs) => {
    const t = tMs - offsetMs;
    if (t < tr.samples[0]!.t || t > end) return [];
    const p = truthAt(tr, t);
    return [{ x: p.x, y: p.y, r: tr.radius }];
  };
}
