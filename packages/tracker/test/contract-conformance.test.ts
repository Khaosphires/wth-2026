/**
 * Every room, person and habits output, wrapped as the server will wrap it, must pass the
 * `@wth/contract` schemas and cross-field invariants. This is what catches drift between this
 * package's local types (src/types.ts) and docs/contract.md.
 */
import { HabitsMessageSchema, PersonMessageSchema, RoomMessageSchema, serverInvariantViolations } from '@wth/contract';
import { describe, expect, it } from 'vitest';
import { HabitModel, HABITS_MIN_INTERVAL_MS, PersonTracker } from '../src/index.js';
import { loadWeightsFile } from '../src/node.js';
import { routineDays } from '../src/sim/routine.js';
import { routineDayRun } from '../src/train/synthetic.js';
import { ScanSimulator, scanSequence } from '../src/sim/scan-sim.js';
import { peopleFromTrajectory, trajectoryEndMs } from '../src/sim/trajectories.js';

describe('outputs conform to @wth/contract', () => {
  it('room, person and habits messages parse and satisfy the invariants over a simulated routine day', () => {
    const cfg = { zones: [{ id: 'chair', name: 'Armchair', kind: 'rest' as const, polygon: [[-2300, 2000], [-1300, 2000], [-1300, 3000], [-2300, 3000]] as [number, number][] }] };
    const habits = new HabitModel(new PersonTracker({ config: cfg }).config);
    habits.setSource('synthetic');
    // Give the habit model some history first so `ready` and `likely_next` are exercised too.
    const seedDays = routineDays(2, 5, 3);
    seedDays.days.forEach((d, i) => routineDayRun(d, seedDays.room, 300 + i, cfg, habits));
    const tracker = new PersonTracker({ config: cfg, weights: loadWeightsFile().weights, habits });
    const day = routineDays(1, 2, 4).days[0]!;
    const sim = new ScanSimulator(seedDays.room, { seed: 9 });
    let ts = 1_700_000_000_000;
    const counts = { room: 0, person: 0, present: 0, habits: 0, readyHabits: 0, withNext: 0 };
    let lastHabitsT: number | null = null;
    for (const scan of scanSequence(sim, 0, 12_000 + trajectoryEndMs(day), peopleFromTrajectory(day, 12_000))) {
      ts += 167;
      const u = tracker.onScan(scan, ts);
      const msgs = [
        u.room && RoomMessageSchema.parse({ type: 'room', ts, ...u.room }),
        u.person && PersonMessageSchema.parse({ type: 'person', ts, ...u.person }),
        u.habits && HabitsMessageSchema.parse({ type: 'habits', ts, ...u.habits }),
      ];
      for (const m of msgs) if (m) expect(serverInvariantViolations(m)).toEqual([]);
      if (u.room) counts.room++;
      if (u.person) counts.person++;
      if (u.person?.present) counts.present++;
      if (u.habits) {
        counts.habits++;
        if (u.habits.status === 'ready') counts.readyHabits++;
        if (u.habits.likely_next) counts.withNext++;
        expect(u.habits.learned_from.source).toBe('synthetic');
        const t = scan.ms - tracker.config.scan_time_lag_ms;
        if (lastHabitsT !== null) expect(t - lastHabitsT).toBeGreaterThanOrEqual(HABITS_MIN_INTERVAL_MS);
        lastHabitsT = t;
      }
    }
    expect(counts.room).toBe(2); // learning, then ready
    expect(counts.present).toBeGreaterThan(1000);
    expect(counts.person).toBeGreaterThan(counts.present);
    expect(counts.habits).toBeGreaterThan(1);
    expect(counts.readyHabits).toBe(counts.habits);
    expect(counts.withNext).toBeGreaterThan(0);
  });

  it('relearn returns a learning room message that parses', () => {
    const t = new PersonTracker();
    const r = t.relearn(0);
    expect(() => RoomMessageSchema.parse({ type: 'room', ts: 1, ...r.room })).not.toThrow();
  });
});
