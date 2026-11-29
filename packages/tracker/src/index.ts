export { DEFAULT_CONFIG, resolveConfig, type TrackerConfig } from './config.js';
export { PersonTracker, NOT_PRESENT, HABITS_MIN_INTERVAL_MS, type TrackerUpdate, type TrackerFrame, type TrackerOptions } from './tracker.js';
export { HabitModel, emptyHabitState, percentile, type HabitState, type UnusualStay } from './habits/model.js';
export { validateWeights, mlpForward, inTrainingRange, type MlpWeights, type WeightsMeta } from './predict/mlp.js';
export { predictPath, filterPath, type Prediction, type PredictionSource } from './predict/predictor.js';
export { binToBearingDeg, bearingOf, polarToXY, pointInPolygon, wrapDeg } from './geometry.js';
export type { RoomQuality } from './room.js';
export * from './types.js';
