/**
 * Runtime schemas and types for every message in docs/contract.md.
 *
 * Rules that apply to all of them (from the document):
 * - JSON, UTF-8. Distances in millimetres, angles in degrees, times in milliseconds.
 * - Missing data is `null`, never `0`. A field that may be missing is `.nullable()` and still REQUIRED as a key.
 *
 * Coordinate convention (the document): the device is the origin. `+y` points out of the front of
 * the device (the way the radar faces at rest), `+x` to the device's right, seen from above.
 * A bearing of 0 degrees is straight ahead; positive is clockwise seen from above; range -180 to +180.
 * So `bearing_deg = atan2(x_mm, y_mm)` in degrees.
 *
 * Unknown extra keys are dropped by the parsers (forward compatible); wrong types, missing keys and
 * out-of-enum values are rejected.
 */
import { z } from 'zod';
import { ALERT_HISTORY_MAX, DOOR_ID_MAX, DOOR_ID_MIN, PREDICTED_PATH_POINTS, SCAN_BIN_COUNT } from './constants.js';

const nonNegInt = z.number().int().nonnegative();
const nonNegNumber = z.number().nonnegative();
/** A door node id, 1 to 8. */
const doorId = z.number().int().min(DOOR_ID_MIN).max(DOOR_ID_MAX);

/** Radar occupancy, used by hub `radar` lines and by `vitals`. */
export const OccupancySchema = z.enum(['occupied', 'vacant', 'unknown']);
export type Occupancy = z.infer<typeof OccupancySchema>;

// ---------------------------------------------------------------------------------------------
// A. Hub -> server (USB serial, one JSON object per line)
// ---------------------------------------------------------------------------------------------

/** Once per LiDAR revolution. `mm[i]` is the distance at LiDAR angle `i * 0.5` degrees; `0` = no return. */
export const HubScanLineSchema = z.object({
  t: z.literal('scan'),
  /** Hub uptime, ms. */
  ms: nonNegInt,
  mm: z.array(nonNegInt).length(SCAN_BIN_COUNT),
});

/** Each radar frame received (about 4 per second). */
export const HubRadarLineSchema = z.object({
  t: z.literal('radar'),
  ms: nonNegInt,
  node: z.number().int(),
  occ: OccupancySchema,
  /** Beats per minute, or null. */
  heart: z.number().nullable(),
  /** Breaths per minute, or null. */
  breath: z.number().nullable(),
  /** Distance to the radar's target, mm, or null. */
  dist_mm: z.number().nullable(),
  /** The radar's own target position, mm, in the device coordinates above, or null. */
  tx_mm: z.number().nullable(),
  ty_mm: z.number().nullable(),
  /** Number of targets the radar reports. */
  targets: nonNegInt,
  /**
   * The radar's motion value for its target, as the radar firmware reports it (units NOT verified),
   * or null. A line WITHOUT `motion` (hub firmware 0.1.0 predates it) is accepted and read as null:
   * "no reading", which is what it means. A `motion` that is present but not a number or null is rejected.
   */
  motion: z.number().nullable().default(null),
  /**
   * Why the radar node does or does not accept a person (hub firmware 0.2.1 and later): the 2-bit
   * reason code in bits 6 and 7 of the node's telemetry state byte. 0 occupied on a fresh in-zone
   * report, 1 occupied through the hold, 2 not occupied because breathing is missing, 3 not occupied
   * for another reason (position, or the confirmation still running). A diagnostic for bench captures,
   * not a reading. OPTIONAL: a line WITHOUT `why` (hub firmware 0.2.0 and earlier) is accepted and the
   * field stays `undefined`, which means "the hub did not report one" and is NOT code 0. It is optional,
   * not nullable-with-default like `motion`, so that code which builds a `HubRadarLine` by hand keeps
   * compiling. A `why` that is present but not an integer from 0 to 3 (including null) is rejected.
   */
  why: z.number().int().min(0).max(3).optional(),
  /** Radar frame counter. */
  frames: nonNegInt,
});

/** One door node as the hub reports it inside `status`. */
export const HubStatusDoorSchema = z.object({
  id: doorId,
  /** Milliseconds since this node was last heard. */
  age_ms: nonNegNumber,
  /** True while something is in front of its sensor. */
  blocked: z.boolean(),
});
export type HubStatusDoor = z.infer<typeof HubStatusDoorSchema>;

/** Each time someone crosses a door sensor. The sensor only knows that someone crossed, not which way. */
export const HubDoorLineSchema = z.object({
  t: z.literal('door'),
  ms: nonNegInt,
  /** The door node's id, 1 to 8. */
  door: doorId,
  /** That node's running count since it started. */
  crossings: nonNegInt,
});

