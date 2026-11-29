import { PREDICTED_PATH_POINTS, PREDICTED_PATH_STEP_S, type AlertReason, type HabitPlace, type Occupancy, type Point } from '@wth/contract';
import type { Config } from '../config.js';
import { pointInPolygon } from './geometry.js';

/**
 * The mock's script, as a pure function of script time. No clocks, no state: `sampleFrame` says what
 * the world looks like `T` script-seconds after the mock started. This stands in for the Tracker and
 * the AlertEngine (see ../seams.ts); it is not their logic and nothing here is reused by them.
 */

export type Scenario = 'demo' | 'idle' | 'offline' | 'fall';
export const SCENARIOS: readonly Scenario[] = ['demo', 'idle', 'offline', 'fall'];

export const DOOR: Point = [-2000, 2200];
export const CHAIR: Point = [80, 750];
/** Where the person stops after getting up: in the room, outside the rest zone. Covered by the mock's habits. */
export const SPOT: Point = [900, 2200];
/** On every odd loop they stop here instead: outside the rest zone and NOT covered by the mock's habits. */
export const OTHER_SPOT: Point = [-800, 2900];
/** The spot for a loop (0-based): the habits cover it on even loops only. */
export const spotFor = (loopIndex: number): Point => (loopIndex % 2 === 0 ? SPOT : OTHER_SPOT);
/** The three places the mock's "learned habits" know about: the chair, the spot outside the rest zone, the doorway. */
export const MOCK_PLACES: readonly HabitPlace[] = [
  { id: 'chair', name: 'Chair', x_mm: CHAIR[0], y_mm: CHAIR[1], visits: 23, usual_stay_s: 1260 },
  { id: 'spot-2', name: null, x_mm: SPOT[0], y_mm: SPOT[1], visits: 9, usual_stay_s: 5 },
  { id: 'doorway', name: 'Doorway', x_mm: DOOR[0], y_mm: DOOR[1], visits: 31, usual_stay_s: 8 },
];
/** Where they usually go next from each place, and how often (mock numbers). */
const NEXT_FROM: Record<string, { place_id: string; probability: number }> = {
  chair: { place_id: 'spot-2', probability: 0.62 },
  'spot-2': { place_id: 'doorway', probability: 0.71 },
  doorway: { place_id: 'chair', probability: 0.78 },
};
/** The mock pretends the habits were learned from three days of simulated data. Fixed. */
export const MOCK_LEARNED_FROM = { source: 'synthetic', minutes: 4320 } as const;
/** How close (mm) the person must be to a place to count as being "at" it. */
const AT_PLACE_MM = 700;
/** The habits model is "learning" for this many script seconds at the start of a loop. */
export const HABITS_LEARN_S = 4;

const WALK_IN: Point[] = [DOOR, [-1000, 2000], [-300, 1400], CHAIR];

// ---- the fall check (experimental in the contract; here it is only a script) ----------------
/** Open space, outside every zone: where the demo person is last seen before the fall. */
export const FALL_SPOT: Point = [0, 2000];
/** Where the sudden movement (a lurch) starts, 0.5 m before FALL_SPOT. */
const LURCH_START: Point = [500, 2000];
/** Beside the bookshelf bump on the far wall: where a person is lost from view (possible fall). */
export const FURN_SPOT: Point = [-150, 3150];
/** A possible-fall warning goes up this long after the person is lost from view (script seconds). */
const POSSIBLE_FALL_AFTER_S = 2;
/** After the fall emergency is up, the person reappears this much later (script seconds), so the emergency is on screen for a while. */
const EMERGENCY_SHOWN_S = 4;
/** After the person is back on their feet and the alert has cleared, they wait this long before walking on. */
const RECOVER_PAUSE_S = 0.5;
const LURCH_S = 0.5;
const WALK_OUT_S = 7;

/** The scripted fall or possible fall: one block of segments, and the times the alert follows. */
export interface EventInfo {
  kind: 'fall' | 'possible_fall';
  /** Last seen: the person is absent from here until `reappearT` (script time within the loop). */
  lostT: number;
  reappearT: number;
  /** The alert is up from `alertFromT` until `alertToT`. */
  alertFromT: number;
  alertToT: number;
  location: Point;
  walkStartT: number;
  walkEndT: number;
}

