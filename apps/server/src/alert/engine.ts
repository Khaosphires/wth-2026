import { ALERT_HISTORY_MAX, SERVER_RATES_HZ, type AlertHistoryEntry, type AlertMessage, type AlertReason, type Point, type Zone } from '@wth/contract';
import type { AlertEngine, AlertInput, PlaceRef, WithoutEnvelope } from '../seams.js';

/**
 * The real alert engine (serve mode). Pure: no timers, no I/O; time comes in as `nowMs`, so a test can
 * step the clock. Plain words in apps/server/README.md, "Alert rules".
 *
 * Rules:
 * - Demo times: T1 `stillnessWarnS` = 20 s, T2 `escalationS` = 15 s (apps/server/config.json).
 * - still_too_long (warning): with enough habit history at that place the habit model judges ("unusual"
 *   for this person); without it the fixed limit applies (still for at least T1). Inside a `rest` zone the
 *   fixed limit NEVER applies: only a stay unusually long for that person raises a warning.
 * - `fall` is an emergency at once; `possible_fall` stays a warning and never escalates by time.
 * - Precedence when several causes hold: fall, possible_fall, still_too_long, sensor_offline.
 * - Fully automatic: there is no acknowledge and no dismiss; an alert clears by itself when its cause is
 *   gone and `history` keeps it. A door sensor never raises an alert (doors are not even an input).
 * - The one switch: the laptop's demo pause, `setStillAlertsPaused`. While paused
 *   `still_too_long` is never produced (falls, possible falls and sensor offline still are); an active
 *   `still_too_long` drops to the next cause or to normal at once. After resuming, stillness counts from the
 *   moment of resuming, so time spent still during the pause cannot fire a warning at once. In memory only.
 *
 * Further rules:
 * - sensor_offline (warning) for hub, LiDAR or radar offline, radar "unpaired" included; it and
 *   still_too_long escalate after T2 if the cause is still there.
 * - Precedence picks the reason among the causes at the HIGHEST level: a warning cause that ranks
 *   higher never lowers an emergency (a possible_fall warning beside a still_too_long emergency stays an
 *   emergency, shown as still_too_long). The contract only allows possible_fall at warning level.
 * - Unknown is never "all fine": while the room is learning, the LiDAR or hub is offline or the person is
 *   out of view, the stillness count is PAUSED (not counted, not reset). A still_too_long that was already
 *   up stays up (keeping its escalation clock) and says "Not seen since: ..." until the person is seen
 *   again and has moved. Seen again within `carryRadiusMm` of where they were still, the count continues
 *   from where it paused; seen anywhere else, that stop is over.
 * - Vitals are not an input. They never raise or change an alert.
 */

export interface AlertEngineOptions {
  /** The configured zones; only their `kind` and `name` are used here (rest zones, place names). */
  zones: readonly Zone[];
  /** Seen again within this distance of the paused stop: the same stop continues. Default 250 (the tracker's still radius). */
  carryRadiusMm?: number;
  /** A `person` older than this is not an observation. Default 1000 ms. */
  personStaleMs?: number;
}

type Level = AlertMessage['level'];
type PauseCause = 'hub' | 'lidar' | 'learning' | 'lost';

interface Stop {
  x: number;
  y: number;
  zone: string | null;
  /** Seconds still, as this engine counts them (tracker still_s plus any carry across a gap). */
  effS: number;
  /** Seconds carried over from before a gap in observation. */
  carryS: number;
  /** The tracker's still_s at the last observation, to spot a reset. */
  lastTrackerStill: number;
  /** Set while the person is not observed; the count is frozen. */
  paused: PauseCause | null;
}

interface CauseNow {
  reason: AlertReason;
  level: Level;
  /** When this cause began (continuously active since). */
  onset: number;
  escalatesAt: number | null;
  location: Point | null;
  message: string;
}

type StillToggle = 'paused' | 'resumed';
const TOGGLE_WORDS: Record<StillToggle, string> = {
  paused: 'Still-too-long alerts paused for the demo',
  resumed: 'Still-too-long alerts resumed',
};

const PRECEDENCE: readonly AlertReason[] = ['fall', 'possible_fall', 'still_too_long', 'sensor_offline'];
const LEVEL_RANK: Record<Level, number> = { normal: 0, warning: 1, emergency: 2 };
const REPEAT_MS = 1000 / SERVER_RATES_HZ.alertWhileActive;

export class RuleAlertEngine implements AlertEngine {
  private readonly zones: readonly Zone[];
  private readonly carryRadiusMm: number;
  private readonly personStaleMs: number;

  private stop: Stop | null = null;
  private readonly onsets = new Map<AlertReason, number>();
  private level: Level = 'normal';
  private levelSince: number | null = null;
  private history: AlertHistoryEntry[] = [];
  private lastKey: string | null = null;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private stillPaused = false;
  /** Set by a toggle, written to `history` by the next `update`. */
  private pendingToggle: StillToggle | null = null;
  /** When the still alerts were last resumed: no stillness before it counts. Null if never paused. */
  private stillResumedAt: number | null = null;

