import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, PersonTracker, predictPath, resolveConfig, validateWeights } from '../src/index.js';
import { DEFAULT_WEIGHTS_PATH, loadWeightsFile, PACKAGE_DIR } from '../src/node.js';
import { BASE_FEATURES } from '../src/predict/features.js';
import type { TrackState } from '../src/track.js';
import { syntheticRun } from '../src/train/synthetic.js';
import { DEFAULT_FIT, fitMlp } from '../src/train/fit.js';
import { feed, learnedRun } from './helpers.js';

const cfg = resolveConfig();
const weights = loadWeightsFile().weights!;

/** A straight walk at `speed` mm/s along +x for `seconds`, sampled at 6 Hz. */
function straightHistory(speed: number, seconds = 3): TrackState[] {
  const h: TrackState[] = [];
  for (let t = 0; t <= seconds * 1000; t += 1000 / 6) h.push({ t, x: -1500 + (speed * t) / 1000, y: 2000, vx: speed, vy: 0 });
  return h;
}

describe('default weights file', () => {
  it('loads, and its metadata says it was trained on synthetic data', () => {
    expect(weights).not.toBeNull();
    expect(weights.meta.data_source).toBe('synthetic');
    expect(weights.meta.notes).toMatch(/SYNTHETIC/);
    expect(weights.meta.training_windows).toBeGreaterThan(1000);
    expect(weights.meta.held_out.against).toBe('simulator ground truth');
    expect(weights.features).toEqual(BASE_FEATURES);
  });
  it('a missing or malformed file falls back to "no weights" with a reason', () => {
    expect(loadWeightsFile(`${PACKAGE_DIR}/weights/does-not-exist.json`).weights).toBeNull();
    expect(() => validateWeights({ format: 'wth-tracker-mlp-v1', features: ['a'] })).toThrow();
    expect(DEFAULT_WEIGHTS_PATH.endsWith('weights/default.json')).toBe(true);
  });
});

describe('layer selection', () => {
  const outline: [number, number][] = [];
  it('uses the filter (layer 1) when no weights are loaded', () => {
    const p = predictPath({ history: straightHistory(1000), outline }, cfg, null);
    expect(p.source).toBe('filter');
    expect(p.fallback).toBe('no_weights');
    const now = straightHistory(1000).at(-1)!;
    expect(p.path).toEqual([0.5, 1, 1.5, 2].map((h) => [Math.round(now.x + 1000 * h), 2000]));
  });
  it('uses the learned layer for an ordinary walk inside the training range', () => {
    const p = predictPath({ history: straightHistory(1000), outline }, cfg, weights);
    expect(p.source).toBe('learned');
    expect(p.path).toHaveLength(4);
  });
  it('falls back to the filter on out-of-range input (a 5 m/s sprint)', () => {
    const p = predictPath({ history: straightHistory(5000), outline }, cfg, weights);
    expect(p.source).toBe('filter');
    expect(p.fallback).toBe('out_of_range');
  });
  it('falls back to the filter with too little history', () => {
    const p = predictPath({ history: straightHistory(1000, 1), outline }, cfg, weights);
    expect(p.fallback).toBe('short_history');
  });
  it('a still person gets four copies of the current position, whatever layer is loaded', () => {
    const h = straightHistory(0);
    const p = predictPath({ history: h, outline }, cfg, weights);
    expect(p.path).toEqual([0, 1, 2, 3].map(() => [-1500, 2000]));
  });
  it('the tracker exposes which layer produced the prediction and the weights metadata', () => {
    const run = learnedRun();
    run.tracker.setWeights(weights);
    feed(run, 4000, (t) => [{ x: -2000 + ((t - 12_000) * 0.9), y: 2200, r: 160 }]);
    expect(run.tracker.predictionSource).toBe('learned');
    expect(run.tracker.weightsMeta?.data_source).toBe('synthetic');
    const plain = new PersonTracker();
    expect(plain.weightsMeta).toBeNull();
  });
});

describe('training', () => {
  it('is deterministic for a fixed seed and changes with the seed', () => {
    const a = syntheticRun(3, 60, DEFAULT_CONFIG).windows;
    const b = syntheticRun(4, 60, DEFAULT_CONFIG).windows;
    expect(a.length).toBeGreaterThan(50);
    const opts = { ...DEFAULT_FIT, maxEpochs: 5, seed: 7, useHabit: false, featureNames: BASE_FEATURES };
    const w1 = JSON.stringify(fitMlp(a, b, opts).weights);
    const w2 = JSON.stringify(fitMlp(a, b, opts).weights);
    const w3 = JSON.stringify(fitMlp(a, b, { ...opts, seed: 8 }).weights);
    expect(w1).toBe(w2);
    expect(w1).not.toBe(w3);
    // The synthetic data itself is reproducible too.
    expect(JSON.stringify(syntheticRun(3, 60, DEFAULT_CONFIG).windows)).toBe(JSON.stringify(a));
  });
});

describe('config.default.json', () => {
  it('holds exactly the defaults in src/config.ts', () => {
    expect(JSON.parse(readFileSync(`${PACKAGE_DIR}/config.default.json`, 'utf8'))).toEqual(DEFAULT_CONFIG);
  });
  it('rejects nonsense values', () => {
    expect(() => resolveConfig({ gate_mm: 0 })).toThrow(/gate_mm/);
  });
});
