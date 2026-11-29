/**
 * Does knowing "where this person usually goes next" help the path model?
 * Same simulated routine data, two models: base features only vs base + habit features
 * (direction, distance and probability of the likely next place). The habit model is learned online
 * over the training days and carried into the held-out days, as it would be in use.
 * Training days: seed 500 (8 days); validation: seed 600 (2 days); held-out: seed 700 (4 days).
 *
 *   npm run habit-experiment
 */
import { HabitModel } from '../src/habits/model.js';
import { loadConfigFile } from '../src/node.js';
import { BASE_FEATURES, HABIT_FEATURES } from '../src/predict/features.js';
import type { MlpWeights } from '../src/predict/mlp.js';
import { routineDays } from '../src/sim/routine.js';
import type { Window } from '../src/train/dataset.js';
import { evaluate, formatTable } from '../src/train/evaluate.js';
import { DEFAULT_FIT, fitMlp, withMeta } from '../src/train/fit.js';
import { routineDayRun } from '../src/train/synthetic.js';

const cfg = loadConfigFile();
const log = (s: string): void => void process.stdout.write(`${s}\n`);
const started = Date.now();
const habits = new HabitModel(cfg);
habits.setSource('synthetic');

function collect(days: number, seed: number): Window[] {
  const r = routineDays(days, 6, seed);
  return r.days.flatMap((d, i) => routineDayRun(d, r.room, seed * 100 + i, cfg, habits).windows);
}

const train = collect(8, 500);
const val = collect(2, 600);
const test = collect(4, 700);
const withNext = (ws: Window[]): number => ws.filter((w) => w.withHabit[BASE_FEATURES.length] === 1).length;
log(`windows: train ${train.length} (${withNext(train)} with a likely next place), validation ${val.length}, held-out ${test.length} (${withNext(test)} with a likely next place)`);
log(`habits after all days: ${JSON.stringify(habits.fields(null, null))}`);

const meta = (name: string): MlpWeights['meta'] => ({
  data_source: 'synthetic routine', minutes_of_track: 0, training_windows: train.length, validation_windows: val.length,
  trained_at: '', seed: 42, notes: name,
  held_out: { split: '', windows: 0, filter_ade_mm: 0, filter_fde_mm: 0, learned_ade_mm: 0, learned_fde_mm: 0, against: '' },
});
for (const useHabit of [false, true]) {
  const fit = fitMlp(train, val, { ...DEFAULT_FIT, seed: 42, useHabit, featureNames: useHabit ? [...BASE_FEATURES, ...HABIT_FEATURES] : BASE_FEATURES });
  const w = withMeta(fit.weights, meta(useHabit ? 'with habit features' : 'base features'));
  log(`\n${useHabit ? 'WITH habit features' : 'BASE features only'} (${fit.epochs} epochs), held-out routine days, mm against simulator truth:`);
  log(formatTable(evaluate(test, w, cfg.learned_range_slack, 'truth')));
}
log(`\n${((Date.now() - started) / 1000).toFixed(1)} s`);
