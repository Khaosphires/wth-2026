import { PersonTracker, type HabitModel, type TrackerConfig } from '@wth/tracker';
import { peopleFromTrajectory, routineDays, ScanSimulator, scanSequence, trajectoryEndMs } from '@wth/tracker/sim';

/** Empty room before each simulated day, so the tracker can learn it (as packages/tracker/src/train/synthetic.ts). */
const EMPTY_LEAD_MS = 12_000;

/**
 * Seed a habit model from the tracker package's simulated routine (chair -> table -> door loops),
 * run through its scan simulator and a PersonTracker, so the habits come from tracker output the way
 * live ones do. The data is labelled `synthetic`, and a model holding any synthetic minutes reports
 * `learned_from.source = "synthetic"` from then on (the tracker never relabels it).
 *
 * This follows `routineDayRun` in packages/tracker/src/train/synthetic.ts, which the package does not
 * export. NOTE: the routine happens in the simulator's own room (packages/tracker/src/sim/routine.ts),
 * so its places are at that room's coordinates, not the real room's.
 */
export function seedSyntheticHabits(
  habits: HabitModel,
  cfg: Partial<TrackerConfig>,
  opts: { days: number; cyclesPerDay: number; seed: number },
): void {
  habits.setSource('synthetic');
  const routine = routineDays(opts.days, opts.cyclesPerDay, opts.seed);
  const mount = { lidar_zero_offset_deg: cfg.lidar_zero_offset_deg ?? 0, lidar_clockwise: cfg.lidar_clockwise ?? true };
  routine.days.forEach((day, i) => {
    const sim = new ScanSimulator(routine.room, { seed: opts.seed * 100 + i, mount });
    const tracker = new PersonTracker({ config: cfg, weights: null, habits });
    const people = peopleFromTrajectory(day, EMPTY_LEAD_MS);
    const end = EMPTY_LEAD_MS + trajectoryEndMs(day);
    for (const scan of scanSequence(sim, 0, end, people)) tracker.onScan(scan);
    habits.endStop();
  });
}
