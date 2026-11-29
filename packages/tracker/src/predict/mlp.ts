/**
 * The learned path model: a one-hidden-layer perceptron (tanh) that predicts the RESIDUAL of the
 * four future positions over the constant-velocity projection, in the travel-aligned frame.
 * Weights and their metadata live in one JSON file (format below). Inference is plain arithmetic.
 */
export interface WeightsMeta {
  /** "synthetic" for the shipped default, otherwise the recording file names. */
  data_source: string;
  minutes_of_track: number;
  training_windows: number;
  validation_windows: number;
  trained_at: string;
  seed: number;
  /** Mean displacement error over the 4 horizons and at 2 s, mm, on the held-out split named below. */
  held_out: {
    split: string;
    windows: number;
    filter_ade_mm: number;
    filter_fde_mm: number;
    learned_ade_mm: number;
    learned_fde_mm: number;
    /** What the error is measured against: "simulator ground truth" or "tracker's own later positions". */
    against: string;
  };
  notes: string;
}

export interface MlpWeights {
  format: 'wth-tracker-mlp-v1';
  meta: WeightsMeta;
  features: string[];
  x_mean: number[];
  x_std: number[];
  /** Training min / max per feature: the range check. */
  x_min: number[];
  x_max: number[];
  /** Outputs are residuals / y_scale (mm). */
  y_scale: number;
  hidden: number;
  W1: number[][];
  b1: number[];
  W2: number[][];
  b2: number[];
}

/** Residual (mm) for each of 8 outputs: [along_0.5, lat_0.5, along_1.0, lat_1.0, ...]. */
export function mlpForward(w: MlpWeights, x: readonly number[]): number[] {
  const h = new Array<number>(w.hidden);
  for (let j = 0; j < w.hidden; j++) {
    const row = w.W1[j]!;
    let s = w.b1[j]!;
    for (let i = 0; i < x.length; i++) s += row[i]! * ((x[i]! - w.x_mean[i]!) / w.x_std[i]!);
    h[j] = Math.tanh(s);
  }
  return w.W2.map((row, k) => {
    let s = w.b2[k]!;
    for (let j = 0; j < w.hidden; j++) s += row[j]! * h[j]!;
    return s * w.y_scale;
  });
}

/** True when every feature lies inside the training range widened by `slack` of its span. */
export function inTrainingRange(w: MlpWeights, x: readonly number[], slack: number): boolean {
  if (x.length !== w.features.length) return false;
  for (let i = 0; i < x.length; i++) {
    const v = x[i]!;
    if (!Number.isFinite(v)) return false;
    const span = w.x_max[i]! - w.x_min[i]!;
    if (v < w.x_min[i]! - slack * span || v > w.x_max[i]! + slack * span) return false;
  }
  return true;
}

/** Check a parsed JSON value has the shape of a weights file. Throws with a plain message if not. */
export function validateWeights(raw: unknown): MlpWeights {
  const w = raw as Partial<MlpWeights> | null;
  if (!w || w.format !== 'wth-tracker-mlp-v1') throw new Error('weights: not a wth-tracker-mlp-v1 file');
  const n = w.features?.length ?? 0;
  const ok =
    n > 0 &&
    w.x_mean?.length === n && w.x_std?.length === n && w.x_min?.length === n && w.x_max?.length === n &&
    typeof w.hidden === 'number' && w.W1?.length === w.hidden && w.W1.every((r) => r.length === n) &&
    w.b1?.length === w.hidden && w.W2?.length === 8 && w.W2.every((r) => r.length === w.hidden) && w.b2?.length === 8 &&
    typeof w.y_scale === 'number' && !!w.meta;
  if (!ok) throw new Error('weights: array sizes do not match');
  return w as MlpWeights;
}
