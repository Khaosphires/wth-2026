/**
 * Evaluate layer 1 (filter) against layer 2 (learned, with its run-time fallback) on the synthetic
 * held-out split (seeds 9001-9024, never used for training or early stopping).
 *
 *   npm run evaluate                        # weights/default.json
 *   npm run evaluate -- --weights path.json
 *   npm run evaluate -- --recordings a.jsonl b.jsonl   # real data: against the tracker's own later positions
 */
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { DEFAULT_WEIGHTS_PATH, loadConfigFile, loadWeightsFile } from '../src/node.js';
import { parseRecording, runAndCut, type Window } from '../src/train/dataset.js';
import { evaluate, formatTable } from '../src/train/evaluate.js';
import { syntheticSplit } from '../src/train/synthetic.js';

const argv = process.argv.slice(2);
const wi = argv.indexOf('--weights');
const path = resolve(wi >= 0 ? argv[wi + 1]! : DEFAULT_WEIGHTS_PATH);
const ri = argv.indexOf('--recordings');
const recordings = ri >= 0 ? argv.slice(ri + 1).filter((a) => !a.startsWith('--')) : [];
const cfg = loadConfigFile();
const { weights, error } = loadWeightsFile(path);
const log = (s: string): void => void process.stdout.write(`${s}\n`);
if (!weights) {
  log(`no usable weights at ${path}: ${error}`);
  process.exit(1);
}
log(`weights: ${path}`);
log(`trained on: ${weights.meta.data_source}, ${weights.meta.minutes_of_track} min of track, ${weights.meta.training_windows} windows, seed ${weights.meta.seed}, ${weights.meta.trained_at}`);

if (recordings.length) {
  const windows: Window[] = [];
  for (const f of recordings) windows.push(...runAndCut(parseRecording(readFileSync(f, 'utf8')).scans, cfg, { group: basename(f) }).windows);
  log('\nREAL RECORDINGS, measured against the tracker\'s own later positions (there is no ground truth):');
  log(formatTable(evaluate(windows, weights, cfg.learned_range_slack, 'target')));
} else {
  const started = Date.now();
  const test = syntheticSplit('test', cfg).windows;
  log(`\nSYNTHETIC held-out split (24 simulated rooms and walkers never used in training), ${test.length} windows, built in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  log('Errors in mm against SIMULATOR GROUND TRUTH (ADE = mean over 0.5/1/1.5/2 s, FDE = at 2 s):');
  log(formatTable(evaluate(test, weights, cfg.learned_range_slack, 'truth')));
  log('\nSame windows, against the tracker\'s own later positions (the only reference real recordings will have):');
  log(formatTable(evaluate(test, weights, cfg.learned_range_slack, 'target')));
}
