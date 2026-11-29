/**
 * Deterministic MLP training (plain TypeScript, Adam, early stopping on a validation split).
 * Same seed + same windows => byte-identical weights (no Math.random, fixed summation order).
 *
 * Target: residual of the tracker's later positions over the constant-velocity projection, in the
 * travel-aligned frame, divided by one scalar y_scale, so the squared loss is plain squared mm.
 */
import { frameOf } from '../predict/features.js';
import { filterPath } from '../predict/predictor.js';
import type { MlpWeights, WeightsMeta } from '../predict/mlp.js';
import { makeRng } from '../rng.js';
import type { Window } from './dataset.js';

export interface FitOptions {
  seed: number;
  hidden: number;
  maxEpochs: number;
  lr: number;
  batch: number;
  l2: number;
  patience: number;
  useHabit: boolean;
  featureNames: string[];
}

export const DEFAULT_FIT: Omit<FitOptions, 'seed' | 'useHabit' | 'featureNames'> = {
  hidden: 32,
  maxEpochs: 120,
  lr: 2e-3,
  batch: 128,
  l2: 1e-4,
  patience: 12,
};

export function residualTarget(w: Window): number[] {
  const f = frameOf(w.state)!;
  const base = filterPath(w.state);
  const out: number[] = [];
  for (let k = 0; k < 4; k++) {
    const dx = w.target[k]![0] - base[k]![0];
    const dy = w.target[k]![1] - base[k]![1];
    out.push(dx * f.ux + dy * f.uy, dx * f.nx + dy * f.ny);
  }
  return out;
}

const xOf = (w: Window, useHabit: boolean): number[] => (useHabit ? w.withHabit : w.base);

interface Net {
  W1: number[][];
  b1: number[];
  W2: number[][];
  b2: number[];
}

function forward(net: Net, xn: readonly number[], h: number[]): number[] {
  for (let j = 0; j < net.b1.length; j++) {
    let s = net.b1[j]!;
    const row = net.W1[j]!;
    for (let i = 0; i < xn.length; i++) s += row[i]! * xn[i]!;
    h[j] = Math.tanh(s);
  }
  return net.W2.map((row, k) => {
    let s = net.b2[k]!;
    for (let j = 0; j < h.length; j++) s += row[j]! * h[j]!;
    return s;
  });
}

export interface FitResult {
  weights: Omit<MlpWeights, 'meta'>;
  epochs: number;
  bestValMse: number;
}

