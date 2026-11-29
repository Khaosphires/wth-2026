import { ALERT_HISTORY_MAX, HABITS_MIN_INTERVAL_MS, SERVER_RATES_HZ } from '@wth/contract';
import type { AlertHistoryEntry, AlertMessage, ClientMessage, Point, RoomMessage, ServerMessage } from '@wth/contract';
import type { Config } from '../config.js';
import { consoleLogger, type Logger } from '../log.js';
import type { Source, SourceListener } from '../source.js';
import { buildOutline } from './geometry.js';
import { MOCK_DOOR, MOCK_LEARNED_FROM, MOCK_PLACES, placeNear, sampleFrame, type Frame, type Scenario } from './world.js';

export interface MockOptions {
  config: Config;
  scenario?: Scenario;
  /** Script speed-up. Message rates and timestamps stay in real time; only the script and `still_s` run faster. */
  speed?: number;
  /** Clock in Unix ms. Injected by tests. */
  now?: () => number;
  /** Run an internal 20 Hz timer. Tests turn it off and call `step()` themselves. */
  autoTick?: boolean;
  tickMs?: number;
  logger?: Logger;
}

/** How long relearning the room takes in the mock, in script seconds. */
const RELEARN_S = 3;

/**
 * A believable fake of the whole system, run from the script in ./world.ts. It produces finished
 * contract messages directly and bypasses the Tracker and AlertEngine seams (../seams.ts): nothing
 * here is tracking or alert logic, it is a script that plays the demo path.
 */
export class MockSource implements Source {
  readonly id = 'mock' as const;

  private readonly config: Config;
  private readonly scenario: Scenario;
  private readonly speed: number;
  private readonly now: () => number;
  private readonly autoTick: boolean;
  private readonly tickMs: number;
  private readonly log: Logger;
  private readonly outline: Point[] = buildOutline();

  private listener: SourceListener | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startMs = 0;

  private nextPerson = 0;
  private nextVitals = 0;
  private nextHealth = 0;
  private nextAlert = 0;
  private nextDoors = 0;
  private lastDoorsKey = '';
  private lastHabitsKey = '';
  private lastHabitsAt = Number.NEGATIVE_INFINITY;
  private lastRoomStatus: RoomMessage['status'] | null = null;
  private lastAlertKey = '';
  private lastLevel: AlertMessage['level'] = 'normal';
  private history: AlertHistoryEntry[] = [];
  private relearnUntilT = 0;
  private lastRadarFrameTs: number | null = null;
  private vitalsCount = 0;

  constructor(opts: MockOptions) {
    this.config = opts.config;
    this.scenario = opts.scenario ?? 'demo';
    this.speed = opts.speed ?? 1;
    this.now = opts.now ?? Date.now;
    this.autoTick = opts.autoTick ?? true;
    this.tickMs = opts.tickMs ?? 50;
    this.log = opts.logger ?? consoleLogger;
    if (!(this.speed > 0)) throw new Error(`speed must be > 0, got ${this.speed}`);
  }

