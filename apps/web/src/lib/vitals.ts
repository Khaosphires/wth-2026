import { STALE_AFTER_MS, fresh, vitalsMaxAgeMs, sensors } from '../state/freshness';
import type { AppState } from '../state/store';
import { duration } from './format';

/** The radar reads breathing and heart rate up to about this far in front of it (PROJECT.md). */
export const VITALS_RANGE_MM = 1500;

export type VitalsState = 'live' | 'waiting' | 'vacant' | 'unsure' | 'quiet' | 'offline' | 'unpaired' | 'nodata' | 'disconnected';

export interface VitalsView {
  state: VitalsState;
  /** Short words for a badge. */
  badge: string;
  /** One plain sentence explaining the state (empty when live). */
  explain: string;
  heart: number | null;
  breath: number | null;
  distanceMm: number | null;
  /** How old the radar's last frame is right now, ms, or null when none. */
  frameAgeMs: number | null;
}

/**
 * Everything the vital cards need, decided in one place so both cards always agree. Numbers are
 * only given while the radar frame is fresh; otherwise they are null and the card says why.
 */
export function vitalsView(s: AppState, now: number): VitalsView {
  const sens = sensors(s, now);
  const vFresh = fresh(s.vitals, s, now, STALE_AFTER_MS.vitals);
  const v = vFresh ? s.vitals!.msg : null;
  const frameAgeMs = v && v.age_ms !== null ? v.age_ms + (now - s.vitals!.at) : null;
  const quiet = frameAgeMs !== null && frameAgeMs > vitalsMaxAgeMs();
  const usable = v !== null && frameAgeMs !== null && !quiet;
  const heart = usable && Number.isFinite(v.heart_bpm) ? v.heart_bpm : null;
  const breath = usable && Number.isFinite(v.breath_rpm) ? v.breath_rpm : null;
  const distanceMm = usable ? v.distance_mm : null;

  const base = { heart, breath, distanceMm, frameAgeMs };
  if (s.conn.status !== 'open')
    return { ...base, state: 'disconnected', badge: 'Not live', explain: 'The screen is disconnected from the monitor.' };
  if (sens.radar === 'offline')
    return { ...base, state: 'offline', badge: 'Radar offline', explain: 'The radar is not sending anything, so there are no readings.' };
  if (sens.radar === 'unpaired')
    return { ...base, state: 'unpaired', badge: 'Radar not paired', explain: 'The radar module is not paired with the ESP32 hub yet.' };
  if (!v) return { ...base, state: 'nodata', badge: 'No data', explain: 'The monitor is not sending radar readings.' };
  if (v.age_ms === null)
    return { ...base, state: 'quiet', badge: 'Waiting for radar', explain: 'No radar frame has arrived yet.' };
  if (quiet)
    return { ...base, state: 'quiet', badge: 'Radar quiet', explain: `No radar frame for ${duration(frameAgeMs!)}. Old readings are hidden.` };
  if (v.occupancy === 'vacant')
    return {
      ...base,
      state: 'vacant',
      badge: 'Nobody in range',
      explain: 'Nobody breathing within about 1.5 m of the radar. The room may not be empty.',
    };
  if (v.occupancy === 'unknown')
    return { ...base, state: 'unsure', badge: 'Not sure', explain: 'The radar cannot yet tell whether someone is in range.' };
  if (heart === null && breath === null)
    return {
      ...base,
      state: 'waiting',
      badge: 'Locking on',
      explain: 'Someone is in range. Sit still within about 1.5 m; readings take about 15 seconds.',
    };
  return { ...base, state: 'live', badge: 'Live', explain: '' };
}
