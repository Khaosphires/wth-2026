import type {
  ClientMessage,
  Door,
  DoorsMessage,
  HabitsMessage,
  HealthMessage,
  HubDoorLine,
  HubRadarLine,
  HubStatusLine,
  PersonMessage,
  RoomMessage,
  ServerMessage,
  VitalsMessage,
} from '@wth/contract';
import { HABITS_MIN_INTERVAL_MS, SERVER_RATES_HZ } from '@wth/contract';
import type { Config } from './config.js';
import { consoleLogger, type Logger } from './log.js';
import type { AlertEngine, FallSignal, PlaceAt, Tracker, TrackerUpdate, UnusualStay, WithoutEnvelope } from './seams.js';
import type { SourceEvent, SourceId } from './source.js';

export interface BridgeOptions {
  config: Config;
  sourceId: Extract<SourceId, 'serial' | 'replay'>;
  emit: (msg: ServerMessage) => void;
  now?: () => number;
  logger?: Logger;
  /** The real tracker, when it exists. Without it, scans are ignored and no `person` is sent. */
  tracker?: Tracker;
  /** The real alert engine, when it exists. Without it, no `alert` is sent. */
  alertEngine?: AlertEngine;
  /** The habit model's judgement of a stay, handed to the alert engine. Default: "not enough history" for every place. */
  unusualStay?: UnusualStay;
  /** The habit place at a position, handed to the alert engine. Default: none. */
  placeAt?: PlaceAt;
  /** The fall detector's current signal, when one exists. Handed to the alert engine as `fall`. */
  fallSignal?: (nowMs: number) => FallSignal;
}

/** What the bridge knows about one door node. */
interface DoorState {
  /** From the latest `status.doors` entry for this id; null if it has never been listed. */
  listed: { ageMs: number; blocked: boolean; at: number } | null;
  /** True if the LATEST status listed this id. A node that drops out of the list is offline. */
  inLatestStatus: boolean;
  /** Last `door` line: the hub's running count and when we heard it. */
  crossings: number;
  lastDoorLineAt: number | null;
  /** Server clock of the last crossing, set when a `door` line arrives. */
  lastCrossingTs: number | null;
}

/** `person` with nothing known: what is sent while the room is learning or the LiDAR is silent. */
const PERSON_UNKNOWN: WithoutEnvelope<PersonMessage> = {
  present: false, x_mm: null, y_mm: null, bearing_deg: null, distance_mm: null, speed_mms: null,
  heading_deg: null, still_s: null, zone: null, predicted_path: null,
};

/**
 * Turns hub-level events into contract messages for `serve` mode.
 *
 * Always: `health` (1/s), `vitals` (4/s), `doors` (once the hub has reported a status), `room`.
 * With a Tracker: `person` on every scan (about 6/s), `habits` (on change, at most every 5 s), and
 * `room` from the tracker. While the room is learning the tracker returns no person; the bridge then
 * sends `present: false` with every field null, and the alert engine is told the room is learning
 * (unknown, never "empty"). If no scan arrives for a second, the same "nothing known" person is sent
 * once a second so a client never keeps showing a stale position.
 * With an AlertEngine: `alert`, evaluated after every scan and 4 times a second, so escalation and
 * sensor dropouts are seen even when no scan arrives.
 * Without a Tracker it does NOT send `person` or `alert`: that would be a made-up reading.
 */
export class HubBridge {
  private readonly config: Config;
  private readonly sourceId: BridgeOptions['sourceId'];
  private readonly emit: (msg: ServerMessage) => void;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly tracker: Tracker | undefined;
  private readonly alertEngine: AlertEngine | undefined;

