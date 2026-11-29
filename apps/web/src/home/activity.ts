import type { DoorsMsg, PersonMsg, VitalsMsg } from '../connection/messages';
import { ROOM_BY_ID, roomAt, type RoomId } from './layout';

/**
 * Where the person has been since this page opened, worked out in the browser from the `person`
 * messages and the home layout. Nothing here is sent by the server, so everything built on it is
 * labelled "since <time this page opened>".
 *
 *  - a room: the LiDAR sees them in that room
 *  - 'away': the LiDAR is working and sees nobody in the home (NOT "went out": we cannot know)
 */
export type Place = RoomId | 'away';

export interface Segment {
  place: Place;
  /** Laptop ms. */
  from: number;
  /** Laptop ms, or null while it is still going. */
  to: number | null;
}

export type EventKind = 'room' | 'away' | 'back' | 'door' | 'vitals';

export interface ActivityEvent {
  at: number;
  kind: EventKind;
  text: string;
  room?: RoomId;
}

export interface Activity {
  /** Laptop ms of the first position, or null before any. */
  since: number | null;
  segments: Segment[];
  /** A place change waiting to be confirmed (it must last CONFIRM_MS). */
  pending: { place: Place; since: number } | null;
  events: ActivityEvent[];
  /** Last crossing time seen per door id (server clock), to spot new crossings. */
  doorSeen: Record<number, number | null>;
  /** Whether a live heart or breathing reading was present in the last vitals message. */
  vitalsOn: boolean;
  /** Running sums for the session averages (live readings only). */
  vitalsSum: { heart: number; heartN: number; breath: number; breathN: number; since: number | null };
}

/** A new place counts only after the person has been there this long (no flicker on a taped line). */
export const CONFIRM_MS = 1000;
const MAX_SEGMENTS = 400;
const MAX_EVENTS = 60;

export function emptyActivity(): Activity {
  return {
    since: null,
    segments: [],
    pending: null,
    events: [],
    doorSeen: {},
    vitalsOn: false,
    vitalsSum: { heart: 0, heartN: 0, breath: 0, breathN: 0, since: null },
  };
}

function placeOf(msg: PersonMsg): Place | null {
  if (!msg.present) return 'away';
  if (msg.x_mm === null || msg.y_mm === null) return null;
  return roomAt(msg.x_mm, msg.y_mm) ?? 'away';
}

const roomWords = (id: RoomId) => (id === 'living' ? 'the living room' : `the ${ROOM_BY_ID[id].name.toLowerCase()}`);

function pushEvent(a: Activity, e: ActivityEvent): ActivityEvent[] {
  return [e, ...a.events].slice(0, MAX_EVENTS);
}

/** Feed one `person` message in. Returns a new Activity (never mutates). */
export function onPerson(a: Activity, msg: PersonMsg, now: number): Activity {
  const place = placeOf(msg);
  if (place === null) return a;
  const last = a.segments[a.segments.length - 1];

  if (!last) {
    return { ...a, since: now, segments: [{ place, from: now, to: null }], pending: null };
  }
  if (last.to !== null) {
    // Data came back after a gap: start a fresh segment where they are now (the gap stays a gap).
    return { ...a, segments: [...a.segments, { place, from: now, to: null }].slice(-MAX_SEGMENTS), pending: null };
  }
  if (last.place === place) return a.pending ? { ...a, pending: null } : a;

  // A different place: wait until it has lasted CONFIRM_MS.
  if (!a.pending || a.pending.place !== place) return { ...a, pending: { place, since: now } };
  if (now - a.pending.since < CONFIRM_MS) return a;

  const at = a.pending.since;
  const segments = [...a.segments.slice(0, -1), { ...last, to: at }, { place, from: at, to: null }].slice(-MAX_SEGMENTS);
  let events = a.events;
  if (place === 'away') events = pushEvent(a, { at, kind: 'away', text: 'Not seen in the home' });
  else if (last.place === 'away') events = pushEvent(a, { at, kind: 'back', text: `Seen again in ${roomWords(place)}`, room: place });
  else events = pushEvent(a, { at, kind: 'room', text: `Moved to ${roomWords(place)}`, room: place });
  return { ...a, segments, pending: null, events };
}