  constructor(opts: AlertEngineOptions) {
    this.zones = opts.zones;
    this.carryRadiusMm = opts.carryRadiusMm ?? 250;
    this.personStaleMs = opts.personStaleMs ?? 1000;
  }

  /**
   * The laptop's demo switch. Takes effect on the next `update` (call it straight after); setting the
   * value it already has does nothing.
   */
  setStillAlertsPaused(paused: boolean, nowMs: number): void {
    if (paused === this.stillPaused) return;
    this.stillPaused = paused;
    this.pendingToggle = paused ? 'paused' : 'resumed';
    if (!paused) this.stillResumedAt = nowMs;
  }

  get stillAlertsPaused(): boolean {
    return this.stillPaused;
  }

  update(input: AlertInput): WithoutEnvelope<AlertMessage> | undefined {
    const now = input.nowMs;
    const pause = this.observe(input);
    const causes = this.causes(input, pause);

    // onsets: a cause keeps its start time while it stays active, and loses it the moment it clears
    for (const r of [...this.onsets.keys()]) if (!causes.some((c) => c.reason === r)) this.onsets.delete(r);

    let top: CauseNow | null = null;
    for (const c of causes) {
      if (!top || LEVEL_RANK[c.level] > LEVEL_RANK[top.level]) top = c;
      else if (LEVEL_RANK[c.level] === LEVEL_RANK[top.level] && PRECEDENCE.indexOf(c.reason) < PRECEDENCE.indexOf(top.reason)) top = c;
    }
    const level: Level = top ? top.level : 'normal';
    const message = top ? top.message : this.normalMessage(input, pause);

    // one history entry per level change (the engine starts at normal, which is not a change), and one
    // per pause or resume, which also covers a level change the pause itself caused
    const toggle = this.pendingToggle;
    this.pendingToggle = null;
    if (level !== this.level || toggle !== null) {
      if (level !== this.level) {
        this.level = level;
        this.levelSince = level === 'normal' ? null : now;
      }
      const entry = toggle !== null ? TOGGLE_WORDS[toggle] : message;
      this.history = [{ ts: now, level, reason: top ? top.reason : null, message: entry }, ...this.history].slice(0, ALERT_HISTORY_MAX);
    }

    // a warning becomes an emergency by itself at the earliest escalation of any active warning cause
    let escalatesAt: number | null = null;
    if (level === 'warning') {
      for (const c of causes) {
        if (c.level === 'warning' && c.escalatesAt !== null) escalatesAt = escalatesAt === null ? c.escalatesAt : Math.min(escalatesAt, c.escalatesAt);
      }
    }

    const out: WithoutEnvelope<AlertMessage> = {
      level,
      reason: top ? top.reason : null,
      message,
      location: top ? top.location : null,
      since_ts: this.levelSince,
      escalates_at_ts: escalatesAt,
      history: this.history,
      still_alerts_paused: this.stillPaused,
    };

    // On every change, and once a second while not normal. The seconds in a message count up on the
    // 1 s repeat and do not force a send of their own; any other change of wording does.
    const key = [out.level, out.reason, out.since_ts, out.escalates_at_ts, out.still_alerts_paused, out.message.replace(/\d+/g, '#')].join('|');
    const due = out.level !== 'normal' && now - this.lastSentAt >= REPEAT_MS;
    if (key === this.lastKey && !due && toggle === null) return undefined;
    this.lastKey = key;
    this.lastSentAt = now;
    return out;
  }

  /** Update the stop from this tick's person, or freeze it. Returns why the person is not observed, or null. */
  private observe(input: AlertInput): PauseCause | null {
    const p = input.person;
    let pause: PauseCause | null = null;
    if (input.health.hub !== 'online') pause = 'hub';
    else if (input.health.lidar !== 'online') pause = 'lidar';
    else if (input.roomStatus !== 'ready') pause = 'learning';
    else if (!p || input.nowMs - p.ts > this.personStaleMs) pause = 'lidar';
    else if (!p.present || p.x_mm === null || p.y_mm === null || p.still_s === null) pause = 'lost';

    if (pause !== null || !p || p.x_mm === null || p.y_mm === null || p.still_s === null) {
      if (this.stop) this.stop.paused = pause ?? 'lost';
      return pause ?? 'lost';
    }

    const still = p.still_s;
    const s = this.stop;
    if (s && s.paused !== null) {
      if (Math.hypot(p.x_mm - s.x, p.y_mm - s.y) <= this.carryRadiusMm) {
        // the same stop: continue the count from where it paused (the gap itself is not counted)
        const carry = still < s.lastTrackerStill ? s.effS : s.carryS;
        this.stop = { x: p.x_mm, y: p.y_mm, zone: p.zone, effS: carry + still, carryS: carry, lastTrackerStill: still, paused: null };
      } else {
        this.stop = { x: p.x_mm, y: p.y_mm, zone: p.zone, effS: still, carryS: 0, lastTrackerStill: still, paused: null };
      }
    } else if (s) {
      // the tracker's still_s goes back down only when the person moved: the old carry no longer applies
      const carry = still < s.lastTrackerStill ? 0 : s.carryS;
      this.stop = { x: p.x_mm, y: p.y_mm, zone: p.zone, effS: carry + still, carryS: carry, lastTrackerStill: still, paused: null };
    } else {
      this.stop = { x: p.x_mm, y: p.y_mm, zone: p.zone, effS: still, carryS: 0, lastTrackerStill: still, paused: null };
    }
    return null;
  }