/** Fixed durations of the demo script, seconds. The "stopped away from the chair" part depends on T1 and T2. */
const D = { learn: 3, empty: 5, walkIn: 6, sit: 26, walkAway: 5, awayExtra: 3, walkOut: 7, gap: 2, offline: 8, tail: 3 } as const;

export interface Timeline {
  /** The fall / possible-fall block: starts when the still stop ends, and is `eventEnd - awayEnd` long. */
  eventEnd: number;
  loopS: number;
  learnS: number;
  walkInStart: number;
  sitStart: number;
  sitEnd: number;
  awayStart: number;
  awayEnd: number;
  walkOutEnd: number;
  offlineStart: number;
  offlineEnd: number;
}

export function buildTimeline(config: Config): Timeline {
  const learnS = D.learn;
  const walkInStart = learnS + D.empty;
  const sitStart = walkInStart + D.walkIn;
  const sitEnd = sitStart + D.sit;
  const awayStart = sitEnd + D.walkAway;
  const awayEnd = awayStart + config.stillnessWarnS + config.escalationS + D.awayExtra;
  const walkOutEnd = awayEnd + eventLength(config, 'fall') + WALK_OUT_S;
  const offlineStart = walkOutEnd + D.gap;
  const offlineEnd = offlineStart + D.offline;
  return { loopS: offlineEnd + D.tail, learnS, walkInStart, sitStart, sitEnd, awayStart, awayEnd, eventEnd: walkOutEnd - WALK_OUT_S, walkOutEnd, offlineStart, offlineEnd };
}

/** From the start of the block to the moment the person starts walking on (the same for both kinds). */
function eventLength(config: Config, _kind: EventInfo['kind']): number {
  return 3.5 + config.fallNotSeenS + EMERGENCY_SHOWN_S + config.fallClearVisibleS + RECOVER_PAUSE_S;
}

/**
 * A fall or possible fall, starting at `start`. `approach` is the path walked in `approachS` seconds.
 * - fall: then a sudden movement (a lurch to FALL_SPOT, half a second), then the person is not seen.
 *   `fallNotSeenS` after that the alert goes straight to an emergency; the person reappears
 *   `EMERGENCY_SHOWN_S` later at the same spot, and once they have been visible `fallClearVisibleS` the alert clears.
 * - possible_fall: the person is lost from view at the end of the approach (beside the furniture);
 *   a warning goes up shortly after, and clears when they reappear. No sudden movement, and no escalation.
 * Both then wait a moment and walk on to the door.
 */
function eventBlock(
  config: Config,
  kind: EventInfo['kind'],
  start: number,
  approach: Point[],
  approachS: number,
): { segs: Seg[]; info: EventInfo } {
  const segs: Seg[] = [{ start, end: start + approachS, path: approach }];
  let lostT = start + approachS;
  let location = approach[approach.length - 1]!;
  if (kind === 'fall') {
    segs.push({ start: lostT, end: lostT + LURCH_S, path: [location, FALL_SPOT] });
    lostT += LURCH_S;
    location = FALL_SPOT;
  }
  const reappearT = lostT + config.fallNotSeenS + EMERGENCY_SHOWN_S;
  const clearT = reappearT + config.fallClearVisibleS;
  const walkStartT = clearT + RECOVER_PAUSE_S;
  segs.push({ start: reappearT, end: walkStartT, path: [location] });
  segs.push({ start: walkStartT, end: walkStartT + WALK_OUT_S, path: [location, DOOR] });
  const info: EventInfo = {
    kind,
    lostT,
    reappearT,
    alertFromT: kind === 'fall' ? lostT + config.fallNotSeenS : lostT + POSSIBLE_FALL_AFTER_S,
    alertToT: kind === 'fall' ? clearT : reappearT,
    location,
    walkStartT,
    walkEndT: walkStartT + WALK_OUT_S,
  };
  return { segs, info };
}

