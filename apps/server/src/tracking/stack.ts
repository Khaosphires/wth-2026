import { HabitModel, PersonTracker, type HabitState, type TrackerConfig } from '@wth/tracker';
import { DEFAULT_WEIGHTS_PATH, loadHabitsFile, loadWeightsFile, saveHabitsFile } from '@wth/tracker/node';
import type { HabitsMessage, HubRadarLine, HubScanLine } from '@wth/contract';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import type { PlaceAt, PlaceRef, StayVerdict, Tracker, TrackerUpdate, UnusualStay, WithoutEnvelope } from '../seams.js';
import type { FallCheck } from './fall-check.js';
import { seedSyntheticHabits } from './seed.js';

export interface TrackingStackOptions {
  config: Config;
  logger: Logger;
  /** Weights file for the learned prediction layer; default: the tracker package's shipped synthetic weights. */
  weightsPath?: string;
  /**
   * Habit file: loaded at start and saved periodically and on shutdown. null: an in-memory model that
   * starts empty and is never saved (the default for replays, so a replay never touches the live file).
   */
  habitsPath: string | null;
  /** Label for the data this run adds to the habits: `live` (serial) or `recorded` (replay). */
  habitSource: 'live' | 'recorded';
  /** Add the tracker package's simulated routine to the habits first (labelled synthetic). */
  seedHabits?: boolean;
  /** The experimental fall check, fed the same scans and every radar line; reset on relearn. */
  fallCheck?: FallCheck;
}

/** The tracker's config, built from the server's one config file (zones from `zones`, the rest from `tracker`). */
export function trackerConfigOf(config: Config): Partial<TrackerConfig> {
  // The contract's zone kinds include `exit`; the tracker only reads id, name and polygon from a zone.
  return { ...(config.tracker as Partial<TrackerConfig>), zones: config.zones as unknown as TrackerConfig['zones'] };
}

/**
 * `@wth/tracker` behind the server's `Tracker` seam: the PersonTracker, its habit model and the
 * predictor weights, plus the habit judgements the alert engine needs and the habit file's life cycle.
 */
export class TrackingStack implements Tracker {
  readonly tracker: PersonTracker;
  readonly habits: HabitModel;
  readonly fallCheck: FallCheck | undefined;
  private readonly log: Logger;
  private readonly habitsPath: string | null;
  private saveEnabled: boolean;
  private readonly zoneIds: Set<string>;
  private readonly placeRadiusMm: number;
  private layerCounts = { filter: 0, learned: 0 };
  /** One plain line saying which prediction layer is active and what its weights were trained on. */
  readonly predictionLine: string;

  constructor(opts: TrackingStackOptions) {
    this.log = opts.logger;
    this.fallCheck = opts.fallCheck;
    const cfg = trackerConfigOf(opts.config);
    this.habitsPath = opts.habitsPath;
    this.zoneIds = new Set(opts.config.zones.map((z) => z.id));

    // --- weights ---
    const weightsPath = opts.weightsPath ?? DEFAULT_WEIGHTS_PATH;
    const { weights, error } = loadWeightsFile(weightsPath);
    const probe = new PersonTracker({ config: cfg });
    this.placeRadiusMm = probe.config.habit_place_radius_mm;
    if (!probe.config.learned_enabled) {
      this.predictionLine = 'Prediction: motion filter only (the learned layer is switched off in config: tracker.learned_enabled = false).';
    } else if (!weights) {
      this.predictionLine = `Prediction: motion filter only (no learned weights could be loaded from ${weightsPath}: ${error ?? 'unknown error'}).`;
    } else {
      const m = weights.meta;
      this.predictionLine =
        `Prediction: learned layer active (the motion filter takes over when its inputs are outside the training range). ` +
        `Weights ${weightsPath} were trained on ${m.data_source} data: ${m.minutes_of_track} min of track, ${m.training_windows} windows, ${m.trained_at || 'date not recorded'}.` +
        (m.data_source === 'synthetic' ? ' (trained on synthetic data)' : '');
    }

    // --- habits ---
    let habits: HabitModel;
    this.saveEnabled = opts.habitsPath !== null;
    if (opts.habitsPath === null) {
      habits = new HabitModel(probe.config);
    } else {
      const loaded = loadHabitsFile(probe.config, opts.habitsPath);
      habits = loaded.model;
      if (loaded.error) {
        this.saveEnabled = false;
        this.log.error(`habits: cannot read ${opts.habitsPath} (${loaded.error}). Starting empty and NOT saving this run, so the file is left as it is.`);
      }
    }
    if (opts.seedHabits) {
      if (habits.toJSON().minutes.synthetic > 0) {
        this.log.info('habits: --seed-habits skipped, this model already holds synthetic data');
      } else {
        const c = opts.config.habits;
        const t0 = Date.now();
        seedSyntheticHabits(habits, cfg, { days: c.seedDays, cyclesPerDay: c.seedCyclesPerDay, seed: c.seedRandom });
        this.log.info(`habits: seeded from the tracker's simulated routine (${c.seedDays} days x ${c.seedCyclesPerDay} loops, seed ${c.seedRandom}) in ${((Date.now() - t0) / 1000).toFixed(1)} s. learned_from.source stays "synthetic".`);
      }
    }
    habits.setSource(opts.habitSource);
    this.habits = habits;
    this.tracker = new PersonTracker({ config: cfg, weights, habits });
  }