  private hubOnline = false;
  private status: { line: HubStatusLine; at: number } | null = null;
  private radar: { line: HubRadarLine; at: number } | null = null;
  private readonly doors = new Map<number, DoorState>();
  private statusSeen = false;
  private readonly unusualStay: UnusualStay;
  private readonly placeAt: PlaceAt | undefined;
  private readonly fallSignal: ((nowMs: number) => FallSignal) | undefined;
  private room: RoomMessage | null = null;
  private person: PersonMessage | null = null;
  private habitsSentAt: number | null = null;
  private pendingHabits: WithoutEnvelope<HabitsMessage> | null = null;
  private vitalsTimer: ReturnType<typeof setInterval> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: BridgeOptions) {
    this.config = opts.config;
    this.sourceId = opts.sourceId;
    this.emit = opts.emit;
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? consoleLogger;
    this.tracker = opts.tracker;
    this.alertEngine = opts.alertEngine;
    this.unusualStay = opts.unusualStay ?? (() => 'not_enough_history');
    this.placeAt = opts.placeAt;
    this.fallSignal = opts.fallSignal;
  }

  /** The latest radar line the hub sent and when it arrived (server clock), `motion` included. */
  latestRadar(): { line: HubRadarLine; at: number } | null {
    return this.radar;
  }

  start(): void {
    this.setRoom({ status: 'learning', outline: [], zones: this.config.zones });
    const habits = this.tracker?.currentHabits?.();
    if (habits) this.offerHabits(habits, this.now());
    this.emitHealth();
    this.emitVitals();
    this.vitalsTimer = setInterval(() => {
      this.emitVitals();
      this.evaluateAlert(this.now());
    }, 1000 / SERVER_RATES_HZ.vitals);
    this.healthTimer = setInterval(() => {
      const nowMs = this.now();
      this.emitHealth();
      this.emitDoors();
      this.personKeepAlive(nowMs);
      this.flushHabits(nowMs);
    }, 1000 / SERVER_RATES_HZ.health);
  }

  stop(): void {
    if (this.vitalsTimer) clearInterval(this.vitalsTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.vitalsTimer = null;
    this.healthTimer = null;
  }

  handle(event: SourceEvent): void {
    const nowMs = this.now();
    switch (event.kind) {
      case 'hub-online':
        this.hubOnline = true;
        break;
      case 'hub-offline':
        this.hubOnline = false;
        this.emitHealth();
        this.emitDoors();
        this.evaluateAlert(nowMs);
        break;
      case 'hub-line': {
        const line = event.line;
        if (line.t === 'status') {
          this.status = { line, at: nowMs };
          this.noteDoorStatus(line, nowMs);
        } else if (line.t === 'radar') {
          // the whole line is kept, `motion` included (null from a 0.1.0 hub), and offered to the tracker
          this.radar = { line, at: nowMs };
          if (this.tracker?.onRadar) this.applyTracker(this.tracker.onRadar(line, nowMs), nowMs, false);
        }
        else if (line.t === 'door') this.noteDoorLine(line, nowMs);
        else if (this.tracker) this.applyTracker(this.tracker.onScan(line, nowMs), nowMs, true);
        break;
      }
      case 'world':
        break; // only the mock produces these
    }
  }

  /**
   * `relearn` changes the room, never an alert. `set_still_alerts` is the laptop's demo switch: it pauses
   * or resumes `still_too_long` only, and the alert is evaluated and sent at once.
   */
  handleClient(msg: ClientMessage): void {
    if (msg.type === 'set_still_alerts') {
      this.setStillAlertsPaused(msg.paused);
      return;
    }
    if (!this.tracker) {
      this.log.warn('serve: relearn ignored, there is no tracker');
      return;
    }
    this.log.info('serve: relearn requested by a client; the room is learned again (it must be empty)');
    const nowMs = this.now();
    this.applyTracker(this.tracker.relearn(nowMs), nowMs, true);
  }

  private setStillAlertsPaused(paused: boolean): void {
    if (!this.alertEngine?.setStillAlertsPaused) {
      this.log.warn('serve: still-too-long pause ignored, there is no alert engine');
      return;
    }
    this.log.info(`serve: still-too-long alerts ${paused ? 'paused' : 'resumed'} by a client`);
    const nowMs = this.now();
    this.alertEngine.setStillAlertsPaused(paused, nowMs);
    this.evaluateAlert(nowMs);
  }

  private applyTracker(update: TrackerUpdate, nowMs: number, fromScan: boolean): void {
    if (update.room) this.setRoom(update.room);
    if (update.person) {
      this.setPerson(update.person, nowMs);
    } else if (fromScan && this.room?.status === 'learning') {
      // the tracker says nothing while it learns; the screen gets "nothing known", the engine gets "learning"
      this.setPerson(PERSON_UNKNOWN, nowMs);
    }
    if (update.habits) this.offerHabits(update.habits, nowMs);
    // after scans and relearn; radar lines only feed the fall check, whose state is read on the next tick
    if (fromScan) this.evaluateAlert(nowMs);
  }

  private setPerson(person: WithoutEnvelope<PersonMessage>, nowMs: number): void {
    this.person = { type: 'person', ts: nowMs, ...person };
    this.emit(this.person);
  }

  /** No scan for a second (LiDAR silent, hub gone): stop showing the last position. */
  private personKeepAlive(nowMs: number): void {
    if (!this.tracker) return;
    if (this.person === null || nowMs - this.person.ts >= 1000) this.setPerson(PERSON_UNKNOWN, nowMs);
  }

  /** `habits` at most once every 5 s of server time; a newer one waits and the latest is sent when due. */
  private offerHabits(habits: WithoutEnvelope<HabitsMessage>, nowMs: number): void {
    this.pendingHabits = habits;
    this.flushHabits(nowMs);
  }

  private flushHabits(nowMs: number): void {
    if (!this.pendingHabits) return;
    if (this.habitsSentAt !== null && nowMs - this.habitsSentAt < HABITS_MIN_INTERVAL_MS) return;
    this.emit({ type: 'habits', ts: nowMs, ...this.pendingHabits });
    this.habitsSentAt = nowMs;
    this.pendingHabits = null;
  }

  private evaluateAlert(nowMs: number): void {
    if (!this.alertEngine) return;
    const out = this.alertEngine.update({
      nowMs,
      person: this.person,
      roomStatus: this.tracker ? (this.room?.status ?? null) : null,
      health: this.healthMessage(nowMs),
      unusualStay: this.unusualStay,
      ...(this.placeAt ? { placeAt: this.placeAt } : {}),
      fallbackLimitS: this.config.stillnessWarnS,
      escalationS: this.config.escalationS,
      ...(this.fallSignal ? { fall: this.fallSignal(nowMs) } : {}),
    });
    if (out) this.emit({ type: 'alert', ts: nowMs, ...out });
  }

  private setRoom(room: WithoutEnvelope<RoomMessage>): void {
    this.room = { type: 'room', ts: this.now(), ...room };
    this.emit(this.room);
  }

  private doorState(id: number): DoorState {
    let d = this.doors.get(id);
    if (!d) {
      d = { listed: null, inLatestStatus: false, crossings: 0, lastDoorLineAt: null, lastCrossingTs: null };
      this.doors.set(id, d);
    }
    return d;
  }

  private noteDoorStatus(line: HubStatusLine, nowMs: number): void {
    this.statusSeen = true;
    for (const d of this.doors.values()) d.inLatestStatus = false;
    for (const entry of line.doors) {
      const d = this.doorState(entry.id);
      d.listed = { ageMs: entry.age_ms, blocked: entry.blocked, at: nowMs };
      d.inLatestStatus = true;
    }
  }

  /** Someone crossed a door sensor. We know a crossing happened, nothing about its direction. */
  private noteDoorLine(line: HubDoorLine, nowMs: number): void {
    const d = this.doorState(line.door);
    d.crossings = line.crossings;
    d.lastDoorLineAt = nowMs;
    d.lastCrossingTs = nowMs; // server clock
    this.emitDoors();
  }

  /**
   * Online only while the hub is online, the latest status lists the node, and it was heard within
   * `doorOfflineAfterMs` (its listed age, grown by the time since that status, or a `door` line).
   * An offline node reports `blocked: false`: nothing is known about it.
   */
  private doorsMessage(nowMs: number): DoorsMessage {
    const doors: Door[] = [];
    for (const [id, d] of [...this.doors.entries()].sort((a, b) => a[0] - b[0])) {
      let heardAgoMs = Number.POSITIVE_INFINITY;
      if (d.listed) heardAgoMs = d.listed.ageMs + (nowMs - d.listed.at);
      if (d.lastDoorLineAt !== null) heardAgoMs = Math.min(heardAgoMs, nowMs - d.lastDoorLineAt);
      const online = this.hubOnline && d.inLatestStatus && heardAgoMs <= this.config.doorOfflineAfterMs;
      doors.push({
        id,
        name: this.config.doors[String(id)] ?? null,
        online,
        blocked: online && d.listed !== null && d.listed.blocked,
        crossings: d.crossings,
        last_crossing_ts: d.lastCrossingTs,
      });
    }
    return { type: 'doors', ts: nowMs, doors };
  }

  /**
   * Sent on every crossing, once a second, and on connect (the server keeps the latest). Nothing is
   * sent until the hub has reported a `status` once, so an empty list means "the hub says none are
   * paired", not "we do not know yet".
   */
  private emitDoors(): void {
    if (!this.statusSeen) return;
    this.emit(this.doorsMessage(this.now()));
  }

  private radarFresh(nowMs: number): boolean {
    return this.hubOnline && this.radar !== null && nowMs - this.radar.at <= this.config.radarOfflineAfterMs;
  }

  private emitVitals(): void {
    const nowMs = this.now();
    const r = this.radar;
    let msg: VitalsMessage;
    if (r === null) {
      msg = { type: 'vitals', ts: nowMs, occupancy: 'unknown', heart_bpm: null, breath_rpm: null, distance_mm: null, age_ms: null };
    } else if (!this.radarFresh(nowMs)) {
      // silent radar or silent hub: we do not know, and the age says how long
      msg = { type: 'vitals', ts: nowMs, occupancy: 'unknown', heart_bpm: null, breath_rpm: null, distance_mm: null, age_ms: nowMs - r.at };
    } else {
      const occupied = r.line.occ === 'occupied';
      msg = {
        type: 'vitals',
        ts: nowMs,
        occupancy: r.line.occ,
        // readings only count while the radar says occupied
        heart_bpm: occupied ? r.line.heart : null,
        breath_rpm: occupied ? r.line.breath : null,
        distance_mm: occupied ? r.line.dist_mm : null,
        age_ms: nowMs - r.at,
      };
    }
    this.emit(msg);
  }

  private healthMessage(nowMs: number): HealthMessage {
    const st = this.status;
    const statusFresh = this.hubOnline && st !== null && nowMs - st.at <= this.config.hubOfflineAfterMs;
    const lidar = statusFresh && st.line.lidar ? 'online' : 'offline';
    let radar: HealthMessage['radar'] = 'offline';
    if (statusFresh) {
      if (!st.line.radar_paired) radar = 'unpaired';
      else if (st.line.radar_age_ms !== null && st.line.radar_age_ms <= this.config.radarOfflineAfterMs) radar = 'online';
    }
    return { type: 'health', ts: nowMs, hub: this.hubOnline ? 'online' : 'offline', lidar, radar, source: this.sourceId };
  }

  private emitHealth(): void {
    this.emit(this.healthMessage(this.now()));
  }
}
