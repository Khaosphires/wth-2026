/**
 * Layer 3: a per-person habit model, learned online from the tracker's own output.
 *
 * PLACES: every time still_s passes `habit_stop_min_s` a stop is in progress; when it ends (the
 * person moves off or is lost) it becomes one visit with the stop's mean position and its length
 * (the last still_s). A visit inside a configured zone belongs to that zone; otherwise it merges into
 * the nearest discovered place within `habit_place_radius_mm`, or starts a new place "place-N" with a
 * null name. After each visit, discovered places closer than the radius are merged, so one spot never
 * shows up twice. Per place: visit count, median stay (usual_stay_s) and the stays themselves (the
 * last 200), from which a high percentile gives "unusually long for them".
 * TRANSITIONS: from each place, counts of the next DIFFERENT place visited; probabilities use
 * additive smoothing over the other known places.
 *
 * Nothing here raises or changes an alert. unusualStay() is exposed for the alert logic to use.
 */
import type { TrackerConfig } from '../config.js';
import { pointInPolygon } from '../geometry.js';
import type { HabitPlace, HabitsFields, HabitSource, Point, Zone } from '../types.js';

export interface PlaceState {
  id: string;
  name: string | null;
  /** Set when the place is a configured zone. */
  zone_id: string | null;
  x: number;
  y: number;
  visits: number;
  stays_s: number[];
}

export interface HabitState {
  format: 'wth-habits-v1';
  places: PlaceState[];
  /** transitions[from][to] = count */
  transitions: Record<string, Record<string, number>>;
  minutes: Record<HabitSource, number>;
  next_place_number: number;
  last_place_id: string | null;
}

export interface HabitObservation {
  /** Effective time, ms (the tracker's clock). */
  t: number;
  present: boolean;
  x: number | null;
  y: number | null;
  still_s: number | null;
}

export type UnusualStay = boolean | 'not_enough_history';

const MAX_STAYS = 200;
/** Gaps longer than this between observations do not count as observed time. */
const MAX_GAP_MS = 2000;

export function emptyHabitState(): HabitState {
  return {
    format: 'wth-habits-v1',
    places: [],
    transitions: {},
    minutes: { synthetic: 0, recorded: 0, live: 0 },
    next_place_number: 1,
    last_place_id: null,
  };
}

