import { freshnessScale } from './mode';
import type { AppState, Received } from './store';

/**
 * When does a message stop counting as live? The server sends at a known rate (docs/contract.md);
 * if a type goes quiet for much longer than that, its panel must stop showing the old value as if
 * it were current.
 */
export const STALE_AFTER_MS = {
  /** ~6 per second */
  person: 1500,
  /** ~4 per second */
  vitals: 1500,
  /** once per second */
  health: 3500,
  /** once per second */
  doors: 3500,
  /** once per second while not normal; when normal it is only sent on change */
  alertActive: 3500,
} as const;

/** A radar reading older than this (age_ms plus time since it arrived) is not shown as a number. */
export const VITALS_MAX_AGE_MS = 3000;

/** The vitals age limit in force now: doubled on the family link (see mode.ts). */
export function vitalsMaxAgeMs(): number {
  return VITALS_MAX_AGE_MS * freshnessScale();
}

export function isOpen(s: AppState): boolean {
  return s.conn.status === 'open';
}

/** Fresh = connected and arrived within `maxAgeMs` (times the family-link scale, 1 on the laptop). */
export function fresh<T>(r: Received<T> | null, s: AppState, now: number, maxAgeMs: number): r is Received<T> {
  return r !== null && isOpen(s) && now - r.at <= maxAgeMs * freshnessScale();
}

export type AlertView =
  | { kind: 'no-data'; why: 'disconnected' | 'never' | 'stale' }
  | { kind: 'live'; received: NonNullable<AppState['alert']> };

/**
 * Is the alert panel allowed to show the alert as current? A non-normal alert repeats every
 * second, so silence means the data is stale. A normal alert is only sent on change, so it stays
 * valid while the connection is up. With no alert at all (e.g. `serve` mode before the alert engine
 * exists) the panel must say "no data", never "normal".
 */
export function alertView(s: AppState, now: number): AlertView {
  if (!isOpen(s)) return { kind: 'no-data', why: 'disconnected' };
  const a = s.alert;
  if (a === null) return { kind: 'no-data', why: 'never' };
  if (a.msg.level !== 'normal' && now - a.at > STALE_AFTER_MS.alertActive * freshnessScale()) return { kind: 'no-data', why: 'stale' };
  return { kind: 'live', received: a };
}

export type SensorState = 'online' | 'offline' | 'unpaired' | 'unknown';

/** Each sensor as the strip shows it. Unknown when health is missing or stale. */
export function sensors(s: AppState, now: number): { hub: SensorState; lidar: SensorState; radar: SensorState } {
  if (!fresh(s.health, s, now, STALE_AFTER_MS.health)) return { hub: 'unknown', lidar: 'unknown', radar: 'unknown' };
  const h = s.health.msg;
  if (h.hub === 'offline') return { hub: 'offline', lidar: 'unknown', radar: 'unknown' };
  return { hub: h.hub, lidar: h.lidar, radar: h.radar };
}
