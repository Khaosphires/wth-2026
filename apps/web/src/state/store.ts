import type { Point } from '@wth/contract';
import { emptyActivity, onDoors, onLost, onPerson, onVitals, type Activity } from '../home/activity';
import type {
  AlertMsg,
  DoorsMsg,
  HabitsMsg,
  HealthMsg,
  PersonMsg,
  RoomMsg,
  VitalsMsg,
  WebServerMessage,
} from '../connection/messages';

/** A message plus the laptop time it arrived. */
export interface Received<T> {
  msg: T;
  /** Laptop clock, ms, when it arrived. */
  at: number;
}

export type ConnStatus = 'connecting' | 'open' | 'closed';
/** Why a family-link connection is closed, when it is not just a failed request. Null on the laptop. */
export type ConnReason = 'publisher_silent' | 'key_rejected' | null;

export interface TrailPoint {
  x: number;
  y: number;
  at: number;
}

/** One vitals sample for the trend charts. `null` = no reading at that moment (drawn as a gap). */
export interface VitalsSample {
  at: number;
  heart: number | null;
  breath: number | null;
}

/** How much vitals history the trend charts keep. */
export const VITALS_HISTORY_MS = 120_000;
/** A radar frame older than this when it arrives does not count as a reading. */
const SAMPLE_MAX_AGE_MS = 3000;

export interface AppState {
  conn: {
    status: ConnStatus;
    /** Laptop ms when the current status began. */
    since: number;
    /** Failed attempts in a row (0 while open). */
    attempts: number;
    /** Laptop ms of the next reconnect attempt, while closed. */
    retryAt: number | null;
    /** True once the socket has been open at least once in this page. */
    everOpen: boolean;
    /** Set only by the family link, while closed for a reason other than a failed request. */
    reason: ConnReason;
  };
  room: Received<RoomMsg> | null;
  person: Received<PersonMsg> | null;
  vitals: Received<VitalsMsg> | null;
  alert: Received<AlertMsg> | null;
  habits: Received<HabitsMsg> | null;
  doors: Received<DoorsMsg> | null;
  health: Received<HealthMsg> | null;
  /** Where the person has been over the last few seconds (laptop time), oldest first. */
  trail: TrailPoint[];
  /** The last two minutes of breathing and heart rate (laptop time), oldest first. */
  vitalsHistory: VitalsSample[];
  /** Rooms visited, activity feed and session averages since this page opened (worked out in the browser). */
  activity: Activity;
  /**
   * Server clock minus laptop clock, ms. Estimated as the largest (ts - arrival) seen recently:
   * network delay only ever makes that number smaller, so the largest sample is the closest.
   * Null until the first message.
   */
  clockOffsetMs: number | null;
  /** Messages that did not match the contract (ignored). */
  rejected: number;
  /** True after "Relearn room" was sent, until the room reports learning or ready again. */
  relearnPending: boolean;
}

export const TRAIL_MS = 3000;
/** Position messages arrive ~6/s; a pause longer than this is a gap in the room log, not time in a room. */
const POSITION_GAP_MS = 3000;
const OFFSET_SAMPLES = 40;

type Listener = () => void;

function initial(now: number): AppState {
  return {
    conn: { status: 'connecting', since: now, attempts: 0, retryAt: null, everOpen: false, reason: null },
    room: null,
    person: null,
    vitals: null,
    alert: null,
    habits: null,
    doors: null,
    health: null,
    trail: [],
    vitalsHistory: [],
    activity: emptyActivity(),
    clockOffsetMs: null,
    rejected: 0,
    relearnPending: false,
  };
}

/**
 * The one place the app's live state lives. The socket writes into it; React reads snapshots via
 * `useSyncExternalStore`. Every update replaces the state object, so snapshots never change under
 * a render.
 */
export class Store {
  private state: AppState;
  private listeners = new Set<Listener>();
  private offsetSamples: number[] = [];

  constructor(now: number = Date.now()) {
    this.state = initial(now);
  }

  getState = (): AppState => this.state;

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private set(next: AppState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }

