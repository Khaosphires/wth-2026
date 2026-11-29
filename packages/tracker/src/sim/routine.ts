/**
 * A synthetic daily routine for the habit model: chair -> table -> door -> chair ..., with the stop
 * spots jittered by up to 150 mm, stay lengths drawn per place, and now and then a short pause
 * somewhere random (below the habit stop threshold). Invented data; used for tests and for seeding a
 * habit model whose `learned_from.source` is "synthetic".
 */
import { makeRng } from '../rng.js';
import type { Point } from '../types.js';
import { randomFreePoint, randomWalker, rect, walk, type Leg, type RoomSpec, type Trajectory } from './trajectories.js';

export const ROUTINE_ROOM: RoomSpec = {
  walls: rect(-3000, -800, 3000, 4700),
  furniture: [rect(-2950, 1800, -2400, 3400), rect(1200, 3600, 2400, 4300), rect(-1000, 4200, 0, 4650)],
  bounds: { x0: -2600, y0: 600, x1: 2600, y1: 4300 },
};

export const ROUTINE_PLACES: Record<'chair' | 'table' | 'door', { at: Point; stayS: [number, number] }> = {
  chair: { at: [-1800, 2500], stayS: [60, 180] },
  table: { at: [1500, 3100], stayS: [20, 60] },
  door: { at: [2300, 700], stayS: [12, 30] },
};

export interface Routine {
  room: RoomSpec;
  days: Trajectory[];
}

/** `days` simulated days of `cyclesPerDay` chair -> table -> door loops each. */
export function routineDays(days: number, cyclesPerDay: number, seed: number): Routine {
  const rng = makeRng(seed);
  const order = ['chair', 'table', 'door'] as const;
  const out: Trajectory[] = [];
  for (let d = 0; d < days; d++) {
    const wp = randomWalker(rng);
    const legs: Leg[] = [];
    for (let c = 0; c < cyclesPerDay; c++) {
      for (const name of order) {
        if (c === 0 && name === 'chair') continue;
        const pl = ROUTINE_PLACES[name];
        if (rng.next() < 0.1) legs.push({ target: randomFreePoint(ROUTINE_ROOM, rng, null), dwellS: rng.uniform(2, 6), label: null });
        const target: Point = [pl.at[0] + rng.uniform(-150, 150), pl.at[1] + rng.uniform(-150, 150)];
        legs.push({ target, dwellS: rng.uniform(pl.stayS[0], pl.stayS[1]), label: name });
      }
    }
    const chair = ROUTINE_PLACES.chair;
    out.push(walk(chair.at, legs, wp, rng, 0, rng.uniform(chair.stayS[0], chair.stayS[1])));
  }
  return { room: ROUTINE_ROOM, days: out };
}
