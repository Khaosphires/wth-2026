/**
 * The synthetic data sets: one random room and one random walker per trajectory seed.
 * Seeds are fixed per split so training never sees a held-out room or walker:
 *   train 1-60, validation 101-112 (early stopping only), held-out test 9001-9024.
 * Each run: 12 s of empty room (the tracker learns it), then the person walks for `durationS`.
 */
import type { TrackerConfig } from '../config.js';
import { makeRng } from '../rng.js';
import { ScanSimulator, scanSequence } from '../sim/scan-sim.js';
import { peopleFromTrajectory, randomRoom, randomTrajectory, trajectoryEndMs, truthAt, type RoomSpec, type Trajectory } from '../sim/trajectories.js';
import type { HabitModel } from '../habits/model.js';
import { runAndCut, type RunResult, type Window } from './dataset.js';
import type { MlpWeights } from '../predict/mlp.js';

export const SPLITS = {
  train: { first: 1, count: 60 },
  validation: { first: 101, count: 12 },
  test: { first: 9001, count: 24 },
} as const;

export const SYNTH_DURATION_S = 240;
export const EMPTY_LEAD_MS = 12_000;

export function syntheticRun(seed: number, durationS: number, cfg: Partial<TrackerConfig>, weights: MlpWeights | null = null): RunResult {
  const room = randomRoom(makeRng(seed * 7919 + 1));
  const tr = randomTrajectory(room, seed, durationS);
  const sim = new ScanSimulator(room, { seed: seed * 31 + 7, mount: { lidar_zero_offset_deg: cfg.lidar_zero_offset_deg ?? 0, lidar_clockwise: cfg.lidar_clockwise ?? true } });
  const people = peopleFromTrajectory(tr, EMPTY_LEAD_MS);
  const end = EMPTY_LEAD_MS + trajectoryEndMs(tr);
  const t0 = tr.samples[0]!.t + EMPTY_LEAD_MS;
  // Window times are effective times (ms - lag); the truth function takes the same clock.
  const truth = (t: number) => (t < t0 || t > end ? null : truthAt(tr, t - EMPTY_LEAD_MS));
  return runAndCut(scanSequence(sim, 0, end, people), cfg, { truth, weights, group: `synthetic-${seed}` });
}

export function syntheticSplit(split: keyof typeof SPLITS, cfg: Partial<TrackerConfig>, durationS = SYNTH_DURATION_S): { windows: Window[]; minutes: number } {
  const { first, count } = SPLITS[split];
  const windows: Window[] = [];
  let minutes = 0;
  for (let s = first; s < first + count; s++) {
    const r = syntheticRun(s, durationS, cfg);
    windows.push(...r.windows);
    minutes += r.trackMinutes;
  }
  return { windows, minutes };
}

/**
 * Run one simulated routine day (src/sim/routine.ts) through the tracker, feeding `habits` online.
 * The caller decides the habit model's source label; seeding code sets it to "synthetic".
 */
export function routineDayRun(day: Trajectory, room: RoomSpec, simSeed: number, cfg: Partial<TrackerConfig>, habits: HabitModel | null, weights: MlpWeights | null = null): RunResult {
  const sim = new ScanSimulator(room, { seed: simSeed, mount: { lidar_zero_offset_deg: cfg.lidar_zero_offset_deg ?? 0, lidar_clockwise: cfg.lidar_clockwise ?? true } });
  const people = peopleFromTrajectory(day, EMPTY_LEAD_MS);
  const end = EMPTY_LEAD_MS + trajectoryEndMs(day);
  const t0 = day.samples[0]!.t + EMPTY_LEAD_MS;
  const truth = (t: number) => (t < t0 || t > end ? null : truthAt(day, t - EMPTY_LEAD_MS));
  return runAndCut(scanSequence(sim, 0, end, people), cfg, { truth, habits, weights, group: `routine-${simSeed}` });
}
