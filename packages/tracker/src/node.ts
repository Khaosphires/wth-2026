/**
 * Node-only helpers: read and write the JSON files (default config, weights, habit model).
 * The rest of the package has no file system or network access.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig, type TrackerConfig } from './config.js';
import { HabitModel } from './habits/model.js';
import { validateWeights, type MlpWeights } from './predict/mlp.js';

export const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_CONFIG_PATH = resolve(PACKAGE_DIR, 'config.default.json');
export const DEFAULT_WEIGHTS_PATH = resolve(PACKAGE_DIR, 'weights/default.json');

export function loadConfigFile(path = DEFAULT_CONFIG_PATH): TrackerConfig {
  return resolveConfig(JSON.parse(readFileSync(path, 'utf8')) as Partial<TrackerConfig>);
}

/** Load a weights file; returns null (filter layer only) if it is missing or malformed, with the reason. */
export function loadWeightsFile(path = DEFAULT_WEIGHTS_PATH): { weights: MlpWeights | null; error: string | null } {
  try {
    return { weights: validateWeights(JSON.parse(readFileSync(path, 'utf8'))), error: null };
  } catch (e) {
    return { weights: null, error: e instanceof Error ? e.message : String(e) };
  }
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`);
  renameSync(tmp, path);
}

/** Load the habit model from cfg.habit_model_path, or start an empty one if there is no file yet. */
export function loadHabitsFile(cfg: TrackerConfig, path = cfg.habit_model_path): { model: HabitModel; error: string | null } {
  try {
    return { model: HabitModel.fromJSON(cfg, JSON.parse(readFileSync(path, 'utf8'))), error: null };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return { model: new HabitModel(cfg), error: err.code === 'ENOENT' ? null : err.message };
  }
}

export function saveHabitsFile(model: HabitModel, path: string): void {
  writeJsonAtomic(path, model.toJSON());
}