interface Seg {
  start: number;
  end: number;
  path: Point[];
}

/** Everything the script needs for one loop (the fall scenario has its own, shorter, loop). */
interface Script {
  loopS: number;
  learnS: number;
  /** Does the room (and the habits) learn again at the start of every loop? Not in the `fall` scenario. */
  relearnsEveryLoop: boolean;
  segs: Seg[];
  radarOffline: readonly [number, number] | null;
  /** Loop times the person passes through the doorway. */
  crossings: number[];
  /** The "still too long" rule only looks at stops before this loop time. */
  stillRuleEnd: number;
  /** The first time the person can be at the door (stops being absent before they walk in). */
  walkOutEnd: number;
  event: EventInfo;
  /** Spot of the still stop (demo only), for `location` of a still_too_long alert. */
  stillSpot: Point | null;
}

/** The demo loop. Even loops: the person stops at SPOT and later falls. Odd loops: OTHER_SPOT, later lost beside the furniture. */
function demoScript(config: Config, loopIndex: number): Script {
  const tl = buildTimeline(config);
  const spot = spotFor(loopIndex);
  const even = loopIndex % 2 === 0;
  const block = even
    ? eventBlock(config, 'fall', tl.awayEnd, [spot, [1000, 1700], LURCH_START], 3)
    : eventBlock(config, 'possible_fall', tl.awayEnd, [spot, FURN_SPOT], 3.5);
  return {
    loopS: tl.loopS,
    learnS: tl.learnS,
    relearnsEveryLoop: true,
    segs: [
      { start: tl.walkInStart, end: tl.sitStart, path: WALK_IN },
      { start: tl.sitStart, end: tl.sitEnd, path: [CHAIR] },
      { start: tl.sitEnd, end: tl.awayStart, path: [CHAIR, spot] },
      { start: tl.awayStart, end: tl.awayEnd, path: [spot] },
      ...block.segs,
    ],
    radarOffline: [tl.offlineStart, tl.offlineEnd],
    crossings: [tl.walkInStart + 0.3, tl.walkOutEnd - 0.3],
    stillRuleEnd: tl.awayEnd,
    walkOutEnd: tl.walkOutEnd,
    event: block.info,
    stillSpot: spot,
  };
}

/** `--scenario fall`: just walk, fall, recover, walk out. Short. */
function fallScript(config: Config): Script {
  const learnS = 3;
  const walkInStart = 5;
  const block = eventBlock(config, 'fall', walkInStart, [DOOR, [-1000, 2100], LURCH_START], 6);
  const walkOutEnd = block.info.walkEndT;
  return {
    loopS: walkOutEnd + 3,
    learnS,
    relearnsEveryLoop: false,
    segs: block.segs,
    radarOffline: null,
    crossings: [walkInStart + 0.3, walkOutEnd - 0.3],
    stillRuleEnd: 0,
    walkOutEnd,
    event: block.info,
    stillSpot: null,
  };
}

/** Length of one loop of a scenario, script seconds (idle and offline do not loop). */
export function loopSeconds(config: Config, scenario: Scenario): number {
  return scenario === 'fall' ? fallScript(config).loopS : buildTimeline(config).loopS;
}

function pathLength(path: readonly Point[]): number {
  let len = 0;
  for (let i = 1; i < path.length; i++) len += Math.hypot(path[i]![0] - path[i - 1]![0], path[i]![1] - path[i - 1]![1]);
  return len;
}

interface PathPoint {
  pos: Point;
  /** Unit direction of travel, or null on a path of one point. */
  dir: Point | null;
}

function along(path: readonly Point[], fraction: number): PathPoint {
  if (path.length === 1) return { pos: path[0]!, dir: null };
  let remaining = pathLength(path) * Math.min(Math.max(fraction, 0), 1);
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!;
    const b = path[i]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (remaining <= len || i === path.length - 1) {
      const u = len === 0 ? 0 : Math.min(remaining / len, 1);
      return {
        pos: [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u],
        dir: len === 0 ? null : [(b[0] - a[0]) / len, (b[1] - a[1]) / len],
      };
    }
    remaining -= len;
  }
  return { pos: path[path.length - 1]!, dir: null };
}

