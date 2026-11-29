/**
 * Local copies of the shapes in docs/contract.md that this package reads or produces.
 * They MUST match docs/contract.md (sections A and B). The package keeps its own copies so its core
 * has no runtime dependency; test/contract-conformance.test.ts checks real outputs against the
 * `@wth/contract` schemas, so any drift fails a test.
 */

/** `[x, y]` mm, device frame: +y out of the front, +x to the right, seen from above. */
export type Point = [number, number];

/** Contract A `scan` line (only the fields the tracker uses). */
export interface ScanLine {
  t?: 'scan';
  /** Hub uptime ms (the hub stamps the end of a revolution: firmware/hub-s3 scan_assembler.h). */
  ms: number;
  /** 720 integers, index i = LiDAR angle i * 0.5 deg, 0 = no return. */
  mm: readonly number[];
}

export interface Zone {
  id: string;
  name: string;
  kind: 'rest' | 'other';
  polygon: Point[];
}

/** Contract B `room` without `type` and `ts`. */
export interface RoomFields {
  status: 'learning' | 'ready';
  outline: Point[];
  zones: Zone[];
}

/** Contract B `person` without `type` and `ts`. */
export interface PersonFields {
  present: boolean;
  x_mm: number | null;
  y_mm: number | null;
  bearing_deg: number | null;
  distance_mm: number | null;
  speed_mms: number | null;
  heading_deg: number | null;
  still_s: number | null;
  zone: string | null;
  predicted_path: Point[] | null;
}

export interface HabitPlace {
  id: string;
  name: string | null;
  x_mm: number;
  y_mm: number;
  visits: number;
  usual_stay_s: number;
}

export type HabitSource = 'synthetic' | 'recorded' | 'live';

/** Contract B `habits` without `type` and `ts`. */
export interface HabitsFields {
  status: 'learning' | 'ready';
  places: HabitPlace[];
  likely_next: { place_id: string; probability: number } | null;
  learned_from: { source: HabitSource; minutes: number };
}

export const SCAN_BINS = 720;
export const BIN_DEG = 0.5;
/** Prediction horizons fixed by the contract: 4 points, one every 0.5 s. */
export const HORIZONS_S = [0.5, 1.0, 1.5, 2.0] as const;
