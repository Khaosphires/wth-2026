import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { DOOR_OFFLINE_AFTER_MS, ZoneSchema } from '@wth/contract';

/**
 * One config file for alert thresholds and zones: `apps/server/config.json`.
 * The values in the file are the mock's. Real tracking and alert logic read the same numbers.
 */
export const ConfigSchema = z.object({
  /**
   * T1: the FIXED fallback limit. Seconds without movement, outside a rest zone, before a warning
   * where the habits do not have enough history to judge the stay (see `UnusualStay` in seams.ts).
   */
  stillnessWarnS: z.number().positive(),
  /** T2: seconds a warning lasts before it becomes an emergency by itself, if its cause is still there. */
  escalationS: z.number().positive(),
  /**
   * Fall check (experimental): seconds a torso must stay out of the LiDAR's view after a sudden
   * movement before the alert goes to an emergency (the contract says 6). The mock uses it for its script and its message.
   */
  fallNotSeenS: z.number().positive().default(6),
  /** Seconds a torso must have been visible again at that spot before a fall alert clears (the contract says 10). */
  fallClearVisibleS: z.number().positive().default(10),
  /** A hub that sends no valid line for this long is offline. */
  hubOfflineAfterMs: z.number().int().positive(),
  /** A radar whose last frame is older than this is offline (serve mode). */
  radarOfflineAfterMs: z.number().int().positive(),
  /** A door node not heard for this long is offline (the contract says 5 s). */
  doorOfflineAfterMs: z.number().int().positive().default(DOOR_OFFLINE_AFTER_MS),
  /** Door id (1 to 8, as a string key) to the name shown in the `doors` message, e.g. `{"1": "Bedroom door"}`. */
  doors: z.record(z.string().regex(/^[1-8]$/, 'door ids are 1 to 8'), z.string().min(1)).default({}),
  zones: z.array(ZoneSchema),
  /**
   * Settings handed to `@wth/tracker` (serve mode). The two that depend on the installation are named here; any other
   * tracker key (packages/tracker/README.md, "Config") may be added and is passed through unchanged.
   * Zones come from `zones` above, not from here.
   */
  tracker: z
    .object({
      /** Contract bearing of LiDAR angle 0. Set at installation: stand straight in front of the device. */
      lidar_zero_offset_deg: z.number().min(-180).max(360).default(0),
      /** LiDAR angles grow clockwise seen from above (X3 datasheet; per the contract). */
      lidar_clockwise: z.boolean().default(true),
    })
    .catchall(z.union([z.number(), z.boolean()]))
    .default({}),
  /** The habit model file (serve mode). */
  habits: z
    .object({
      /** Where habits are loaded from and saved to, relative to apps/server/ (git-ignored `data/`). */
      path: z.string().min(1).default('data/habits.json'),
      /** Save this often while running (and always on shutdown). */
      saveEveryS: z.number().positive().default(60),
      /** `--seed-habits`: simulated routine days, chair -> table -> door loops per day, and the random seed. */
      seedDays: z.number().int().positive().default(3),
      seedCyclesPerDay: z.number().int().positive().default(5),
      seedRandom: z.number().int().default(7),
    })
    .default({}),
  /** The alert engine's assumptions about the real world (serve mode). */
  alerts: z
    .object({
      /** After a gap in view, a person seen again within this distance of where they were still is on the same stop. */
      stillCarryRadiusMm: z.number().positive().default(250),
      /** A `person` older than this is not treated as an observation. */
      personStaleMs: z.number().int().positive().default(1000),
    })
    .default({}),
  /** The experimental fall check (`@wth/fall`, packages/fall). On by default; the startup log says whether it runs. */
  fallCheck: z.object({ enabled: z.boolean().default(true) }).default({}),
  mock: z.object({
    /** Seconds a person must sit still in a rest zone before the mock radar locks on and vitals go occupied. */
    vitalsLockS: z.number().positive(),
    /**
     * The mock's own T1 and T2. Its scripted timeline (README table, 114 s loop) is built on 12 and 10;
     * the serve defaults above are 20 and 15, so the
     * mock keeps its numbers here and `mockConfig()` hands them to it as `stillnessWarnS` / `escalationS`.
     */
    stillnessWarnS: z.number().positive().default(12),
    escalationS: z.number().positive().default(10),
  }),
});
export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../config.json', import.meta.url));

/** The config the mock runs on: the same file, with the mock's own T1 and T2 (see `mock.stillnessWarnS`). */
export function mockConfig(config: Config): Config {
  return { ...config, stillnessWarnS: config.mock.stillnessWarnS, escalationS: config.mock.escalationS };
}

export function parseConfig(raw: unknown): Config {
  return ConfigSchema.parse(raw);
}

export function loadConfig(path: string = DEFAULT_CONFIG_PATH): Config {
  return parseConfig(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

/** apps/server/: relative paths in the config (the habits file) are resolved against this folder. */
export const SERVER_DIR = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));

export function resolveServerPath(p: string): string {
  return isAbsolute(p) ? p : resolve(SERVER_DIR, p);
}
