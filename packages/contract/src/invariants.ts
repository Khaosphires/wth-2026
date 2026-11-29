import type { ServerMessage } from './schemas.js';

/**
 * Cross-field rules that docs/contract.md states in words, checked separately from parsing so the
 * parsers stay exactly as strict as the document. Returns a list of violations (empty = fine).
 *
 * Readings taken from the document:
 * - `person.present === false`: every other person field is null (including `heading_deg` and `predicted_path`);
 *   `predicted_path` is null exactly when `present` is false.
 * - `vitals`: heart, breath and distance are null unless `occupancy === 'occupied'`.
 * - `habits`: `likely_next` is null while `learning`, and when set it names one of `places`.
 * - `doors`: ids are unique; an offline door has `blocked: false` (nothing is known about it).
 * - `alert`: `fall` only at level `emergency`, `possible_fall` only at level `warning` (also in `history`);
 *   `location` is null when `normal`; `normal` has no reason, no `since_ts`, no `escalates_at_ts`; any other level has a reason and `since_ts`;
 *   `escalates_at_ts` is only set on a `warning`; `history` is newest first.
 */
export function serverInvariantViolations(msg: ServerMessage): string[] {
  const v: string[] = [];
  switch (msg.type) {
    case 'person':
      if (!msg.present) {
        for (const k of ['x_mm', 'y_mm', 'bearing_deg', 'distance_mm', 'speed_mms', 'heading_deg', 'still_s', 'zone', 'predicted_path'] as const) {
          if (msg[k] !== null) v.push(`person.${k} must be null when not present`);
        }
      } else if (msg.predicted_path === null) {
        v.push('person.predicted_path must be set when present');
      }
      break;
    case 'vitals':
      if (msg.occupancy !== 'occupied') {
        for (const k of ['heart_bpm', 'breath_rpm', 'distance_mm'] as const) {
          if (msg[k] !== null) v.push(`vitals.${k} must be null when occupancy is ${msg.occupancy}`);
        }
      }
      break;
    case 'alert':
      if (msg.reason === 'fall' && msg.level !== 'emergency') v.push('alert.reason fall only at level emergency');
      if (msg.reason === 'possible_fall' && msg.level !== 'warning') v.push('alert.reason possible_fall only at level warning');
      for (const e of msg.history) {
        if (e.reason === 'fall' && e.level !== 'emergency') v.push('alert.history: fall only at level emergency');
        if (e.reason === 'possible_fall' && e.level !== 'warning') v.push('alert.history: possible_fall only at level warning');
      }
      if (msg.level === 'normal') {
        if (msg.location !== null) v.push('alert.location must be null when normal');
        if (msg.reason !== null) v.push('alert.reason must be null when normal');
        if (msg.since_ts !== null) v.push('alert.since_ts must be null when normal');
        if (msg.escalates_at_ts !== null) v.push('alert.escalates_at_ts must be null when normal');
      } else {
        if (msg.reason === null) v.push(`alert.reason must be set when ${msg.level}`);
        if (msg.since_ts === null) v.push(`alert.since_ts must be set when ${msg.level}`);
        if (msg.escalates_at_ts !== null && msg.level !== 'warning') v.push('alert.escalates_at_ts only on a warning');
      }
      for (let i = 1; i < msg.history.length; i++) {
        if (msg.history[i]!.ts > msg.history[i - 1]!.ts) v.push('alert.history must be newest first');
      }
      break;
    case 'habits':
      if (msg.status === 'learning' && msg.likely_next !== null) v.push('habits.likely_next must be null while learning');
      if (msg.likely_next !== null && !msg.places.some((p) => p.id === msg.likely_next!.place_id)) {
        v.push('habits.likely_next.place_id must be one of places');
      }
      break;
    case 'doors': {
      const seen = new Set<number>();
      for (const d of msg.doors) {
        if (seen.has(d.id)) v.push(`doors: id ${d.id} appears twice`);
        seen.add(d.id);
        if (!d.online && d.blocked) v.push(`doors: door ${d.id} is offline but blocked`);
      }
      break;
    }
    default:
      break;
  }
  return v;
}
