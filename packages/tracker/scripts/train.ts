/**
 * Train the learned path model.
 *
 *   npm run train                                   # synthetic data (the shipped default weights)
 *   npm run train -- rec1.jsonl rec2.jsonl          # real hub recordings (contract A lines)
 *   options: --seed 42  --out weights/default.json  --habit-features
 *
 * Recordings: each file must START with the room empty for at least learn_seconds (the tracker
 * learns the room from it, exactly as live). Each file is split by time: first 70 % train, next 10 %
 * validation (early stopping), last 20 % held out; windows within 2.5 s of a split boundary are dropped.
 * Real recordings have no ground truth, so the held-out error is measured against the tracker's own
 * later positions, and the metadata says so.
 */
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { loadConfigFile, DEFAULT_WEIGHTS_PATH, writeJsonAtomic } from '../src/node.js';
import { BASE_FEATURES, HABIT_FEATURES } from '../src/predict/features.js';
import { parseRecording, runAndCut, type Window } from '../src/train/dataset.js';
import { evaluate } from '../src/train/evaluate.js';
import { DEFAULT_FIT, fitMlp, withMeta } from '../src/train/fit.js';
import { SPLITS, syntheticSplit, SYNTH_DURATION_S } from '../src/train/synthetic.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const seed = Number(arg('--seed') ?? 42);
const out = resolve(arg('--out') ?? DEFAULT_WEIGHTS_PATH);
const useHabit = process.argv.includes('--habit-features');
const files = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !['--seed', '--out'].includes(all[i - 1] ?? ''));
const cfg = loadConfigFile();
const started = Date.now();
const log = (s: string): void => void process.stdout.write(`${s}\n`);

let train: Window[] = [];
let val: Window[] = [];
let test: Window[] = [];
let minutes = 0;
let source: string;
let against: 'truth' | 'target';
let splitName: string;

if (files.length === 0) {
  source = 'synthetic';
  against = 'truth';
  splitName = `synthetic held-out trajectories, seeds ${SPLITS.test.first}-${SPLITS.test.first + SPLITS.test.count - 1} (rooms and walkers never used in training)`;
  log(`building synthetic data: ${SPLITS.train.count} train, ${SPLITS.validation.count} validation, ${SPLITS.test.count} held-out runs of ${SYNTH_DURATION_S} s ...`);
  const tr = syntheticSplit('train', cfg);
  train = tr.windows;
  minutes = tr.minutes;
  val = syntheticSplit('validation', cfg).windows;
  test = syntheticSplit('test', cfg).windows;
} else {
  source = files.map((f) => basename(f)).join(', ');
  against = 'target';
  splitName = 'last 20 % (by time) of each recording';
  for (const f of files) {
    const { scans, skipped } = parseRecording(readFileSync(f, 'utf8'));
    const r = runAndCut(scans, cfg, { group: basename(f) });
    minutes += r.trackMinutes;
    log(`${basename(f)}: ${scans.length} scans (${skipped} bad scan lines skipped), ${r.trackMinutes.toFixed(1)} min of track, ${r.windows.length} windows`);
    if (r.windows.length === 0) continue;
    const t0 = r.windows[0]!.t;
    const t1 = r.windows[r.windows.length - 1]!.t;
    const a = t0 + 0.7 * (t1 - t0);
    const b = t0 + 0.8 * (t1 - t0);
    const gap = 2500;
    for (const w of r.windows) {
      if (w.t < a - gap) train.push(w);
      else if (w.t > a + gap && w.t < b - gap) val.push(w);
      else if (w.t > b + gap) test.push(w);
    }
  }
}

log(`windows: train ${train.length}, validation ${val.length}, held-out ${test.length}; ${minutes.toFixed(1)} min of track in the training set`);
const fit = fitMlp(train, val, { ...DEFAULT_FIT, seed, useHabit, featureNames: useHabit ? [...BASE_FEATURES, ...HABIT_FEATURES] : BASE_FEATURES });
log(`trained ${fit.epochs} epochs, best validation MSE ${fit.bestValMse.toFixed(4)} (normalised)`);
const provisional = withMeta(fit.weights, {
  data_source: source, minutes_of_track: 0, training_windows: 0, validation_windows: 0, trained_at: '', seed,
  held_out: { split: '', windows: 0, filter_ade_mm: 0, filter_fde_mm: 0, learned_ade_mm: 0, learned_fde_mm: 0, against: '' }, notes: '',
});
const all = evaluate(test, provisional, cfg.learned_range_slack, against)[0]!;
const weights = withMeta(fit.weights, {
  data_source: source,
  minutes_of_track: Math.round(minutes * 10) / 10,
  training_windows: train.length,
  validation_windows: val.length,
  trained_at: new Date().toISOString(),
  seed,
  held_out: {
    split: splitName,
    windows: all.windows,
    filter_ade_mm: all.filter_ade_mm,
    filter_fde_mm: all.filter_fde_mm,
    learned_ade_mm: all.learned_ade_mm,
    learned_fde_mm: all.learned_fde_mm,
    against: against === 'truth' ? 'simulator ground truth' : "tracker's own later positions (no ground truth in recordings)",
  },
  notes:
    source === 'synthetic'
      ? 'SYNTHETIC: trained only on simulated people in simulated rooms (src/sim). Not validated on any real LiDAR data. Re-train and re-measure on bench recordings before claiming any accuracy.'
      : 'Trained on real hub recordings listed in data_source.',
});
writeJsonAtomic(out, weights);
log(`held-out (${all.windows} windows, against ${weights.meta.held_out.against}): filter ADE ${all.filter_ade_mm} mm, FDE ${all.filter_fde_mm} mm; learned ADE ${all.learned_ade_mm} mm, FDE ${all.learned_fde_mm} mm`);
log(`wrote ${out} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
log(`metadata: ${JSON.stringify(weights.meta)}`);