  setConnection(status: ConnStatus, now: number, extra: { attempts?: number; retryAt?: number | null; reason?: ConnReason } = {}): void {
    const c = this.state.conn;
    const changed = c.status !== status;
    if (status === 'open') this.offsetSamples = [];
    this.set({
      ...this.state,
      conn: {
        status,
        since: changed ? now : c.since,
        attempts: extra.attempts ?? (status === 'open' ? 0 : c.attempts),
        retryAt: extra.retryAt === undefined ? (status === 'closed' ? c.retryAt : null) : extra.retryAt,
        everOpen: c.everOpen || status === 'open',
        reason: status === 'closed' ? (extra.reason ?? null) : null,
      },
      // A broken connection means the trail is no longer being followed, and no room time is invented.
      trail: status === 'open' ? this.state.trail : [],
      activity: status === 'open' ? this.state.activity : onLost(this.state.activity, this.state.person?.at ?? now),
      clockOffsetMs: status === 'open' ? null : this.state.clockOffsetMs,
    });
  }

  noteRejected(): void {
    this.set({ ...this.state, rejected: this.state.rejected + 1 });
  }

  noteRelearnSent(): void {
    this.set({ ...this.state, relearnPending: true });
  }

  apply(msg: WebServerMessage, now: number): void {
    const offset = this.offsetFrom(msg.ts, now);
    const s = { ...this.state, clockOffsetMs: offset };
    switch (msg.type) {
      case 'room': {
        // The pending flag clears once the server says it is learning (accepted) or after it reports again.
        s.room = { msg, at: now };
        if (s.relearnPending && msg.status === 'learning') s.relearnPending = false;
        break;
      }
      case 'person': {
        // A long silence before this message: close the open room segment at the last position first.
        const prevAt = this.state.person?.at ?? null;
        let act = this.state.activity;
        if (prevAt !== null && now - prevAt > POSITION_GAP_MS) act = onLost(act, prevAt);
        s.person = { msg, at: now };
        s.trail = nextTrail(this.state.trail, msg, now);
        s.activity = onPerson(act, msg, now);
        break;
      }
      case 'vitals':
        s.vitals = { msg, at: now };
        s.vitalsHistory = nextVitalsHistory(this.state.vitalsHistory, msg, now);
        s.activity = onVitals(s.activity, msg, now);
        break;
      case 'alert':
        s.alert = { msg, at: now };
        break;
      case 'habits':
        s.habits = { msg, at: now };
        break;
      case 'doors':
        s.doors = { msg, at: now };
        s.activity = onDoors(s.activity, msg, now, (ts) => toClient(ts, offset));
        break;
      case 'health':
        s.health = { msg, at: now };
        break;
    }
    this.set(s);
  }

  /** Clear the "relearn sent" flag (used when the server never answered). */
  clearRelearn(): void {
    if (this.state.relearnPending) this.set({ ...this.state, relearnPending: false });
  }

  private offsetFrom(serverTs: number, now: number): number {
    this.offsetSamples.push(serverTs - now);
    if (this.offsetSamples.length > OFFSET_SAMPLES) this.offsetSamples.shift();
    return Math.max(...this.offsetSamples);
  }
}

/** Keep the last TRAIL_MS of positions; forget the trail as soon as the person is not present. */
export function nextTrail(trail: readonly TrailPoint[], msg: PersonMsg, now: number): TrailPoint[] {
  if (!msg.present || msg.x_mm === null || msg.y_mm === null) return [];
  const kept = trail.filter((p) => now - p.at <= TRAIL_MS);
  kept.push({ x: msg.x_mm, y: msg.y_mm, at: now });
  return kept;
}

/**
 * Add one vitals message to the history and drop anything older than two minutes. A reading from a
 * radar frame that was already stale, or a `null`, is stored as a gap, never as a number.
 */
export function nextVitalsHistory(history: readonly VitalsSample[], msg: VitalsMsg, now: number): VitalsSample[] {
  const live = msg.age_ms !== null && msg.age_ms <= SAMPLE_MAX_AGE_MS;
  const sample: VitalsSample = {
    at: now,
    heart: live && Number.isFinite(msg.heart_bpm) ? msg.heart_bpm : null,
    breath: live && Number.isFinite(msg.breath_rpm) ? msg.breath_rpm : null,
  };
  const kept = history.filter((h) => now - h.at <= VITALS_HISTORY_MS);
  kept.push(sample);
  return kept;
}

/** Turn a server timestamp into laptop time using the estimated offset. */
export function toClient(serverTs: number, offsetMs: number | null): number {
  return offsetMs === null ? serverTs : serverTs - offsetMs;
}

export type { Point };
