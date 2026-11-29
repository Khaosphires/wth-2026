/**
 * Every tunable of the tracker, with its default. `config.default.json` holds the same values
 * (a test checks they match); the README explains each one and the bench tuning order.
 * All distances mm, times ms unless the name says otherwise.
 */
import type { Zone } from './types.js';

export interface TrackerConfig {
  // --- LiDAR mounting and sensor ---
  /** Bearing (contract frame) of LiDAR angle 0. Set at installation. */
  lidar_zero_offset_deg: number;
  /** True if LiDAR angles grow clockwise seen from above (the X3 datasheet says they do). */
  lidar_clockwise: boolean;
  lidar_min_range_mm: number;
  lidar_max_range_mm: number;
  /** Range noise model: sigma = near_mm below near_limit_mm, else far_frac * range. */
  range_sigma_near_mm: number;
  range_sigma_near_limit_mm: number;
  range_sigma_far_frac: number;
  /** How long before `ms` the middle of a revolution was (the hub stamps the END of a revolution). */
  scan_time_lag_ms: number;

  // --- Room learning ---
  learn_seconds: number;
  learn_min_scans: number;
  /** A bin needs this many returns during learning to get a background; else it is "open". */
  learn_min_returns_per_bin: number;
  /** Background of bin i = nearest background among bins i-k..i+k (stops edge flicker). */
  background_neighbour_bins: number;

  // --- Foreground and clustering ---
  /** A return is foreground if it is nearer than background - (floor + k * sigma(background)). */
  fg_margin_floor_mm: number;
  fg_margin_sigma_k: number;
  cluster_max_bin_gap: number;
  cluster_join_mm: number;
  cluster_min_points: number;
  cluster_min_width_mm: number;
  cluster_max_width_mm: number;
  /** The LiDAR sees the front of the torso; push the centroid this far back along the ray. */
  surface_to_centre_mm: number;

  // --- Association and presence ---
  gate_mm: number;
  confirm_hits: number;
  tentative_max_misses: number;
  absent_after_ms: number;
  /** A gap between scans longer than this (or a hub clock going backwards) restarts the track. */
  max_dt_ms: number;

  // --- Kalman filter ---
  /** White-noise acceleration, q = sigma^2 * 1 s (continuous model). */
  kf_accel_sigma_mms2: number;
  kf_meas_sigma_mm: number;
  kf_meas_sigma_range_frac: number;
  kf_init_speed_sigma_mms: number;

  // --- Motion outputs ---
  heading_min_speed_mms: number;
  still_radius_mm: number;

  // --- Prediction ---
  learned_enabled: boolean;
  /** Seconds of track history the learned model needs before it is used. */
  learned_history_s: number;
  /** Input range check: a feature may exceed the training min/max by this fraction of its span. */
  learned_range_slack: number;

  // --- Habits ---
  /** still_s above this counts as a stop ("visit") for the habit model. */
  habit_stop_min_s: number;
  /** Stops within this distance of a place merge into it. */
  habit_place_radius_mm: number;
  /** Habits are "ready" after this many completed visits in total... */
  habit_ready_min_visits: number;
  /** ...spread over at least this many distinct places. */
  habit_ready_min_places: number;
  /** A transition is shown only with at least this many observations from the place. */
  habit_next_min_count: number;
  /** Additive (Laplace) smoothing for transition probabilities. */
  habit_next_smoothing: number;
  /** unusualStay needs at least this many past visits to the place. */
  habit_unusual_min_visits: number;
  /** "Unusually long for them" = above this percentile of their own past stays there. */
  habit_unusual_percentile: number;
  /** Where the habit model is saved and loaded (relative to the server's working directory). */
  habit_model_path: string;

  /** Zones from the room set-up; zone lookup is point-in-polygon, first match wins. */
  zones: Zone[];
}

export const DEFAULT_CONFIG: TrackerConfig = {
  lidar_zero_offset_deg: 0,
  lidar_clockwise: true,
  lidar_min_range_mm: 120,
  lidar_max_range_mm: 8000,
  range_sigma_near_mm: 20,
  range_sigma_near_limit_mm: 1000,
  range_sigma_far_frac: 0.01,
  scan_time_lag_ms: 83,

  learn_seconds: 10,
  learn_min_scans: 30,
  learn_min_returns_per_bin: 3,
  background_neighbour_bins: 1,

  fg_margin_floor_mm: 100,
  fg_margin_sigma_k: 4,
  cluster_max_bin_gap: 4,
  cluster_join_mm: 200,
  cluster_min_points: 3,
  cluster_min_width_mm: 100,
  cluster_max_width_mm: 800,
  surface_to_centre_mm: 120,

  gate_mm: 800,
  confirm_hits: 3,
  tentative_max_misses: 1,
  absent_after_ms: 1500,
  max_dt_ms: 2000,

  kf_accel_sigma_mms2: 1500,
  kf_meas_sigma_mm: 60,
  kf_meas_sigma_range_frac: 0.01,
  kf_init_speed_sigma_mms: 1000,

  heading_min_speed_mms: 150,
  still_radius_mm: 250,

  learned_enabled: true,
  learned_history_s: 2,
  learned_range_slack: 0.05,

  habit_stop_min_s: 10,
  habit_place_radius_mm: 600,
  habit_ready_min_visits: 10,
  habit_ready_min_places: 2,
  habit_next_min_count: 3,
  habit_next_smoothing: 1,
  habit_unusual_min_visits: 5,
  habit_unusual_percentile: 90,
  habit_model_path: 'data/habits.json',

  zones: [],
};

/** Merge a partial config over the defaults and reject values that cannot work. */
export function resolveConfig(partial: Partial<TrackerConfig> = {}): TrackerConfig {
  const cfg: TrackerConfig = { ...DEFAULT_CONFIG, ...partial, zones: partial.zones ?? DEFAULT_CONFIG.zones };
  const positive: (keyof TrackerConfig)[] = [
    'lidar_max_range_mm', 'learn_seconds', 'learn_min_scans', 'cluster_min_points', 'cluster_max_width_mm',
    'gate_mm', 'confirm_hits', 'absent_after_ms', 'max_dt_ms', 'kf_accel_sigma_mms2', 'kf_meas_sigma_mm',
    'still_radius_mm', 'habit_place_radius_mm', 'habit_stop_min_s',
  ];
  for (const k of positive) {
    const v = cfg[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new Error(`tracker config: ${String(k)} must be a positive number, got ${String(v)}`);
    }
  }
  if (cfg.habit_unusual_percentile <= 0 || cfg.habit_unusual_percentile >= 100) {
    throw new Error('tracker config: habit_unusual_percentile must be between 0 and 100');
  }
  return cfg;
}
