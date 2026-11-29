/**
 * Inputs of the learned path model, all in a frame aligned to the current direction of travel
 * ("along" = forward, "lateral" = to the person's right), so the model does not care where in the
 * room the person is or which way they face.
 *
 * Base features (20):
 *   speed now; velocity (along, lateral) 0.25, 0.5, 1.0, 1.5, 2.0 s ago (10);
 *   displacement (along, lateral) from 0.5, 1.0, 2.0 s ago to now (6);
 *   free distance from the learned room outline straight ahead and 35 deg left and right (3), capped at 4 m.
 * Habit features (4, optional): whether a likely next place exists, the vector to it (along, lateral),
 *   and its probability.
 */
import type { TrackState } from '../track.js';
import type { Point } from '../types.js';

export const VEL_LAGS_S = [0.25, 0.5, 1.0, 1.5, 2.0] as const;
export const DISP_LAGS_S = [0.5, 1.0, 2.0] as const;
export const FREE_ANGLES_DEG = [0, -35, 35] as const;
export const FREE_CAP_MM = 4000;
const FREE_HALF_WIDTH_MM = 300;
const HABIT_CAP_MM = 6000;

export const BASE_FEATURES: string[] = [
  'speed',
  ...VEL_LAGS_S.flatMap((l) => [`v_along_${l}s`, `v_lat_${l}s`]),
  ...DISP_LAGS_S.flatMap((l) => [`d_along_${l}s`, `d_lat_${l}s`]),
  ...FREE_ANGLES_DEG.map((a) => `free_${a}deg`),
];
export const HABIT_FEATURES: string[] = ['next_has', 'next_along', 'next_lat', 'next_prob'];

export interface HabitTarget {
  x: number;
  y: number;
  probability: number;
}

export interface Frame {
  /** Unit vector of travel and its right-hand normal, contract frame. */
  ux: number;
  uy: number;
  nx: number;
  ny: number;
}

export function frameOf(s: TrackState): Frame | null {
  const v = Math.hypot(s.vx, s.vy);
  if (v < 1e-6) return null;
  const ux = s.vx / v;
  const uy = s.vy / v;
  // Clockwise 90 deg seen from above (x right, y forward): (ux, uy) -> (uy, -ux).
  return { ux, uy, nx: uy, ny: -ux };
}

/** Linear interpolation of the track history at time t; null if t is before the history. */
export function stateAt(history: readonly TrackState[], t: number): TrackState | null {
  if (history.length === 0 || t < history[0]!.t - 1) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const a = history[i]!;
    if (a.t <= t) {
      const b = history[i + 1];
      if (!b) return a;
      const u = (t - a.t) / (b.t - a.t);
      return { t, x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, vx: a.vx + (b.vx - a.vx) * u, vy: a.vy + (b.vy - a.vy) * u };
    }
  }
  return history[0]!;
}

/** Free distance from (x, y) along a unit direction before the room outline, capped. */
export function freeDistance(outline: readonly Point[], x: number, y: number, dx: number, dy: number): number {
  let best = FREE_CAP_MM;
  for (const [px, py] of outline) {
    const rx = px - x;
    const ry = py - y;
    const along = rx * dx + ry * dy;
    if (along <= 0 || along >= best) continue;
    const lat = Math.abs(rx * dy - ry * dx);
    if (lat <= FREE_HALF_WIDTH_MM) best = along;
  }
  return best;
}

export interface FeatureContext {
  history: readonly TrackState[];
  outline: readonly Point[];
  historyS: number;
  habit?: HabitTarget | null;
}

/** Feature vector for the current (last) state, or null when there is not enough history. */
export function computeFeatures(ctx: FeatureContext, withHabit: boolean): number[] | null {
  const h = ctx.history;
  const now = h[h.length - 1];
  if (!now || now.t - h[0]!.t < ctx.historyS * 1000 - 1) return null;
  const f = frameOf(now);
  if (!f) return null;
  const out: number[] = [Math.hypot(now.vx, now.vy)];
  for (const l of VEL_LAGS_S) {
    const s = stateAt(h, now.t - l * 1000);
    if (!s) return null;
    out.push(s.vx * f.ux + s.vy * f.uy, s.vx * f.nx + s.vy * f.ny);
  }
  for (const l of DISP_LAGS_S) {
    const s = stateAt(h, now.t - l * 1000);
    if (!s) return null;
    const dx = now.x - s.x;
    const dy = now.y - s.y;
    out.push(dx * f.ux + dy * f.uy, dx * f.nx + dy * f.ny);
  }
  for (const a of FREE_ANGLES_DEG) {
    const r = (a * Math.PI) / 180;
    // Rotate the travel direction by a (positive = clockwise = to the right).
    const dx = f.ux * Math.cos(r) + f.nx * Math.sin(r);
    const dy = f.uy * Math.cos(r) + f.ny * Math.sin(r);
    out.push(ctx.outline.length ? freeDistance(ctx.outline, now.x, now.y, dx, dy) : FREE_CAP_MM);
  }
  if (withHabit) {
    const t = ctx.habit;
    if (!t) out.push(0, 0, 0, 0);
    else {
      const dx = t.x - now.x;
      const dy = t.y - now.y;
      const clamp = (v: number): number => Math.max(-HABIT_CAP_MM, Math.min(HABIT_CAP_MM, v));
      out.push(1, clamp(dx * f.ux + dy * f.uy), clamp(dx * f.nx + dy * f.ny), t.probability);
    }
  }
  return out;
}