  private causes(input: AlertInput, pause: PauseCause | null): CauseNow[] {
    const out: CauseNow[] = [];
    const now = input.nowMs;
    const t2 = input.escalationS * 1000;
    const onset = (r: AlertReason): number => {
      const o = this.onsets.get(r);
      if (o !== undefined) return o;
      this.onsets.set(r, now);
      return now;
    };

    const fall = input.fall;
    if (fall && fall.state === 'fall') {
      out.push({ reason: 'fall', level: 'emergency', onset: onset('fall'), escalatesAt: null, location: fall.location, message: fall.message });
    }
    if (fall && fall.state === 'possible_fall') {
      out.push({ reason: 'possible_fall', level: 'warning', onset: onset('possible_fall'), escalatesAt: null, location: fall.location, message: fall.message });
    }

    const still = this.stillCause(input, pause);
    if (still) {
      const o = onset('still_too_long');
      const emergency = now >= o + t2;
      out.push({
        reason: 'still_too_long',
        level: emergency ? 'emergency' : 'warning',
        onset: o,
        escalatesAt: emergency ? null : o + t2,
        location: still.location,
        message: emergency ? `${still.message} Check on them now.` : still.message,
      });
    }

    const offline = this.offlineMessage(input);
    if (offline) {
      const o = onset('sensor_offline');
      const emergency = now >= o + t2;
      out.push({
        reason: 'sensor_offline',
        level: emergency ? 'emergency' : 'warning',
        onset: o,
        escalatesAt: emergency ? null : o + t2,
        location: null,
        message: emergency ? `${offline} Still offline: check the device now.` : offline,
      });
    }
    return out;
  }

  /** The still_too_long cause, if the stop (live or paused) is over the limit for its place. */
  private stillCause(input: AlertInput, pause: PauseCause | null): { location: Point; message: string } | null {
    if (this.stillPaused) return null;
    const s = this.stop;
    if (!s) return null;
    // after a resume, stillness counts from the resume at most (the paused time never fires a warning)
    const effS = this.stillResumedAt === null ? s.effS : Math.min(s.effS, Math.max(0, (input.nowMs - this.stillResumedAt) / 1000));
    if (effS <= 0) return null;
    const place: PlaceRef | null = input.placeAt ? input.placeAt(s.x, s.y, s.zone) : null;
    const verdict = place ? input.unusualStay(place.id, effS) : 'not_enough_history';
    const zone = s.zone === null ? undefined : this.zones.find((z) => z.id === s.zone);
    const inRest = zone?.kind === 'rest';

    let rule: 'habit' | 'fixed';
    if (verdict === 'unusual') rule = 'habit';
    else if (verdict === 'usual') return null;
    else if (inRest) return null; // a rest zone with no history: never the fixed limit
    else if (effS >= input.fallbackLimitS) rule = 'fixed';
    else return null;

    const seconds = Math.floor(effS);
    const where = place?.name ? ` at the ${place.name.toLowerCase()}` : place ? ' at a spot it learned' : zone ? ` at the ${zone.name.toLowerCase()}` : '';
    let message =
      rule === 'habit' && place && place.usual_stay_s !== null
        ? `Still for ${seconds} s${where}. Usual stay here is about ${Math.round(place.usual_stay_s)} s.`
        : rule === 'habit'
          ? `Still for ${seconds} s${where}. Unusually long for them here.`
          : `Still for ${seconds} s${where}. No usual pattern here yet.`;
    if (pause !== null) message += ` Not seen since: ${PAUSE_WORDS[pause]}.`;
    return { location: [Math.round(s.x), Math.round(s.y)], message };
  }

  private offlineMessage(input: AlertInput): string | null {
    const h = input.health;
    if (h.hub !== 'online') return 'Hub offline: nothing is being monitored.';
    const parts: string[] = [];
    if (h.lidar !== 'online') parts.push('LiDAR offline: the person cannot be seen.');
    if (h.radar === 'offline') parts.push('Radar offline: vitals are unavailable.');
    if (h.radar === 'unpaired') parts.push('Radar not paired: vitals are unavailable.');
    return parts.length > 0 ? parts.join(' ') : null;
  }

  /** Normal, in plain words. Never "all fine" when we cannot see. */
  private normalMessage(input: AlertInput, pause: PauseCause | null): string {
    if (pause === 'learning') return 'Learning the room. Nobody can be checked yet.';
    if (pause === 'lost') return input.person?.present ? 'No alert.' : 'No alert. Nobody in view.';
    if (pause !== null) return 'No alert. The person cannot be seen right now.';
    return 'No alert.';
  }
}

const PAUSE_WORDS: Record<PauseCause, string> = {
  hub: 'the hub is offline',
  lidar: 'the LiDAR is offline',
  learning: 'the room is being learned again',
  lost: 'lost from view',
};
