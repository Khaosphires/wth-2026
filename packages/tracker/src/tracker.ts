/**
 * PersonTracker: contract-A `scan` lines in; contract-B `room`, `person` and `habits` fields out.
 * Fits the server seam in apps/server/src/seams.ts (onScan / relearn returning {room?, person?}).
 *
 * Time: the filter runs on hub time (`scan.ms` - scan_time_lag_ms), never on the laptop clock, so
 * replayed recordings behave exactly like live data. `nowMs` is accepted for the seam but not used.
 * While the room is learning no `person` is returned at all (we cannot tell, so we say nothing).
 */
import { resolveConfig, type TrackerConfig } from './config.js';
import { detect } from './detect.js';
import { bearingOf, headingOf, pointInPolygon } from './geometry.js';
import { HabitModel } from './habits/model.js';
import { predictPath, type Prediction, type PredictionSource } from './predict/predictor.js';
import type { MlpWeights, WeightsMeta } from './predict/mlp.js';
import { RoomModel, type RoomQuality } from './room.js';
import { Track, type TrackState } from './track.js';
import type { HabitsFields, PersonFields, RoomFields, ScanLine } from './types.js';

export interface TrackerUpdate {
  room?: RoomFields;
  person?: PersonFields;
  habits?: HabitsFields;
}

/** Everything about the last scan, for logging, training and tests. */
export interface TrackerFrame {
  t: number;
  trackId: number;
  confirmed: boolean;
  state: TrackState | null;
  history: readonly TrackState[];
  person: PersonFields | null;
  prediction: Prediction | null;
}

export interface TrackerOptions {
  config?: Partial<TrackerConfig>;
  weights?: MlpWeights | null;
  habits?: HabitModel | null;
}

export const HABITS_MIN_INTERVAL_MS = 5000;

export const NOT_PRESENT: PersonFields = {
  present: false, x_mm: null, y_mm: null, bearing_deg: null, distance_mm: null, speed_mms: null,
  heading_deg: null, still_s: null, zone: null, predicted_path: null,
};

export class PersonTracker {
  readonly config: TrackerConfig;
  readonly room: RoomModel;
  readonly habits: HabitModel | null;
  private readonly track: Track;
  private weights: MlpWeights | null;
  private lastFrame: TrackerFrame | null = null;
  private habitsSentAt: number | null = null;
  private habitsKey = '';

  constructor(opts: TrackerOptions = {}) {
    this.config = resolveConfig(opts.config);
    this.room = new RoomModel(this.config);
    this.track = new Track(this.config);
    this.weights = opts.weights ?? null;
    this.habits = opts.habits ?? null;
  }

  setWeights(w: MlpWeights | null): void {
    this.weights = w;
  }

  /** Metadata of the loaded learned model, or null when only the filter layer is available. */
  get weightsMeta(): WeightsMeta | null {
    return this.weights?.meta ?? null;
  }

  /** Which layer produced the last predicted path (null when no person). */
  get predictionSource(): PredictionSource | null {
    return this.lastFrame?.prediction?.source ?? null;
  }

  get frame(): TrackerFrame | null {
    return this.lastFrame;
  }

  get roomQuality(): RoomQuality {
    return this.room.quality;
  }

  roomFields(): RoomFields {
    return { status: this.room.status, outline: this.room.outline, zones: this.config.zones };
  }

  relearn(_nowMs?: number): TrackerUpdate {
    this.room.reset();
    this.track.resetClock();
    this.lastFrame = null;
    return { room: this.roomFields() };
  }

  onScan(scan: ScanLine, _nowMs?: number): TrackerUpdate {
    const t = scan.ms - this.config.scan_time_lag_ms;
    if (this.room.status === 'learning') {
      const first = this.room.quality.scans === 0 && !this.lastFrame;
      const done = this.room.learn(scan);
      if (first) this.lastFrame = { t, trackId: 0, confirmed: false, state: null, history: [], person: null, prediction: null };
      return done || first ? { room: this.roomFields() } : {};
    }

    this.track.step(t, detect(scan, this.room.background, this.config));
    const confirmed = this.track.phase === 'confirmed';
    const state = this.track.state;
    let person: PersonFields = NOT_PRESENT;
    let prediction: Prediction | null = null;
    if (confirmed && state) {
      prediction = predictPath({ history: this.track.history, outline: this.room.outline, habit: this.habitTarget() }, this.config, this.weights);
      person = this.personFields(state, prediction);
    }
    this.lastFrame = { t, trackId: this.track.id, confirmed, state, history: this.track.history, person, prediction };

    const update: TrackerUpdate = { person };
    if (this.habits) {
      this.habits.observe({ t, present: person.present, x: person.x_mm, y: person.y_mm, still_s: person.still_s });
      const h = this.habitsIfDue(t, person);
      if (h) update.habits = h;
    }
    return update;
  }

  /** Current habits fields (always available when a habit model is attached). */
  habitsFields(): HabitsFields | null {
    if (!this.habits) return null;
    const p = this.lastFrame?.person;
    return this.habits.fields(p?.x_mm ?? null, p?.y_mm ?? null);
  }

  private habitsIfDue(t: number, person: PersonFields): HabitsFields | null {
    if (!this.habits) return null;
    if (this.habitsSentAt !== null && t - this.habitsSentAt < HABITS_MIN_INTERVAL_MS && t >= this.habitsSentAt) return null;
    const h = this.habits.fields(person.x_mm, person.y_mm);
    const key = JSON.stringify({ ...h, learned_from: h.learned_from.source });
    if (this.habitsSentAt !== null && key === this.habitsKey) return null;
    this.habitsSentAt = t;
    this.habitsKey = key;
    return h;
  }

  /** The likely next place from the last place visited, as a prediction input (null without one). */
  habitTarget(): { x: number; y: number; probability: number } | null {
    if (!this.habits) return null;
    const next = this.habits.likelyNextFrom(this.habits.currentPlaceId(null, null));
    if (!next) return null;
    const p = this.habits.place(next.place_id);
    return p ? { x: p.x, y: p.y, probability: next.probability } : null;
  }

  private personFields(s: TrackState, pred: Prediction): PersonFields {
    const c = this.config;
    const speed = Math.hypot(s.vx, s.vy);
    const zone = c.zones.find((z) => pointInPolygon(s.x, s.y, z.polygon));
    const still = this.track.stillS;
    return {
      present: true,
      x_mm: Math.round(s.x),
      y_mm: Math.round(s.y),
      bearing_deg: Math.round(bearingOf(s.x, s.y) * 10) / 10,
      distance_mm: Math.round(Math.hypot(s.x, s.y)),
      speed_mms: Math.round(speed),
      heading_deg: speed >= c.heading_min_speed_mms ? Math.round(headingOf(s.vx, s.vy) * 10) / 10 : null,
      still_s: still === null ? null : Math.round(still * 10) / 10,
      zone: zone ? zone.id : null,
      predicted_path: pred.path,
    };
  }
}
