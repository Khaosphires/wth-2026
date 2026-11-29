/**
 * Path prediction for `person.predicted_path`.
 * Layer 1 (always available): the Kalman filter's constant-velocity projection p + v h.
 * Layer 2 (learned): layer 1 plus the MLP's residual, used only when weights are loaded, there is
 *   enough history and every input lies inside the range seen in training. Otherwise layer 1.
 * A still person (speed below heading_min_speed_mms) gets four copies of the current position,
 *   as the contract asks, whichever layer is loaded.
 */
import type { TrackerConfig } from '../config.js';
import type { TrackState } from '../track.js';
import { HORIZONS_S, type Point } from '../types.js';
import { computeFeatures, frameOf, HABIT_FEATURES, type HabitTarget } from './features.js';
import { inTrainingRange, mlpForward, type MlpWeights } from './mlp.js';

export type PredictionSource = 'filter' | 'learned';

export interface Prediction {
  path: Point[];
  source: PredictionSource;
  /** Why layer 2 was not used, when it was not. */
  fallback: null | 'no_weights' | 'disabled' | 'still' | 'short_history' | 'out_of_range';
}

export function filterPath(s: TrackState): Point[] {
  return HORIZONS_S.map((h) => [s.x + s.vx * h, s.y + s.vy * h] as Point);
}

export function usesHabitFeatures(w: MlpWeights): boolean {
  return w.features.includes(HABIT_FEATURES[0]!);
}

/** Apply learned residuals (8 numbers, travel frame) on top of the filter path. */
export function learnedPath(s: TrackState, residual: readonly number[]): Point[] {
  const f = frameOf(s);
  const base = filterPath(s);
  if (!f) return base;
  return base.map(([x, y], k) => {
    const ra = residual[2 * k]!;
    const rl = residual[2 * k + 1]!;
    return [x + ra * f.ux + rl * f.nx, y + ra * f.uy + rl * f.ny] as Point;
  });
}

export interface PredictInput {
  history: readonly TrackState[];
  outline: readonly Point[];
  habit?: HabitTarget | null;
}

export function predictPath(input: PredictInput, cfg: TrackerConfig, weights: MlpWeights | null): Prediction {
  const now = input.history[input.history.length - 1]!;
  const round = (p: Point[]): Point[] => p.map(([x, y]) => [Math.round(x), Math.round(y)] as Point);
  if (Math.hypot(now.vx, now.vy) < cfg.heading_min_speed_mms) {
    const here: Point = [now.x, now.y];
    return { path: round([here, here, here, here]), source: 'filter', fallback: 'still' };
  }
  const layer1 = (fallback: Prediction['fallback']): Prediction => ({ path: round(filterPath(now)), source: 'filter', fallback });
  if (!weights) return layer1('no_weights');
  if (!cfg.learned_enabled) return layer1('disabled');
  const x = computeFeatures(
    { history: input.history, outline: input.outline, historyS: cfg.learned_history_s, habit: input.habit ?? null },
    usesHabitFeatures(weights),
  );
  if (!x) return layer1('short_history');
  if (!inTrainingRange(weights, x, cfg.learned_range_slack)) return layer1('out_of_range');
  return { path: round(learnedPath(now, mlpForward(weights, x))), source: 'learned', fallback: null };
}