export function percentile(xs: readonly number[], p: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (p / 100) * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

function polygonCentroid(poly: readonly Point[]): Point {
  let x = 0;
  let y = 0;
  for (const p of poly) {
    x += p[0];
    y += p[1];
  }
  return [x / poly.length, y / poly.length];
}

export class HabitModel {
  private s: HabitState;
  private source: HabitSource = 'live';
  private lastT: number | null = null;
  private stop: { sx: number; sy: number; n: number; maxStill: number } | null = null;

  constructor(private readonly cfg: TrackerConfig, state?: HabitState) {
    this.s = state ? structuredClone(state) : emptyHabitState();
  }

  /** Label for the data observed from now on. */
  setSource(source: HabitSource): void {
    this.source = source;
  }

  toJSON(): HabitState {
    return structuredClone(this.s);
  }

  static fromJSON(cfg: TrackerConfig, raw: unknown): HabitModel {
    const st = raw as Partial<HabitState> | null;
    if (!st || st.format !== 'wth-habits-v1' || !Array.isArray(st.places) || typeof st.transitions !== 'object' || !st.minutes) {
      throw new Error('habits: not a wth-habits-v1 file');
    }
    return new HabitModel(cfg, st as HabitState);
  }

  /** Feed one tracker output. Returns true when a visit was completed (the model changed). */
  observe(o: HabitObservation): boolean {
    if (this.lastT !== null) {
      const gap = o.t - this.lastT;
      if (gap > 0 && gap <= MAX_GAP_MS) this.s.minutes[this.source] += gap / 60000;
    }
    this.lastT = o.t;
    const stillEnough = o.present && o.still_s !== null && o.still_s >= this.cfg.habit_stop_min_s && o.x !== null && o.y !== null;
    if (stillEnough) {
      if (!this.stop) this.stop = { sx: 0, sy: 0, n: 0, maxStill: 0 };
      this.stop.sx += o.x!;
      this.stop.sy += o.y!;
      this.stop.n++;
      this.stop.maxStill = Math.max(this.stop.maxStill, o.still_s!);
      return false;
    }
    return this.endStop();
  }

  /** Close a stop in progress (e.g. at the end of a recording). */
  endStop(): boolean {
    const st = this.stop;
    this.stop = null;
    if (!st || st.n === 0) return false;
    this.addVisit(st.sx / st.n, st.sy / st.n, st.maxStill);
    return true;
  }

  /** Record one visit directly (used by observe and by tests). */
  addVisit(x: number, y: number, stayS: number): string {
    const place = this.placeFor(x, y);
    place.visits++;
    place.stays_s.push(Math.round(stayS * 10) / 10);
    if (place.stays_s.length > MAX_STAYS) place.stays_s.shift();
    if (!place.zone_id) {
      // Running mean of the stop positions, weighted by visits.
      place.x += (x - place.x) / place.visits;
      place.y += (y - place.y) / place.visits;
    }
    const last = this.s.last_place_id;
    if (last && last !== place.id) {
      const row = (this.s.transitions[last] ??= {});
      row[place.id] = (row[place.id] ?? 0) + 1;
    }
    this.s.last_place_id = place.id;
    this.mergeClosePlaces();
    return this.s.last_place_id;
  }

  private placeFor(x: number, y: number): PlaceState {
    const zone = this.cfg.zones.find((z: Zone) => pointInPolygon(x, y, z.polygon));
    if (zone) {
      let p = this.s.places.find((q) => q.zone_id === zone.id);
      if (!p) {
        const [cx, cy] = polygonCentroid(zone.polygon);
        p = { id: zone.id, name: zone.name, zone_id: zone.id, x: cx, y: cy, visits: 0, stays_s: [] };
        this.s.places.push(p);
      }
      return p;
    }
    let best: PlaceState | null = null;
    let bestD = Infinity;
    for (const p of this.s.places) {
      if (p.zone_id) continue;
      const d = Math.hypot(p.x - x, p.y - y);
      if (d <= this.cfg.habit_place_radius_mm && d < bestD) {
        best = p;
        bestD = d;
      }
    }
    if (best) return best;
    const p: PlaceState = { id: `place-${this.s.next_place_number++}`, name: null, zone_id: null, x, y, visits: 0, stays_s: [] };
    this.s.places.push(p);
    return p;
  }

  /** Merge discovered places that drifted within the radius of each other (keeps the busier id). */
  private mergeClosePlaces(): void {
    for (;;) {
      const ps = this.s.places.filter((p) => !p.zone_id);
      let pair: [PlaceState, PlaceState] | null = null;
      for (let i = 0; i < ps.length && !pair; i++) {
        for (let j = i + 1; j < ps.length && !pair; j++) {
          if (Math.hypot(ps[i]!.x - ps[j]!.x, ps[i]!.y - ps[j]!.y) <= this.cfg.habit_place_radius_mm) pair = [ps[i]!, ps[j]!];
        }
      }
      if (!pair) return;
      const [a, b] = pair[0].visits >= pair[1].visits ? pair : [pair[1], pair[0]];
      const n = a.visits + b.visits;
      a.x = (a.x * a.visits + b.x * b.visits) / Math.max(1, n);
      a.y = (a.y * a.visits + b.y * b.visits) / Math.max(1, n);
      a.visits = n;
      a.stays_s = [...a.stays_s, ...b.stays_s].slice(-MAX_STAYS);
      this.renamePlace(b.id, a.id);
      this.s.places = this.s.places.filter((p) => p !== b);
    }
  }

  private renamePlace(from: string, to: string): void {
    const tr = this.s.transitions;
    const outRow = tr[from];
    delete tr[from];
    if (outRow) {
      const row = (tr[to] ??= {});
      for (const [k, v] of Object.entries(outRow)) if (k !== to) row[k] = (row[k] ?? 0) + v;
    }
    for (const row of Object.values(tr)) {
      if (row[from] !== undefined) {
        row[to] = (row[to] ?? 0) + row[from]!;
        delete row[from];
      }
    }
    for (const [k, row] of Object.entries(tr)) {
      delete row[k];
    }
    if (this.s.last_place_id === from) this.s.last_place_id = to;
  }

  get totalVisits(): number {
    return this.s.places.reduce((a, p) => a + p.visits, 0);
  }

  /**
   * Ready once there are at least `habit_ready_min_visits` visits in total and at least
   * `habit_ready_min_places` places visited twice or more: one stop is an event, not a habit.
   */
  get ready(): boolean {
    const repeated = this.s.places.filter((p) => p.visits >= 2).length;
    return this.totalVisits >= this.cfg.habit_ready_min_visits && repeated >= this.cfg.habit_ready_min_places;
  }

  /** The place the person is stopped at now (stop in progress near a known place), else the last one. */
  currentPlaceId(x: number | null, y: number | null): string | null {
    if (this.stop && x !== null && y !== null) {
      const zone = this.cfg.zones.find((z) => pointInPolygon(x, y, z.polygon));
      if (zone && this.s.places.some((p) => p.id === zone.id)) return zone.id;
      let best: PlaceState | null = null;
      let bestD = Infinity;
      for (const p of this.s.places) {
        const d = Math.hypot(p.x - x, p.y - y);
        if (!p.zone_id && d <= this.cfg.habit_place_radius_mm && d < bestD) {
          best = p;
          bestD = d;
        }
      }
      if (best) return best.id;
    }
    return this.s.last_place_id;
  }

  /** Most likely next place from `fromId`, or null without enough evidence. */
  likelyNextFrom(fromId: string | null): { place_id: string; probability: number } | null {
    if (!fromId || !this.ready) return null;
    const row = this.s.transitions[fromId] ?? {};
    const total = Object.values(row).reduce((a, b) => a + b, 0);
    if (total < this.cfg.habit_next_min_count) return null;
    const others = this.s.places.filter((p) => p.id !== fromId);
    if (others.length === 0) return null;
    const alpha = this.cfg.habit_next_smoothing;
    let best: { place_id: string; probability: number } | null = null;
    for (const p of others) {
      const prob = ((row[p.id] ?? 0) + alpha) / (total + alpha * others.length);
      if (!best || prob > best.probability) best = { place_id: p.id, probability: Math.round(prob * 1000) / 1000 };
    }
    return best;
  }

  place(id: string): PlaceState | undefined {
    return this.s.places.find((p) => p.id === id);
  }

  /**
   * true when this stay is longer than this person's own `habit_unusual_percentile` for the place,
   * false when it is not, 'not_enough_history' with fewer than `habit_unusual_min_visits` past visits.
   */
  unusualStay(placeId: string, stillS: number): UnusualStay {
    const p = this.place(placeId);
    if (!p || p.stays_s.length < this.cfg.habit_unusual_min_visits) return 'not_enough_history';
    return stillS > percentile(p.stays_s, this.cfg.habit_unusual_percentile);
  }

  get learnedFrom(): HabitsFields['learned_from'] {
    const m = this.s.minutes;
    // Any synthetic data makes the whole model synthetic; we never relabel simulated habits.
    const source: HabitSource = m.synthetic > 0 ? 'synthetic' : m.recorded > 0 ? 'recorded' : 'live';
    return { source, minutes: Math.round((m.synthetic + m.recorded + m.live) * 10) / 10 };
  }

  /** The contract `habits` fields for a person at (x, y) (or not present). */
  fields(x: number | null, y: number | null): HabitsFields {
    const places: HabitPlace[] = this.s.places
      .filter((p) => p.visits > 0)
      .map((p) => ({
        id: p.id,
        name: p.name,
        x_mm: Math.round(p.x),
        y_mm: Math.round(p.y),
        visits: p.visits,
        usual_stay_s: Math.round(percentile(p.stays_s, 50) * 10) / 10,
      }));
    const ready = this.ready;
    return {
      status: ready ? 'ready' : 'learning',
      places,
      likely_next: ready ? this.likelyNextFrom(this.currentPlaceId(x, y)) : null,
      learned_from: this.learnedFrom,
    };
  }
}