/** Where the script puts the person at loop time `t`; the door once they have left. Null while absent. */
function scriptedPosition(script: Script, t: number): Point | null {
  if (t >= script.walkOutEnd) return DOOR;
  const seg = script.segs.find((x) => t >= x.start && t < x.end);
  if (!seg) return null;
  return along(seg.path, (t - seg.start) / (seg.end - seg.start)).pos;
}

/** Same angle convention as bearing: 0 = straight ahead (+y), clockwise positive. */
const angleDeg = (x: number, y: number): number => Math.round(((Math.atan2(x, y) * 180) / Math.PI) * 10) / 10;

export interface PersonSample {
  x: number;
  y: number;
  moving: boolean;
  speedMms: number;
  /** Direction of travel in degrees (bearing convention); null when not moving. */
  headingDeg: number | null;
  /** Where the person is expected over the next 2 s, every 0.5 s (PREDICTED_PATH_POINTS points). */
  predicted: Point[];
  /** Seconds since the person last moved; 0 while moving. */
  stillS: number;
  zoneId: string | null;
  zoneKind: 'rest' | 'exit' | 'other' | null;
  /** The habits place they are at (within AT_PLACE_MM), or null. */
  placeId: string | null;
}

export interface BaseAlert {
  level: 'normal' | 'warning' | 'emergency';
  reason: AlertReason | null;
  /** Where the concern is: where they stand still, or where they were last seen. Null for a sensor alert and when normal. */
  location: Point | null;
  /** Identifies one episode of one cause. */
  episode: string | null;
  /** Script time (absolute, seconds) the current level began. */
  sinceT: number | null;
  /** Script time a warning turns into an emergency by itself; null when normal or already an emergency. */
  escalatesT: number | null;
}

export interface HabitsFrame {
  status: 'learning' | 'ready';
  /** Null while learning, while away from every place, and when nobody is there. */
  likelyNext: { place_id: string; probability: number } | null;
}

export interface DoorFrame {
  online: boolean;
  blocked: boolean;
  /** Running count since the mock started. */
  crossings: number;
  /** Script time (absolute, seconds) of the last crossing, or null. */
  lastCrossingT: number | null;
}

/**
 * The mock's one door sensor sits at the doorway. The scripted person passes through it twice a
 * loop: just after stepping in, and just before the end of the walk out. The sensor only knows that
 * someone crossed, not which way.
 */
export const MOCK_DOOR = { id: 1, name: 'Room door' } as const;
/** The sensor reads "blocked" for about this long (REAL seconds) around a crossing. */
const DOOR_BLOCKED_S = 0.5;

export interface Frame {
  door: DoorFrame;
  habits: HabitsFrame;
  T: number;
  loopIndex: number;
  loopT: number;
  roomLearning: boolean;
  lidarOnline: boolean;
  radarOnline: boolean;
  person: PersonSample | null;
  radar: { occupancy: Occupancy; heart: number | null; breath: number | null; distanceMm: number | null };
  alert: BaseAlert;
}

const placeAt = (x: number, y: number): HabitPlace | undefined =>
  MOCK_PLACES.find((pl) => Math.hypot(pl.x_mm - x, pl.y_mm - y) <= AT_PLACE_MM);
/** The habits place within reach of a point, if any. */
export const placeNear = placeAt;

const round1 = (n: number): number => Math.round(n * 10) / 10;
const TAU = Math.PI * 2;
/** Slowly varying, inside 62-78 bpm and 12-18 breaths/min. */
const heartAt = (T: number): number => round1(70 + 5 * Math.sin((TAU * T) / 37) + 2 * Math.sin((TAU * T) / 11));
const breathAt = (T: number): number => round1(15 + 2.2 * Math.sin((TAU * T) / 23) + 0.6 * Math.sin((TAU * T) / 7));

const NORMAL: BaseAlert = { level: 'normal', reason: null, location: null, episode: null, sinceT: null, escalatesT: null };

