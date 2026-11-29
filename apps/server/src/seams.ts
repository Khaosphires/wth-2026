import type { AlertMessage, HabitsMessage, HealthMessage, HubRadarLine, HubScanLine, PersonMessage, RoomMessage } from '@wth/contract';

/**
 * The seams between the HubBridge (serve mode) and the tracking and alert logic.
 * - `Tracker`: implemented by `TrackingStack` (src/tracking/stack.ts) around `@wth/tracker`.
 * - `AlertEngine`: implemented by `RuleAlertEngine` (src/alert/engine.ts).
 * The mock bypasses both: it produces finished `person` and `alert` messages from its script.
 */

/** Everything but `type` and `ts`, which the HubBridge stamps. */
export type WithoutEnvelope<T extends { type: string; ts: number }> = Omit<T, 'type' | 'ts'>;

export interface TrackerUpdate {
  room?: WithoutEnvelope<RoomMessage>;
  /** Absent while the room is learning: the tracker cannot tell yet, so it says nothing. */
  person?: WithoutEnvelope<PersonMessage>;
  /** Only when it changed, at most every 5 s of hub time (the bridge also holds it to 5 s of server time). */
  habits?: WithoutEnvelope<HabitsMessage>;
}

/** LiDAR scans in; learned room, person position and habits out. */
export interface Tracker {
  onScan(scan: HubScanLine, nowMs: number): TrackerUpdate;
  /**
   * Optional. Every hub `radar` line, `motion` included (null from a 0.1.0 hub), for a fall detector
   * that wants to see the radar's sudden movements. Not called if the tracker does not define it.
   */
  onRadar?(radar: HubRadarLine, nowMs: number): TrackerUpdate;
  /** Forget the room and learn it again. Returns the new room state, if it changed. */
  relearn(nowMs: number): TrackerUpdate;
  /** Optional. The current habits, sent once at start so a client has them on connect. */
  currentHabits?(): WithoutEnvelope<HabitsMessage> | null;
}

/**
 * The habit model's verdict on one stay (contract: warnings follow the person's habits).
 * - `unusual`: unusually long for this person in that place, so warn.
 * - `usual`: within what is normal for them there, so do not warn.
 * - `not_enough_history`: the habits cannot judge this place yet, so use the fixed fallback limit.
 */
export type StayVerdict = 'unusual' | 'usual' | 'not_enough_history';

/** `placeId` is an id from `habits.places`; `stillSeconds` is how long the person has been still there. */
export type UnusualStay = (placeId: string, stillSeconds: number) => StayVerdict;

/** A habit place, as the alert message needs it. */
export interface PlaceRef {
  id: string;
  name: string | null;
  /** Median stay there, seconds, or null if unknown. */
  usual_stay_s: number | null;
}

/** The habit place at a position (the zone's place if `zone` is a known place, else the nearest discovered spot), or null. */
export type PlaceAt = (x: number, y: number, zone: string | null) => PlaceRef | null;

/**
 * What a fall detector currently concludes (the fall check is experimental; the detector itself is
 * not part of this package). `location` is where the person was last seen, `message` the plain words
 * for the panel; it must stay at "check on them" and never present a fall as certain.
 */
export interface FallSignal {
  state: 'none' | 'possible_fall' | 'fall';
  location: [number, number] | null;
  message: string;
}

/** Everything the alert engine is given on each update. Vitals are deliberately not an input. */
export interface AlertInput {
  nowMs: number;
  /** (a) The latest person message, or null if there is none yet. */
  person: PersonMessage | null;
  /** The room's status. `learning` (or null: no room yet) means the person cannot be seen: unknown, not empty. */
  roomStatus: 'learning' | 'ready' | null;
  /** (b) Sensor health: hub, LiDAR and radar. (Door sensors are deliberately not an input: a door going offline never raises an alert.) */
  health: HealthMessage;
  /** (c) The habit model's judgement of a stay. */
  unusualStay: UnusualStay;
  /** The habit place at the person's position (for `unusualStay` and the message). Absent: no habit places. */
  placeAt?: PlaceAt;
  /**
   * The fixed fallback limit in seconds (`stillnessWarnS` in config.json, T1): used when `unusualStay`
   * answers `not_enough_history`, never inside a rest zone. The alert `message` says which rule applied.
   */
  fallbackLimitS: number;
  /** Seconds a warning lasts before it becomes an emergency by itself (T2, `escalationS`). */
  escalationS: number;
  /** Optional: the fall detector's current signal. Absent until a detector is wired in. */
  fall?: FallSignal;
}

/**
 * Person, health and the habit judgement in; the alert state out. Owns the timers and the `history`.
 * Returns a message on every change and once a second while not normal, else undefined.
 * Alerts are fully automatic: there is no acknowledge and no dismiss. The only client influence is the
 * laptop's demo switch, which pauses `still_too_long` and nothing else.
 */
export interface AlertEngine {
  update(input: AlertInput): WithoutEnvelope<AlertMessage> | undefined;
  /** The laptop's demo switch: pause or resume `still_too_long` only. Optional; an engine without it ignores the switch. */
  setStillAlertsPaused?(paused: boolean, nowMs: number): void;
}
