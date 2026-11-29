/** Constants fixed by docs/contract.md. */

/** WebSocket port the server listens on (sections B and C). */
export const WS_PORT = 8787;

/** Number of bins in one LiDAR `scan` line (section A). */
export const SCAN_BIN_COUNT = 720;

/** Angle between neighbouring scan bins, degrees: bin `i` is at LiDAR angle `i * SCAN_BIN_DEG`. */
export const SCAN_BIN_DEG = 0.5;

/** Approximate send rates, per second, from section B. */
export const SERVER_RATES_HZ = {
  person: 6,
  vitals: 4,
  health: 1,
  /** `alert` is sent on every change, and at this rate while the level is not `normal`. */
  alertWhileActive: 1,
} as const;

/** `person.predicted_path` has this many points: one every 0.5 s over the next 2 s. */
export const PREDICTED_PATH_POINTS = 4;
export const PREDICTED_PATH_STEP_S = 0.5;

/** `alert.history` keeps at most this many level changes, newest first. */
export const ALERT_HISTORY_MAX = 20;

/** `habits` is sent on connect and when it changes, at most once per this many ms. */
export const HABITS_MIN_INTERVAL_MS = 5000;

/** Door node ids run 1 to 8 (hub `door` lines, hub `status.doors`, server `doors`). */
export const DOOR_ID_MIN = 1;
export const DOOR_ID_MAX = 8;

/** A door node not heard for this long is `online: false` in the `doors` message. */
export const DOOR_OFFLINE_AFTER_MS = 5000;