/** Once per second, always. */
export const HubStatusLineSchema = z.object({
  t: z.literal('status'),
  ms: nonNegInt,
  /** True if a valid scan arrived in the last 2 s. */
  lidar: z.boolean(),
  lidar_hz: z.number().nullable(),
  lidar_baud: z.number().nullable(),
  radar_paired: z.boolean(),
  /** Milliseconds since the last radar frame, or null if none yet. */
  radar_age_ms: nonNegInt.nullable(),
  /**
   * Every door node paired with this hub (empty if none). REQUIRED from hub firmware 0.2.0.
   * A line WITHOUT `doors` (firmware 0.1.0 predates door sensors) is accepted and read as an empty
   * list: that hub has no door nodes, which is exactly what it means. A `doors` that is present but
   * not an array of the right objects is rejected.
   */
  doors: z.array(HubStatusDoorSchema).default([]),
  /** Hub firmware version. */
  fw: z.string(),
});

export const HubLineSchema = z.discriminatedUnion('t', [
  HubScanLineSchema,
  HubRadarLineSchema,
  HubStatusLineSchema,
  HubDoorLineSchema,
]);

export type HubScanLine = z.infer<typeof HubScanLineSchema>;
export type HubRadarLine = z.infer<typeof HubRadarLineSchema>;
export type HubDoorLine = z.infer<typeof HubDoorLineSchema>;
export type HubStatusLine = z.infer<typeof HubStatusLineSchema>;
export type HubLine = z.infer<typeof HubLineSchema>;

// ---------------------------------------------------------------------------------------------
// B. Server -> web app (every message has `type` and `ts`, server clock, Unix ms)
// ---------------------------------------------------------------------------------------------

/** `[x, y]` in mm, device coordinates (see the top of this file). */
export const PointSchema = z.tuple([z.number(), z.number()]);
export type Point = z.infer<typeof PointSchema>;

const ts = nonNegInt;

export const ZoneSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  /** `rest` (a bed or low chair), `exit` (a doorway) or `other`. */
  kind: z.enum(['rest', 'exit', 'other']),
  /** `[x, y]` points in mm. */
  polygon: z.array(PointSchema),
});
export type Zone = z.infer<typeof ZoneSchema>;

/** On connect and when the learned room changes. */
export const RoomMessageSchema = z.object({
  type: z.literal('room'),
  ts,
  status: z.enum(['learning', 'ready']),
  /** The walls and furniture the LiDAR sees, `[x, y]` mm, in scan order. */
  outline: z.array(PointSchema),
  zones: z.array(ZoneSchema),
});

/** About 6 per second. When `present` is false every other field is null. */
export const PersonMessageSchema = z.object({
  type: z.literal('person'),
  ts,
  present: z.boolean(),
  x_mm: z.number().nullable(),
  y_mm: z.number().nullable(),
  /** The angle the radar would turn to: 0 = straight ahead, clockwise positive, -180..180. */
  bearing_deg: z.number().min(-180).max(180).nullable(),
  distance_mm: nonNegNumber.nullable(),
  speed_mms: nonNegNumber.nullable(),
  /** Direction of travel, same angle convention as `bearing_deg`; null when not present or not moving. */
  heading_deg: z.number().min(-180).max(180).nullable(),
  /** Seconds without movement, or null. */
  still_s: nonNegNumber.nullable(),
  /** Id of the zone the person is in, or null. */
  zone: z.string().nullable(),
  /**
   * Where the model expects the person over the next 2 s: 4 `[x, y]` points in mm, one every 0.5 s
   * (a still person's points sit at the current position). Null exactly when `present` is false.
   */
  predicted_path: z.array(PointSchema).length(PREDICTED_PATH_POINTS).nullable(),
});

/** About 4 per second. Readings for display; they never raise an alert by themselves. */
export const VitalsMessageSchema = z.object({
  type: z.literal('vitals'),
  ts,
  occupancy: OccupancySchema,
  heart_bpm: z.number().nullable(),
  breath_rpm: z.number().nullable(),
  distance_mm: z.number().nullable(),
  /** Milliseconds since the radar's last frame, or null if none yet. */
  age_ms: nonNegInt.nullable(),
});

/**
 * Why an alert is up. `possible_fall` is only ever a warning, `fall` only ever an emergency (see
 * `serverInvariantViolations`). The fall check is experimental: its words stay at "check on them".
 */
export const AlertReasonSchema = z.enum(['still_too_long', 'sensor_offline', 'possible_fall', 'fall']);
export type AlertReason = z.infer<typeof AlertReasonSchema>;

/** One level change in the alert history (including the return to normal). */
export const AlertHistoryEntrySchema = z.object({
  ts,
  level: z.enum(['normal', 'warning', 'emergency']),
  reason: AlertReasonSchema.nullable(),
  message: z.string(),
});
export type AlertHistoryEntry = z.infer<typeof AlertHistoryEntrySchema>;

/**
 * On every change, and once per second while not `normal`. Alerts are automatic: no client message
 * acknowledges or dismisses one. A warning becomes an emergency by itself at `escalates_at_ts` if its
 * cause is still there; any alert returns to normal by itself when the cause clears. The one switch is
 * the laptop's demo pause (`set_still_alerts`), which stops `still_too_long` only.
 */