/** The connection dropped or position data stopped: close the open segment so no time is invented. */
export function onLost(a: Activity, at: number): Activity {
  const last = a.segments[a.segments.length - 1];
  if (!last || last.to !== null) return a;
  return { ...a, segments: [...a.segments.slice(0, -1), { ...last, to: at }], pending: null };
}

/** Feed one `doors` message in: a changed `last_crossing_ts` is a new crossing. */
export function onDoors(a: Activity, msg: DoorsMsg, now: number, toClient: (ts: number) => number): Activity {
  let events = a.events;
  const doorSeen = { ...a.doorSeen };
  for (const d of msg.doors) {
    const seenBefore = d.id in a.doorSeen;
    if (seenBefore && d.last_crossing_ts !== null && a.doorSeen[d.id] !== d.last_crossing_ts) {
      const name = d.name && d.name.trim() ? d.name : `Door ${d.id}`;
      // A door sensor only knows someone crossed; never "entered" or "left".
      events = [{ at: toClient(d.last_crossing_ts), kind: 'door' as const, text: `${name}: someone crossed` }, ...events].slice(0, MAX_EVENTS);
    }
    doorSeen[d.id] = d.last_crossing_ts;
  }
  void now;
  return { ...a, doorSeen, events };
}

/** Feed one `vitals` message in: note when readings start, and keep the session averages. */
export function onVitals(a: Activity, msg: VitalsMsg, now: number): Activity {
  const live = msg.age_ms !== null && msg.age_ms <= 3000;
  const heart = live && Number.isFinite(msg.heart_bpm) ? msg.heart_bpm : null;
  const breath = live && Number.isFinite(msg.breath_rpm) ? msg.breath_rpm : null;
  const on = heart !== null || breath !== null;
  const s = a.vitalsSum;
  const vitalsSum = {
    heart: s.heart + (heart ?? 0),
    heartN: s.heartN + (heart !== null ? 1 : 0),
    breath: s.breath + (breath ?? 0),
    breathN: s.breathN + (breath !== null ? 1 : 0),
    since: s.since ?? (on ? now : null),
  };
  let events = a.events;
  if (on && !a.vitalsOn) events = pushEvent(a, { at: now, kind: 'vitals', text: 'Breathing and heart rate picked up' });
  return { ...a, vitalsOn: on, vitalsSum, events };
}

// ---- derived numbers ------------------------------------------------------------------------

/** Time spent in each place, ms. The open segment counts up to `openEnd` (now while live, else the last position). */
export function timeIn(segments: readonly Segment[], openEnd: number): Record<Place, number> {
  const out: Record<Place, number> = { bedroom: 0, toilet: 0, living: 0, kitchen: 0, away: 0 };
  for (const s of segments) {
    const end = s.to ?? openEnd;
    out[s.place] += Math.max(0, end - s.from);
  }
  return out;
}

export interface Visits {
  count: number;
  longestMs: number;
  lastAt: number | null;
  /** ms in the room right now, or null when not there. */
  currentMs: number | null;
}

/** Visits to one room (each segment in that room is one visit). */
export function visitsTo(segments: readonly Segment[], room: RoomId, openEnd: number, live: boolean): Visits {
  let count = 0;
  let longestMs = 0;
  let lastAt: number | null = null;
  let currentMs: number | null = null;
  for (const s of segments) {
    if (s.place !== room) continue;
    count += 1;
    const end = s.to ?? openEnd;
    longestMs = Math.max(longestMs, end - s.from);
    lastAt = s.from;
    if (s.to === null && live) currentMs = openEnd - s.from;
  }
  return { count, longestMs, lastAt, currentMs };
}