function zoneOf(config: Config, x: number, y: number): Pick<PersonSample, 'zoneId' | 'zoneKind'> {
  const z = config.zones.find((zone) => pointInPolygon([x, y], zone.polygon));
  return z ? { zoneId: z.id, zoneKind: z.kind } : { zoneId: null, zoneKind: null };
}

/** Alert for a sensor that has been offline for `elapsed` script seconds: a warning, then an emergency by itself after T2. */
function offlineAlert(config: Config, episode: string, startT: number, elapsed: number): BaseAlert {
  const T2 = config.escalationS;
  return elapsed >= T2
    ? { level: 'emergency', reason: 'sensor_offline', location: null, episode, sinceT: startT + T2, escalatesT: null }
    : { level: 'warning', reason: 'sensor_offline', location: null, episode, sinceT: startT, escalatesT: startT + T2 };
}

/**
 * What the world looks like `T` script-seconds after the mock started. `speed` is the script
 * speed-up: the predicted path looks 0.5 s, 1 s, 1.5 s and 2 s ahead in REAL time, which is
 * `speed` times as far ahead in script time.
 */
export function sampleFrame(config: Config, scenario: Scenario, T: number, speed = 1): Frame {
  const emptyRadar = { occupancy: 'vacant' as Occupancy, heart: null, breath: null, distanceMm: null };

  if (scenario === 'offline') {
    return {
      door: { online: false, blocked: false, crossings: 0, lastCrossingT: null },
      habits: { status: 'ready', likelyNext: null }, // the last known habits; nobody can be located
      T, loopIndex: 0, loopT: T, roomLearning: true, lidarOnline: false, radarOnline: false, person: null,
      radar: { ...emptyRadar, occupancy: 'unknown' },
      alert: offlineAlert(config, '0:offline', 0, T),
    };
  }
  if (scenario === 'idle') {
    return {
      door: { online: true, blocked: false, crossings: 0, lastCrossingT: null },
      habits: { status: 'ready', likelyNext: null },
      T, loopIndex: 0, loopT: T, roomLearning: T < buildTimeline(config).learnS, lidarOnline: true, radarOnline: true, person: null,
      radar: emptyRadar, alert: NORMAL,
    };
  }

  const loopS = loopSeconds(config, scenario);
  const loopIndex = Math.floor(T / loopS);
  const loopT = T - loopIndex * loopS;
  const base = loopIndex * loopS;
  const script = scenario === 'fall' ? fallScript(config) : demoScript(config, loopIndex);
  const ev = script.event;

  // door: two crossings per loop (just after stepping in, and just before stepping out)
  const crossingTimes = Array.from({ length: loopIndex + 1 }, (_, i) => script.crossings.map((c) => i * loopS + c)).flat();
  const passed = crossingTimes.filter((c) => c <= T);
  const halfBlocked = (DOOR_BLOCKED_S / 2) * speed;
  const door: DoorFrame = {
    online: true,
    blocked: crossingTimes.some((c) => Math.abs(T - c) <= halfBlocked),
    crossings: passed.length,
    lastCrossingT: passed.length ? passed[passed.length - 1]! : null,
  };
  const radarOnline = !(script.radarOffline && loopT >= script.radarOffline[0] && loopT < script.radarOffline[1]);

  let person: PersonSample | null = null;
  let stillStart: number | null = null;
  const seg = script.segs.find((x) => loopT >= x.start && loopT < x.end);
  if (seg) {
    const duration = seg.end - seg.start;
    const moving = seg.path.length > 1;
    const here = along(seg.path, (loopT - seg.start) / duration);
    const [px, py] = here.pos;
    // a few mm of tracking jitter so the dot is alive
    const x = Math.round(px + 4 * Math.sin(T * 1.7));
    const y = Math.round(py + 4 * Math.cos(T * 1.3));
    const predicted: Point[] = [];
    for (let k = 1; k <= PREDICTED_PATH_POINTS; k++) {
      const ahead = scriptedPosition(script, loopT + k * PREDICTED_PATH_STEP_S * speed) ?? here.pos;
      // mostly right: a little noise that grows with the horizon and with how far they are expected to go
      const amp = 3 * k + 0.03 * Math.hypot(ahead[0] - px, ahead[1] - py);
      predicted.push([Math.round(ahead[0] + amp * Math.sin(T * 2.1 + k * 1.9)), Math.round(ahead[1] + amp * Math.cos(T * 1.6 + k * 2.3))]);
    }
    person = {
      x, y, moving, predicted,
      headingDeg: moving && here.dir ? angleDeg(here.dir[0], here.dir[1]) : null,
      speedMms: moving ? Math.round(pathLength(seg.path) / duration) : 0,
      stillS: moving ? 0 : loopT - seg.start,
      ...zoneOf(config, x, y),
      placeId: placeAt(x, y)?.id ?? null,
    };
    if (!moving) stillStart = seg.start;
  }

  // Not seen between the last sighting and the reappearance: the person is below the LiDAR's plane.
  const lost = loopT >= ev.lostT && loopT < ev.reappearT;

  let occupancy: Occupancy = 'vacant';
  let radar: Frame['radar'];
  if (!radarOnline) {
    radar = { occupancy: 'unknown', heart: null, breath: null, distanceMm: null };
  } else if (lost) {
    // Someone may be on the floor out of the radar's zone: it is not sure there is nobody, and no numbers are made up.
    radar = { occupancy: 'unknown', heart: null, breath: null, distanceMm: null };
  } else if (person === null) {
    radar = { ...emptyRadar };
  } else {
    const locked = person.zoneKind === 'rest' && !person.moving && person.stillS >= config.mock.vitalsLockS;
    occupancy = locked ? 'occupied' : 'unknown';
    radar = locked
      ? { occupancy, heart: heartAt(T), breath: breathAt(T), distanceMm: Math.round(Math.hypot(person.x, person.y)) }
      : { occupancy, heart: null, breath: null, distanceMm: null };
  }

  const T1 = config.stillnessWarnS;
  const T2 = config.escalationS;
  let alert: BaseAlert = NORMAL;
  if (script.radarOffline && !radarOnline) {
    alert = offlineAlert(config, `${loopIndex}:offline`, base + script.radarOffline[0], loopT - script.radarOffline[0]);
  } else if (loopT >= ev.alertFromT && loopT < ev.alertToT) {
    const episode = `${loopIndex}:${ev.kind}`;
    alert =
      ev.kind === 'fall'
        ? { level: 'emergency', reason: 'fall', location: ev.location, episode, sinceT: base + ev.alertFromT, escalatesT: null }
        : // possible_fall is only ever a warning and does not escalate
          { level: 'warning', reason: 'possible_fall', location: ev.location, episode, sinceT: base + ev.alertFromT, escalatesT: null };
  } else if (person && !person.moving && person.zoneKind !== 'rest' && stillStart !== null && loopT < script.stillRuleEnd) {
    const episode = `${loopIndex}:still`;
    const location = script.stillSpot;
    if (person.stillS >= T1 + T2) {
      alert = { level: 'emergency', reason: 'still_too_long', location, episode, sinceT: base + stillStart + T1 + T2, escalatesT: null };
    } else if (person.stillS >= T1) {
      alert = { level: 'warning', reason: 'still_too_long', location, episode, sinceT: base + stillStart + T1, escalatesT: base + stillStart + T1 + T2 };
    }
  }

  const habitsLearning = script.relearnsEveryLoop && loopT < HABITS_LEARN_S;
  let likelyNext: HabitsFrame['likelyNext'] = null;
  if (!habitsLearning && person) {
    const here = person.placeId;
    likelyNext = here ? (NEXT_FROM[here] ?? null) : null;
  }

  return {
    door,
    habits: { status: habitsLearning ? 'learning' : 'ready', likelyNext },
    T, loopIndex, loopT,
    roomLearning: script.relearnsEveryLoop ? loopT < script.learnS : T < script.learnS,
    lidarOnline: true, radarOnline, person, radar, alert,
  };
}
