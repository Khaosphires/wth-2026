import { PersonTracker, type TrackerConfig, type TrackerUpdate } from '../src/index.js';
import { ScanSimulator, type Disc, type World } from '../src/sim/scan-sim.js';
import { rect } from '../src/sim/trajectories.js';
import type { ScanLine } from '../src/types.js';

export const PERIOD = 1000 / 6;
export const LAG = 83;

/** A 6 m x 5.5 m room, device 0.8 m from the back wall, one cabinet. */
export const ROOM: World = {
  walls: rect(-3000, -800, 3000, 4700),
  furniture: [rect(-2900, 3800, -1800, 4600)],
};

export interface Run {
  tracker: PersonTracker;
  sim: ScanSimulator;
  /** ms of the last scan fed. */
  ms: number;
}

/** A tracker that has learned the empty room (12 s of scans). */
export function learnedRun(config: Partial<TrackerConfig> = {}, world: World = ROOM, seed = 1): Run {
  const tracker = new PersonTracker({ config });
  const sim = new ScanSimulator(world, {
    seed,
    mount: { lidar_zero_offset_deg: config.lidar_zero_offset_deg ?? 0, lidar_clockwise: config.lidar_clockwise ?? true },
  });
  let ms = 0;
  for (let k = 1; k * PERIOD <= 12_000; k++) {
    ms = k * PERIOD;
    tracker.onScan(sim.scan(ms));
  }
  if (tracker.room.status !== 'ready') throw new Error('room did not finish learning');
  return { tracker, sim, ms };
}

/** Feed scans for `durationMs` more; `people(tEff)` gives discs at effective time; `edit` may change a scan. */
export function feed(
  run: Run,
  durationMs: number,
  people: (tMs: number) => Disc[],
  each: (u: TrackerUpdate, tEff: number, scan: ScanLine) => void = () => {},
  edit: (scan: ScanLine, k: number) => ScanLine | null = (s) => s,
): void {
  const end = run.ms + durationMs;
  let k = 0;
  while (run.ms + PERIOD <= end + 1e-6) {
    run.ms += PERIOD;
    const raw = run.sim.scan(run.ms, people);
    const scan = edit(raw, k++);
    if (!scan) continue;
    const u = run.tracker.onScan(scan);
    each(u, scan.ms - LAG, scan);
  }
}
