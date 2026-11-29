import type { AlertLevel, AlertMsg, AlertReason } from '../connection/messages';
import { toClient } from '../state/store';

/** A short tag for the cause. The full words always come from the server's `message`, shown as given. */
export const REASON_TAG: Record<AlertReason, string> = {
  still_too_long: 'Still for a long time',
  sensor_offline: 'Sensor offline',
  // Experimental fall check: never state a fall as a certainty (docs/contract.md).
  possible_fall: 'Fall check',
  fall: 'Fall check',
};

export const LEVEL_WORD: Record<AlertLevel, string> = {
  normal: 'No alert',
  warning: 'Warning',
  emergency: 'Emergency',
};

export interface Countdown {
  /** ms left until the warning becomes an emergency by itself (never negative). */
  remainingMs: number;
  /** 0..1, how much of the warning time is left. */
  fraction: number;
  /** True once the escalation time has passed but the server still says warning. */
  due: boolean;
}

/** Countdown to escalation, in laptop time, corrected for the server clock. Null when not counting down. */
export function countdownOf(a: AlertMsg, offsetMs: number | null, now: number): Countdown | null {
  if (a.level !== 'warning' || a.escalates_at_ts === null) return null;
  const end = toClient(a.escalates_at_ts, offsetMs);
  const start = a.since_ts === null ? null : toClient(a.since_ts, offsetMs);
  const remaining = end - now;
  const total = start === null ? null : end - start;
  const fraction = total !== null && total > 0 ? Math.min(1, Math.max(0, remaining / total)) : remaining > 0 ? 1 : 0;
  return { remainingMs: Math.max(0, remaining), fraction, due: remaining <= 0 };
}
