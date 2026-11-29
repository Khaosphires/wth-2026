import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HabitModel, resolveConfig } from '../src/index.js';
import { loadHabitsFile, saveHabitsFile } from '../src/node.js';
import { ROUTINE_PLACES, routineDays } from '../src/sim/routine.js';
import { routineDayRun } from '../src/train/synthetic.js';
import type { Point } from '../src/types.js';

const cfg = resolveConfig();

describe('habit model status', () => {
  it('stays "learning" with too little history and gives no likely_next', () => {
    const m = new HabitModel(cfg);
    m.addVisit(0, 2000, 60);
    m.addVisit(1500, 3000, 30);
    m.addVisit(0, 2000, 60);
    const f = m.fields(null, null);
    expect(f.status).toBe('learning');
    expect(f.likely_next).toBeNull();
    expect(f.places).toHaveLength(2);
    expect(f.places[0]!.name).toBeNull();
    expect(f.places[0]!.id).toBe('place-1');
  });
});

describe('a simulated routine (chair -> table -> door), run through the scan simulator and the tracker', () => {
  const routine = routineDays(3, 5, 11);
  const model = new HabitModel(cfg);
  model.setSource('synthetic');
  routine.days.forEach((d, i) => routineDayRun(d, routine.room, 1100 + i, cfg, model));
  const f = model.fields(null, null);
  const near = (p: Point) => f.places.find((q) => Math.hypot(q.x_mm - p[0], q.y_mm - p[1]) < 300);

  it('finds the three places within 300 mm, and only those', () => {
    expect(f.status).toBe('ready');
    for (const name of ['chair', 'table', 'door'] as const) expect(near(ROUTINE_PLACES[name].at)).toBeDefined();
    expect(f.places).toHaveLength(3);
  });

  it('gives usual stays inside the ranges the routine was generated with', () => {
    // Stays are drawn uniformly: chair 60-180 s, table 20-60 s, door 12-30 s (medians 120, 40, 21).
    expect(near(ROUTINE_PLACES.chair.at)!.usual_stay_s).toBeGreaterThan(80);
    expect(near(ROUTINE_PLACES.chair.at)!.usual_stay_s).toBeLessThan(160);
    expect(near(ROUTINE_PLACES.table.at)!.usual_stay_s).toBeGreaterThan(25);
    expect(near(ROUTINE_PLACES.table.at)!.usual_stay_s).toBeLessThan(55);
    expect(near(ROUTINE_PLACES.door.at)!.usual_stay_s).toBeGreaterThan(13);
    expect(near(ROUTINE_PLACES.door.at)!.usual_stay_s).toBeLessThan(29);
  });

  it('predicts the right next place from each place', () => {
    const chair = near(ROUTINE_PLACES.chair.at)!.id;
    const table = near(ROUTINE_PLACES.table.at)!.id;
    const door = near(ROUTINE_PLACES.door.at)!.id;
    expect(model.likelyNextFrom(chair)?.place_id).toBe(table);
    expect(model.likelyNextFrom(table)?.place_id).toBe(door);
    expect(model.likelyNextFrom(door)?.place_id).toBe(chair);
    expect(model.likelyNextFrom(chair)!.probability).toBeGreaterThan(0.6);
  });

  it('labels the data synthetic and never relabels it, even after live data is added', () => {
    expect(f.learned_from.source).toBe('synthetic');
    expect(f.learned_from.minutes).toBeGreaterThan(30);
    model.setSource('live');
    model.observe({ t: 1, present: false, x: null, y: null, still_s: null });
    model.observe({ t: 1001, present: false, x: null, y: null, still_s: null });
    expect(model.fields(null, null).learned_from.source).toBe('synthetic');
  });
});

describe('unusualStay', () => {
  it('needs enough past visits, then flags only stays above the person\'s own high percentile', () => {
    const m = new HabitModel(cfg);
    const id = m.addVisit(1000, 2000, 30);
    m.addVisit(1050, 2000, 40);
    expect(m.unusualStay(id, 500)).toBe('not_enough_history');
    for (const s of [35, 45, 50, 38, 42, 33, 47, 41]) m.addVisit(1000, 2050, s);
    expect(m.unusualStay(id, 44)).toBe(false);
    expect(m.unusualStay(id, 200)).toBe(true);
    expect(m.unusualStay('no-such-place', 200)).toBe('not_enough_history');
  });
});

describe('persistence and merging', () => {
  it('save then load round-trips exactly (in memory and through a file)', () => {
    const m = new HabitModel(cfg);
    m.setSource('recorded');
    m.addVisit(0, 2000, 60);
    m.addVisit(2000, 2000, 20);
    m.addVisit(0, 2000, 70);
    const back = HabitModel.fromJSON(cfg, JSON.parse(JSON.stringify(m.toJSON())));
    expect(back.toJSON()).toEqual(m.toJSON());
    const path = join(mkdtempSync(join(tmpdir(), 'habits-')), 'h.json');
    saveHabitsFile(m, path);
    const loaded = loadHabitsFile(cfg, path);
    expect(loaded.error).toBeNull();
    expect(loaded.model.toJSON()).toEqual(m.toJSON());
    expect(loadHabitsFile(cfg, `${path}.missing`).error).toBeNull(); // no file yet: empty model, no error
    expect(() => HabitModel.fromJSON(cfg, { format: 'other' })).toThrow();
  });

  it('merging never leaves two places for the same spot, and keeps visits and transitions', () => {
    const m = new HabitModel(cfg); // radius 600 mm
    m.addVisit(0, 2000, 10); // place-1
    m.addVisit(3000, 2000, 10); // place-2
    m.addVisit(700, 2000, 10); // place-3 (700 mm from place-1)
    for (let k = 0; k < 6; k++) {
      m.addVisit(3000, 2000, 10);
      m.addVisit(350, 2000, 10); // between place-1 and place-3: they drift together and merge
    }
    const s = m.toJSON();
    for (let i = 0; i < s.places.length; i++) {
      for (let j = i + 1; j < s.places.length; j++) {
        expect(Math.hypot(s.places[i]!.x - s.places[j]!.x, s.places[i]!.y - s.places[j]!.y)).toBeGreaterThan(cfg.habit_place_radius_mm);
      }
    }
    expect(s.places).toHaveLength(2);
    expect(s.places.reduce((a, p) => a + p.visits, 0)).toBe(15);
    for (const [from, row] of Object.entries(s.transitions)) {
      expect(row[from]).toBeUndefined();
      for (const to of Object.keys(row)) expect(s.places.some((p) => p.id === to)).toBe(true);
    }
  });

  it('a visit inside a configured zone belongs to that zone (id and name from the config)', () => {
    const zcfg = resolveConfig({ zones: [{ id: 'bed', name: 'Bed', kind: 'rest', polygon: [[-2000, 3000], [-1000, 3000], [-1000, 4000], [-2000, 4000]] }] });
    const m = new HabitModel(zcfg);
    m.addVisit(-1500, 3500, 300);
    expect(m.fields(null, null).places[0]).toMatchObject({ id: 'bed', name: 'Bed', visits: 1, usual_stay_s: 300 });
  });
});
