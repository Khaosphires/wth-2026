/**
 * Seed a habit model from simulated routine days (chair -> table -> door), run through the scan
 * simulator AND this tracker, so the habits come from tracker output like live ones would.
 * The result is labelled learned_from.source = "synthetic" and stays so even if live data is added later.
 *
 *   npm run seed-habits -- --days 5 --cycles 6 --seed 7 --out data/habits.synthetic.json
 */
import { resolve } from 'node:path';
import { HabitModel } from '../src/habits/model.js';
import { loadConfigFile, saveHabitsFile } from '../src/node.js';
import { routineDays } from '../src/sim/routine.js';
import { routineDayRun } from '../src/train/synthetic.js';

const arg = (n: string, d: string): string => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1]! : d;
};
const days = Number(arg('--days', '5'));
const cycles = Number(arg('--cycles', '6'));
const seed = Number(arg('--seed', '7'));
const out = resolve(arg('--out', 'data/habits.synthetic.json'));
const cfg = loadConfigFile();
const model = new HabitModel(cfg);
model.setSource('synthetic');
const routine = routineDays(days, cycles, seed);
routine.days.forEach((day, i) => routineDayRun(day, routine.room, seed * 100 + i, cfg, model));
saveHabitsFile(model, out);
process.stdout.write(`${JSON.stringify(model.fields(null, null), null, 1)}\nwrote ${out}\n`);