export const AlertMessageSchema = z.object({
  type: z.literal('alert'),
  ts,
  level: z.enum(['normal', 'warning', 'emergency']),
  reason: AlertReasonSchema.nullable(),
  /** Plain words for the panel. */
  message: z.string(),
  /** `[x, y]` mm where the concern is (last seen, or where they stand still); null when normal or not tied to a place. */
  location: PointSchema.nullable(),
  since_ts: ts.nullable(),
  /** When a warning will become an emergency by itself; null when normal or already an emergency. */
  escalates_at_ts: ts.nullable(),
  /** The last 20 level changes, newest first. */
  history: z.array(AlertHistoryEntrySchema).max(ALERT_HISTORY_MAX),
  /**
   * True while the laptop's demo switch pauses `still_too_long` (falls, possible falls and sensor
   * offline still alert). A message WITHOUT it (an older sender) is accepted and read as false.
   */
  still_alerts_paused: z.boolean().default(false),
});

/** A spot where this person tends to stop. `name` is null for a spot the model found by itself. */
export const HabitPlaceSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullable(),
  x_mm: z.number(),
  y_mm: z.number(),
  /** How many times they have been seen stopping here. */
  visits: nonNegInt,
  /** Typical time they stay, seconds. */
  usual_stay_s: nonNegNumber,
});
export type HabitPlace = z.infer<typeof HabitPlaceSchema>;

/**
 * What the AI has learned about this one person: their usual places and where they tend to go next.
 * On connect and when it changes, at most once every 5 s. `learned_from` must be shown wherever
 * habits are shown, so habits learned from simulated data are never presented as real.
 */
export const HabitsMessageSchema = z.object({
  type: z.literal('habits'),
  ts,
  status: z.enum(['learning', 'ready']),
  places: z.array(HabitPlaceSchema),
  /** Where they usually go next from where they are now, or null. */
  likely_next: z.object({ place_id: z.string().min(1), probability: z.number().min(0).max(1) }).nullable(),
  learned_from: z.object({
    source: z.enum(['synthetic', 'recorded', 'live']),
    /** Minutes of data the habits were learned from. */
    minutes: nonNegNumber,
  }),
});

export const DoorSchema = z.object({
  id: doorId,
  /** From the server's config (for example "Bedroom door"), or null. */
  name: z.string().nullable(),
  /** False when the node has not been heard for 5 s, is missing from the hub's list, or the hub is offline. */
  online: z.boolean(),
  /** True while something is in front of its sensor (false when offline: nothing is known). */
  blocked: z.boolean(),
  /** The node's running crossing count, from the hub. */
  crossings: nonNegInt,
  /** Server clock of the last crossing; null until the first crossing since the server started. */
  last_crossing_ts: ts.nullable(),
});
export type Door = z.infer<typeof DoorSchema>;

/**
 * On connect, on every crossing, and once per second. A door sensor reports that SOMEONE CROSSED the
 * doorway; it does not know which way, so nothing may say "entered" or "left" on its strength.
 * A door sensor going offline shows here; it does not raise an alert. Empty when none is paired.
 */
export const DoorsMessageSchema = z.object({
  type: z.literal('doors'),
  ts,
  doors: z.array(DoorSchema),
});

/** Once per second. */
export const HealthMessageSchema = z.object({
  type: z.literal('health'),
  ts,
  hub: z.enum(['online', 'offline']),
  lidar: z.enum(['online', 'offline']),
  radar: z.enum(['online', 'offline', 'unpaired']),
  source: z.enum(['serial', 'replay', 'mock']),
});

export const ServerMessageSchema = z.discriminatedUnion('type', [
  RoomMessageSchema,
  PersonMessageSchema,
  VitalsMessageSchema,
  AlertMessageSchema,
  HabitsMessageSchema,
  DoorsMessageSchema,
  HealthMessageSchema,
]);

export type RoomMessage = z.infer<typeof RoomMessageSchema>;
export type PersonMessage = z.infer<typeof PersonMessageSchema>;
export type VitalsMessage = z.infer<typeof VitalsMessageSchema>;
export type AlertMessage = z.infer<typeof AlertMessageSchema>;
export type HabitsMessage = z.infer<typeof HabitsMessageSchema>;
export type DoorsMessage = z.infer<typeof DoorsMessageSchema>;
export type HealthMessage = z.infer<typeof HealthMessageSchema>;
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
export type ServerMessageType = ServerMessage['type'];

// ---------------------------------------------------------------------------------------------
// C. Web app -> server
// ---------------------------------------------------------------------------------------------

/** Forget the learned room and learn it again (the room must be empty). There is no acknowledge message. */
export const RelearnMessageSchema = z.object({ type: z.literal('relearn') });

/**
 * The laptop's demo switch: pause (or resume) the `still_too_long` alert, for booth demos where someone
 * sits still. Falls, possible falls and sensor offline still alert. In memory only; the server starts unpaused.
 */
export const SetStillAlertsMessageSchema = z.object({ type: z.literal('set_still_alerts'), paused: z.boolean() });

export const ClientMessageSchema = z.discriminatedUnion('type', [RelearnMessageSchema, SetStillAlertsMessageSchema]);

export type RelearnMessage = z.infer<typeof RelearnMessageSchema>;
export type SetStillAlertsMessage = z.infer<typeof SetStillAlertsMessageSchema>;
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