export function fitMlp(train: readonly Window[], val: readonly Window[], o: FitOptions): FitResult {
  if (train.length === 0) throw new Error('fit: no training windows');
  const X = train.map((w) => xOf(w, o.useHabit));
  const Y = train.map(residualTarget);
  const nIn = X[0]!.length;
  const nOut = 8;
  const mean = new Array<number>(nIn).fill(0);
  const std = new Array<number>(nIn).fill(0);
  const xmin = new Array<number>(nIn).fill(Infinity);
  const xmax = new Array<number>(nIn).fill(-Infinity);
  for (const x of X) for (let i = 0; i < nIn; i++) { mean[i]! += x[i]!; xmin[i] = Math.min(xmin[i]!, x[i]!); xmax[i] = Math.max(xmax[i]!, x[i]!); }
  for (let i = 0; i < nIn; i++) mean[i]! /= X.length;
  for (const x of X) for (let i = 0; i < nIn; i++) std[i]! += (x[i]! - mean[i]!) ** 2;
  for (let i = 0; i < nIn; i++) std[i] = Math.sqrt(std[i]! / X.length) || 1;
  let ss = 0;
  for (const y of Y) for (const v of y) ss += v * v;
  const yScale = Math.sqrt(ss / (Y.length * nOut)) || 1;
  const norm = (x: readonly number[]): number[] => x.map((v, i) => (v - mean[i]!) / std[i]!);
  const Xn = X.map(norm);
  const Yn = Y.map((y) => y.map((v) => v / yScale));
  const Vx = val.map((w) => norm(xOf(w, o.useHabit)));
  const Vy = val.map((w) => residualTarget(w).map((v) => v / yScale));

  const rng = makeRng(o.seed);
  const H = o.hidden;
  const a1 = Math.sqrt(6 / (nIn + H));
  const a2 = Math.sqrt(6 / (H + nOut));
  const net: Net = {
    W1: Array.from({ length: H }, () => Array.from({ length: nIn }, () => rng.uniform(-a1, a1))),
    b1: new Array<number>(H).fill(0),
    W2: Array.from({ length: nOut }, () => Array.from({ length: H }, () => rng.uniform(-a2, a2) * 0.1)),
    b2: new Array<number>(nOut).fill(0),
  };
  const zerosLike = (n: Net): Net => ({ W1: n.W1.map((r) => r.map(() => 0)), b1: n.b1.map(() => 0), W2: n.W2.map((r) => r.map(() => 0)), b2: n.b2.map(() => 0) });
  const m = zerosLike(net);
  const v = zerosLike(net);
  const b1c = 0.9;
  const b2c = 0.999;
  let step = 0;

  const valMse = (): number => {
    if (Vx.length === 0) return 0;
    const h = new Array<number>(H);
    let s = 0;
    for (let n = 0; n < Vx.length; n++) {
      const out = forward(net, Vx[n]!, h);
      for (let k = 0; k < nOut; k++) s += (out[k]! - Vy[n]![k]!) ** 2;
    }
    return s / (Vx.length * nOut);
  };

  let best = { mse: valMse(), net: structuredClone(net), epoch: 0 };
  let sinceBest = 0;
  let epoch = 0;
  const idx = Array.from({ length: Xn.length }, (_, i) => i);
  const h = new Array<number>(H);
  for (epoch = 1; epoch <= o.maxEpochs; epoch++) {
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      [idx[i], idx[j]] = [idx[j]!, idx[i]!];
    }
    for (let start = 0; start < idx.length; start += o.batch) {
      const g = zerosLike(net);
      const end = Math.min(idx.length, start + o.batch);
      const bs = end - start;
      for (let p = start; p < end; p++) {
        const n = idx[p]!;
        const x = Xn[n]!;
        const out = forward(net, x, h);
        const dOut = out.map((val2, k) => (2 * (val2 - Yn[n]![k]!)) / (bs * nOut));
        const dh = new Array<number>(H).fill(0);
        for (let k = 0; k < nOut; k++) {
          g.b2[k]! += dOut[k]!;
          const gr = g.W2[k]!;
          const wr = net.W2[k]!;
          for (let j = 0; j < H; j++) {
            gr[j]! += dOut[k]! * h[j]!;
            dh[j]! += dOut[k]! * wr[j]!;
          }
        }
        for (let j = 0; j < H; j++) {
          const dz = dh[j]! * (1 - h[j]! * h[j]!);
          g.b1[j]! += dz;
          const gr = g.W1[j]!;
          for (let i = 0; i < nIn; i++) gr[i]! += dz * x[i]!;
        }
      }
      step++;
      const lrt = (o.lr * Math.sqrt(1 - b2c ** step)) / (1 - b1c ** step);
      const upd = (w: number[], gw: number[], mw: number[], vw: number[], decay: boolean): void => {
        for (let i = 0; i < w.length; i++) {
          const gi = gw[i]! + (decay ? o.l2 * w[i]! : 0);
          mw[i] = b1c * mw[i]! + (1 - b1c) * gi;
          vw[i] = b2c * vw[i]! + (1 - b2c) * gi * gi;
          w[i]! -= (lrt * mw[i]!) / (Math.sqrt(vw[i]!) + 1e-8);
        }
      };
      for (let j = 0; j < H; j++) upd(net.W1[j]!, g.W1[j]!, m.W1[j]!, v.W1[j]!, true);
      upd(net.b1, g.b1, m.b1, v.b1, false);
      for (let k = 0; k < nOut; k++) upd(net.W2[k]!, g.W2[k]!, m.W2[k]!, v.W2[k]!, true);
      upd(net.b2, g.b2, m.b2, v.b2, false);
    }
    const mse = valMse();
    if (mse < best.mse - 1e-6) {
      best = { mse, net: structuredClone(net), epoch };
      sinceBest = 0;
    } else if (++sinceBest >= o.patience) break;
  }
  return {
    weights: {
      format: 'wth-tracker-mlp-v1',
      features: o.featureNames,
      x_mean: mean, x_std: std, x_min: xmin, x_max: xmax,
      y_scale: yScale,
      hidden: H,
      W1: best.net.W1, b1: best.net.b1, W2: best.net.W2, b2: best.net.b2,
    },
    epochs: Math.min(epoch, o.maxEpochs),
    bestValMse: best.mse,
  };
}

export function withMeta(w: Omit<MlpWeights, 'meta'>, meta: WeightsMeta): MlpWeights {
  return { ...w, meta } as MlpWeights;
}