  start(listener: SourceListener): void {
    this.listener = listener;
    this.startMs = this.now();
    this.step(this.startMs);
    if (this.autoTick) this.timer = setInterval(() => this.step(this.now()), this.tickMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.listener = null;
  }

  /** Advance to `nowMs` and emit whatever is due. Public so tests can drive a stepped clock. */
  step(nowMs: number): void {
    const frame = this.frameAt(nowMs);
    this.emitRoomIfChanged(nowMs, frame);
    this.emitAlert(nowMs, frame);
    this.emitHabitsIfChanged(nowMs, frame);
    this.emitDoors(nowMs, frame);
    if (nowMs >= this.nextPerson) {
      this.emitPerson(nowMs, frame);
      this.nextPerson = this.advance(this.nextPerson, nowMs, 1000 / SERVER_RATES_HZ.person);
    }
    if (nowMs >= this.nextVitals) {
      this.emitVitals(nowMs, frame);
      this.nextVitals = this.advance(this.nextVitals, nowMs, 1000 / SERVER_RATES_HZ.vitals);
    }
    if (nowMs >= this.nextHealth) {
      this.emitHealth(nowMs, frame);
      this.nextHealth = this.advance(this.nextHealth, nowMs, 1000 / SERVER_RATES_HZ.health);
    }
  }

  /**
   * Alerts are automatic: nothing a client sends changes them, and there is no `ack`. The only
   * client message is `relearn`.
   */
  handleClient(msg: ClientMessage): void {
    if (msg.type !== 'relearn') return;
    const nowMs = this.now();
    const frame = this.frameAt(nowMs);
    if (frame.person !== null) {
      this.log.warn('mock: relearn refused, the room must be empty');
      return;
    }
    if (!frame.lidarOnline) {
      this.log.warn('mock: relearn refused, LiDAR is offline');
      return;
    }
    this.relearnUntilT = frame.T + RELEARN_S;
    this.log.info('mock: relearning the room');
    this.emitRoomIfChanged(nowMs, this.frameAt(nowMs));
  }

  // ---------------------------------------------------------------------------------------------

  private frameAt(nowMs: number): Frame {
    return sampleFrame(this.config, this.scenario, (Math.max(0, nowMs - this.startMs) * this.speed) / 1000, this.speed);
  }

  /** Real Unix ms of a script time. */
  private realTs(scriptT: number): number {
    return Math.round(this.startMs + (scriptT * 1000) / this.speed);
  }

  private advance(next: number, nowMs: number, period: number): number {
    const n = next + period;
    return n > nowMs ? n : nowMs + period; // never burst to catch up
  }

  private emit(message: ServerMessage): void {
    this.listener?.({ kind: 'world', message });
  }

  private emitRoomIfChanged(nowMs: number, frame: Frame): void {
    const learning = frame.roomLearning || frame.T < this.relearnUntilT;
    const status: RoomMessage['status'] = learning ? 'learning' : 'ready';
    if (status === this.lastRoomStatus) return;
    this.lastRoomStatus = status;
    this.emit({
      type: 'room',
      ts: nowMs,
      status,
      outline: status === 'ready' ? this.outline : [],
      zones: this.config.zones,
    });
  }

  private emitPerson(nowMs: number, frame: Frame): void {
    const p = frame.person;
    if (p === null) {
      this.emit({
        type: 'person', ts: nowMs, present: false,
        x_mm: null, y_mm: null, bearing_deg: null, distance_mm: null, speed_mms: null, heading_deg: null,
        still_s: null, zone: null, predicted_path: null,
      });
      return;
    }
    this.emit({
      type: 'person',
      ts: nowMs,
      present: true,
      x_mm: p.x,
      y_mm: p.y,
      bearing_deg: Math.round(((Math.atan2(p.x, p.y) * 180) / Math.PI) * 10) / 10,
      distance_mm: Math.round(Math.hypot(p.x, p.y)),
      speed_mms: p.speedMms,
      heading_deg: p.headingDeg,
      still_s: Math.round(p.stillS * 10) / 10,
      zone: p.zoneId,
      predicted_path: p.predicted,
    });
  }

  private emitVitals(nowMs: number, frame: Frame): void {
    let ageMs: number | null;
    if (frame.radarOnline) {
      ageMs = 40 + (this.vitalsCount++ % 5) * 20; // a frame arrives every ~250 ms
      this.lastRadarFrameTs = nowMs - ageMs;
    } else {
      ageMs = this.lastRadarFrameTs === null ? null : nowMs - this.lastRadarFrameTs;
    }
    this.emit({
      type: 'vitals',
      ts: nowMs,
      occupancy: frame.radar.occupancy,
      heart_bpm: frame.radar.heart,
      breath_rpm: frame.radar.breath,
      distance_mm: frame.radar.distanceMm,
      age_ms: ageMs,
    });
  }

  private emitHealth(nowMs: number, frame: Frame): void {
    this.emit({
      type: 'health',
      ts: nowMs,
      hub: 'online',
      lidar: frame.lidarOnline ? 'online' : 'offline',
      radar: frame.radarOnline ? 'online' : 'offline',
      source: 'mock',
    });
  }

  /** Doors: on start, on every crossing or change of state, and once a second. */
  private emitDoors(nowMs: number, frame: Frame): void {
    const d = frame.door;
    const key = `${d.online}|${d.blocked}|${d.crossings}`;
    if (key === this.lastDoorsKey && nowMs < this.nextDoors) return;
    this.lastDoorsKey = key;
    this.nextDoors = nowMs + 1000;
    this.emit({
      type: 'doors',
      ts: nowMs,
      doors: [
        {
          id: MOCK_DOOR.id,
          name: MOCK_DOOR.name,
          online: d.online,
          blocked: d.blocked,
          crossings: d.crossings,
          last_crossing_ts: d.lastCrossingT === null ? null : this.realTs(d.lastCrossingT),
        },
      ],
    });
  }

  /** Habits: on start and when they change, at most once per HABITS_MIN_INTERVAL_MS (real time). */
  private emitHabitsIfChanged(nowMs: number, frame: Frame): void {
    const h = frame.habits;
    const key = `${h.status}|${h.likelyNext?.place_id ?? ''}|${h.likelyNext?.probability ?? ''}`;
    if (key === this.lastHabitsKey || nowMs - this.lastHabitsAt < HABITS_MIN_INTERVAL_MS) return;
    this.lastHabitsKey = key;
    this.lastHabitsAt = nowMs;
    this.emit({
      type: 'habits',
      ts: nowMs,
      status: h.status,
      places: h.status === 'learning' ? [] : [...MOCK_PLACES],
      likely_next: h.likelyNext,
      learned_from: { ...MOCK_LEARNED_FROM },
    });
  }

  /** Alert on every change, and once a second while it is not normal. */
  private emitAlert(nowMs: number, frame: Frame): void {
    const alert = this.alertFor(nowMs, frame);
    // the message text counts up every second, so it rides the 1 s repeat instead of forcing a send
    const key = [alert.level, alert.reason, alert.since_ts].join('|');
    const changed = key !== this.lastAlertKey;
    const repeat = alert.level !== 'normal' && nowMs >= this.nextAlert;
    if (!changed && !repeat) return;
    this.lastAlertKey = key;
    this.nextAlert = nowMs + 1000 / SERVER_RATES_HZ.alertWhileActive;
    if (alert.level !== this.lastLevel) {
      // one history entry each time the level changes, including the return to normal; newest first, capped
      this.lastLevel = alert.level;
      this.history = [
        { ts: nowMs, level: alert.level, reason: alert.reason, message: alert.message },
        ...this.history,
      ].slice(0, ALERT_HISTORY_MAX);
    }
    this.emit({ ...alert, history: this.history });
  }

  /** The alert the script says is active. Fully automatic: it follows the script and nothing else. */
  private alertFor(nowMs: number, frame: Frame): AlertMessage {
    const base = frame.alert;
    if (base.level === 'normal' || base.reason === null) return this.build(nowMs, 'normal', null, 'No alert.', null, null, null);
    const sinceTs = base.sinceT === null ? nowMs : this.realTs(base.sinceT);
    const escalatesAt = base.escalatesT === null ? null : this.realTs(base.escalatesT);
    const location: Point | null = base.location ? [Math.round(base.location[0]), Math.round(base.location[1])] : null;
    return this.build(nowMs, base.level, base.reason, this.messageFor(base.level, base.reason, location, frame), location, sinceTs, escalatesAt);
  }

  /**
   * Plain words. Nothing here says a fall is certain (the fall check is experimental), and nothing
   * mentions heart or breathing. Nothing says anyone entered or left (a door sensor only knows
   * someone crossed).
   */
  private messageFor(level: AlertMessage['level'], reason: NonNullable<AlertMessage['reason']>, location: Point | null, frame: Frame): string {
    switch (reason) {
      case 'fall':
        return `Check on them: they may be on the floor near ${this.nearWhere(location)}. Not seen for ${this.config.fallNotSeenS} s after a sudden movement.`;
      case 'possible_fall':
        return 'Check on them: lost from view beside the furniture.';
      case 'sensor_offline':
        return level === 'emergency' ? `${this.offlineMessage(frame)} Still offline: check the device now.` : this.offlineMessage(frame);
      case 'still_too_long':
        return level === 'emergency' ? `${this.stillMessage(frame)} Check on them now.` : this.stillMessage(frame);
    }
  }

  /** A habits place within reach of the location by name, else "the middle of the room". */
  private nearWhere(location: Point | null): string {
    const place = location ? placeNear(location[0], location[1]) : undefined;
    if (!place) return 'the middle of the room';
    return place.name ? `the ${place.name.toLowerCase()}` : 'a usual spot';
  }

  /**
   * Warnings follow the person's habits (mock: wording only, the levels stay scripted). If the mock's
   * habits cover the place the message gives the usual stay; if not it says there is no pattern yet,
   * meaning the fixed limit applied.
   */
  private stillMessage(frame: Frame): string {
    const p = frame.person;
    const seconds = Math.floor(p?.stillS ?? this.config.stillnessWarnS);
    const place = p?.placeId ? MOCK_PLACES.find((pl) => pl.id === p.placeId) : undefined;
    if (!place) return `Still for ${seconds} s. No usual pattern here yet.`;
    const where = place.name ? ` at the ${place.name.toLowerCase()}` : ' at a spot it learned';
    return `Still for ${seconds} s${where}. Usual stay here is about ${Math.round(place.usual_stay_s)} s.`;
  }

  private offlineMessage(frame: Frame): string {
    return frame.lidarOnline
      ? 'Radar offline. Vitals are unavailable.'
      : 'LiDAR and radar offline. The room is not being monitored.';
  }

  private build(
    nowMs: number,
    level: AlertMessage['level'],
    reason: AlertMessage['reason'],
    message: string,
    location: Point | null,
    sinceTs: number | null,
    escalatesAtTs: number | null,
  ): AlertMessage {
    return { type: 'alert', ts: nowMs, level, reason, message, location, since_ts: sinceTs, escalates_at_ts: escalatesAtTs, history: this.history, still_alerts_paused: false };
  }
}