  onScan(scan: HubScanLine, nowMs: number): TrackerUpdate {
    this.fallCheck?.onScan(scan, nowMs);
    const u = this.tracker.onScan(scan, nowMs);
    const src = this.tracker.predictionSource;
    if (u.person?.present && src) this.layerCounts[src]++;
    return u as TrackerUpdate;
  }

  onRadar(radar: HubRadarLine, nowMs: number): TrackerUpdate {
    this.fallCheck?.onRadar(radar, nowMs);
    return {};
  }

  /** Relearn the tracker's room, and start the fall check again (it has no relearn of its own). */
  relearn(nowMs: number): TrackerUpdate {
    this.fallCheck?.reset();
    return this.tracker.relearn(nowMs) as TrackerUpdate;
  }

  currentHabits(): WithoutEnvelope<HabitsMessage> | null {
    return this.tracker.habitsFields();
  }

  /** The habit model's verdict, in the seam's words. */
  readonly unusualStay: UnusualStay = (placeId, stillSeconds): StayVerdict => {
    const v = this.habits.unusualStay(placeId, stillSeconds);
    return v === 'not_enough_history' ? v : v ? 'unusual' : 'usual';
  };

  /** The habit place at a position: the zone's place when the person is in a zone it knows, else the nearest discovered spot within the place radius. */
  readonly placeAt: PlaceAt = (x, y, zone): PlaceRef | null => {
    const places = this.habits.fields(null, null).places;
    if (zone !== null) {
      const zp = places.find((p) => p.id === zone);
      if (zp) return { id: zp.id, name: zp.name, usual_stay_s: zp.usual_stay_s };
    }
    let best: (typeof places)[number] | null = null;
    let bestD = Infinity;
    for (const p of places) {
      if (this.zoneIds.has(p.id)) continue;
      const d = Math.hypot(p.x_mm - x, p.y_mm - y);
      if (d <= this.placeRadiusMm && d < bestD) {
        best = p;
        bestD = d;
      }
    }
    return best ? { id: best.id, name: best.name, usual_stay_s: best.usual_stay_s } : null;
  };

  /** The real mix behind `learned_from` (the contract field holds one word; this says what is inside). */
  habitSplitLine(): string {
    const st: HabitState = this.habits.toJSON();
    const m = st.minutes;
    const f = this.habits.fields(null, null);
    const visits = f.places.reduce((a, p) => a + p.visits, 0);
    return `habits: learned_from.source = "${f.learned_from.source}" (status ${f.status}, ${f.places.length} places, ${visits} visits). ` +
      `Real split: synthetic ${m.synthetic.toFixed(1)} min, recorded ${m.recorded.toFixed(1)} min, live ${m.live.toFixed(1)} min.`;
  }

  /** Share of predicted paths per layer since the last call. */
  takeLayerLine(): string {
    const { filter, learned } = this.layerCounts;
    this.layerCounts = { filter: 0, learned: 0 };
    const n = filter + learned;
    return n === 0 ? 'prediction: no person tracked in this period' : `prediction: learned layer used for ${Math.round((100 * learned) / n)} % of ${n} paths, motion filter for the rest`;
  }

  get savesHabits(): boolean {
    return this.saveEnabled && this.habitsPath !== null;
  }

  /** Atomic write (temporary file, then rename). No-op for an in-memory model. */
  saveHabits(): void {
    if (!this.saveEnabled || this.habitsPath === null) return;
    try {
      saveHabitsFile(this.habits, this.habitsPath);
    } catch (e) {
      this.log.error(`habits: save to ${this.habitsPath} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
