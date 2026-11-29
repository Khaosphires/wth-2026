/**
 * Simulated hub recordings for tests and for a bench rehearsal with no hardware: contract-A lines
 * (scan, radar, status, door) generated with the tracker package's LiDAR scan simulator and walker.
 * Everything here is INVENTED (no real sensor was involved); it exists to prove the serve path.
 *
 * Two scenarios, both in the room below (device at the origin, +y forward):
 * - `demo`: empty room for 12 s (the tracker learns it in 10 s); a person appears in the doorway
 *   (door crossing), walks to a spot outside every zone and stands still (42 s by default:
 *   long enough for a warning at T1 = 20 s and an emergency T2 = 15 s later), walks to the chair (a `rest` zone) and sits 45 s,
 *   with the radar going silent for 6 s during the sit (one sensor dropout), then walks out through the
 *   doorway (door crossing). Radar lines alongside, `occupied` only when still within 1.5 m in its beam.
 * - `fall`: after the empty room, a person walks to open floor, stands 2 s, the radar reports a sudden
 *   movement (motion 120, the fall package's own demo value) and the torso leaves the LiDAR plane for
 *   10 s; then they are up at the same spot for 11 s and walk out. This follows the timings and radar
 *   values of packages/fall/test/demo.test.ts, in the tracker's simulated room.
 */
import type { HubLine, Point } from '@wth/contract';
import { makeRng, peopleFromTrajectory, rect, ScanSimulator, scanSequence, trajectoryEndMs, truthAt, walk, type Trajectory, type World } from '@wth/tracker/sim';

export type ScenarioKind = 'demo' | 'fall';

export interface ScenarioOptions {
  kind: ScenarioKind;
  /** The LiDAR mounting the scans are generated with (the server's `tracker` config). */
  mount: { lidar_zero_offset_deg: number; lidar_clockwise: boolean };
  seed?: number;
  /** demo: seconds still at the spot. Default 42 (T1 20 + T2 15 + 7 with the default config). */
  spotDwellS?: number;
}

export interface Interval {
  startMs: number;
  endMs: number;
}

export interface Scenario {
  kind: ScenarioKind;
  /** Hub lines in order, with hub `ms`. */
  lines: HubLine[];
  /** Where the person really is (torso centre, mm) at hub time `ms`, or null when not in the LiDAR plane. */
  truthAt(ms: number): Point | null;
  /** Hub ms of the events a test checks. */
  marks: {
    firstMs: number;
    lastMs: number;
    enterMs: number;
    exitMs: number;
    /** demo: the still stop outside every zone; fall: the stand before the drop (2 s) plus after (11 s). */
    spotStop: Interval;
    spot: Point;
    /** demo only. */
    chairStop: Interval | null;
    /** demo: radar silent. */
    radarDropout: Interval | null;
    /** fall: the torso is below the plane. */
    down: Interval | null;
    /** fall: the sudden-motion radar line. */
    dropMs: number | null;
  };
}

export const SIM_WORLD: World = {
  walls: rect(-2500, -600, 2500, 4200),
  furniture: [rect(1600, 3500, 2400, 4150), rect(-2450, 3200, -2100, 4150)],
};
export const DOORWAY: Point = [-1750, 2200];
export const SPOT: Point = [900, 2300];
export const CHAIR: Point = [0, 650];
export const FALL_SPOT: Point = [700, 1900];

const HUB_START_MS = 1000;
const EMPTY_LEAD_MS = 12_000;
const TAIL_MS = 8000;
const RADAR_PERIOD_MS = 250;
const STATUS_PERIOD_MS = 1000;
const RADAR_RANGE_MM = 1500;
const RADAR_HALF_BEAM_DEG = 60;
const RADAR_LOCK_S = 3;

interface Plan {
  tr: Trajectory;
  hidden: Interval | null;
  radarDropout: Interval | null;
  dropMs: number | null;
}

function plan(kind: ScenarioKind, seed: number, spotDwellS: number): Plan {
  const rng = makeRng(seed);
  const wp = { cruise: 900, accel: 1000, turnRateDeg: 180, radius: 170 };
  const enter = HUB_START_MS + EMPTY_LEAD_MS;
  if (kind === 'demo') {
    const tr = walk(DOORWAY, [
      { target: SPOT, dwellS: spotDwellS, label: 'spot' },
      { target: CHAIR, dwellS: 45, label: 'chair' },
      { target: DOORWAY, dwellS: 0.3, label: 'door' },
    ], wp, rng, enter, 0);
    const chair = tr.stops.find((s) => s.label === 'chair')!;
    const start = chair.startMs + 15_000;
    return { tr, hidden: null, radarDropout: { startMs: start, endMs: start + 6000 }, dropMs: null };
  }
  const tr = walk(DOORWAY, [
    { target: FALL_SPOT, dwellS: 2 + 10 + 11, label: 'spot' },
    { target: DOORWAY, dwellS: 0.3, label: 'door' },
  ], wp, rng, enter, 0);
  const stop = tr.stops.find((s) => s.label === 'spot')!;
  const drop = stop.startMs + 2000;
  return { tr, hidden: { startMs: drop + 100, endMs: drop + 10_100 }, radarDropout: null, dropMs: drop };
}

const inside = (t: number, i: Interval | null): boolean => i !== null && t >= i.startMs && t < i.endMs;

export function buildScenario(opts: ScenarioOptions): Scenario {
  const seed = opts.seed ?? 3;
  const p = plan(opts.kind, seed, opts.spotDwellS ?? 42);
  const tr = p.tr;
  const trStart = tr.samples[0]!.t;
  const trEnd = trajectoryEndMs(tr);
  const lastMs = trEnd + TAIL_MS;
  const people = peopleFromTrajectory(tr);
  const peopleAt = (t: number) => (inside(t, p.hidden) ? [] : people(t));
  const truth = (t: number): Point | null => {
    if (t < trStart || t > trEnd || inside(t, p.hidden)) return null;
    const s = truthAt(tr, t);
    return [s.x, s.y];
  };

  const sim = new ScanSimulator(SIM_WORLD, { seed: seed * 31 + 7, mount: opts.mount });
  const lines: HubLine[] = [];
  for (const scan of scanSequence(sim, HUB_START_MS, lastMs - HUB_START_MS, peopleAt)) {
    lines.push({ t: 'scan', ms: scan.ms, mm: [...scan.mm] });
  }

  // radar, 4 a second
  let frames = 0;
  let lastMovingMs = -Infinity;
  const radarTimes: number[] = [];
  for (let t = HUB_START_MS; t <= lastMs; t += RADAR_PERIOD_MS) {
    const pos = truth(t);
    const s = pos ? truthAt(tr, t) : null;
    if (s && s.moving) lastMovingMs = t;
    frames += 3;
    if (inside(t, p.radarDropout)) continue;
    radarTimes.push(t);
    let line: HubLine;
    if (p.dropMs !== null && t >= p.dropMs && t < p.dropMs + RADAR_PERIOD_MS) {
      line = radar(t, frames, 'vacant', null, 1, 120); // the sudden movement (packages/fall/test/demo.test.ts)
    } else if (!pos || !s) {
      line = radar(t, frames, 'vacant', null, 0, 0);
    } else {
      const dist = Math.hypot(pos[0], pos[1]);
      const bearing = (Math.atan2(pos[0], pos[1]) * 180) / Math.PI;
      const stillFor = (t - Math.max(lastMovingMs, trStart)) / 1000;
      const locked = dist <= RADAR_RANGE_MM && Math.abs(bearing) <= RADAR_HALF_BEAM_DEG && !s.moving && stillFor >= RADAR_LOCK_S;
      line = radar(t, frames, locked ? 'occupied' : 'vacant', locked ? pos : null, 1, s.moving ? 35 : 0);
    }
    lines.push(line);
  }

  // door crossings: stepping out of the doorway at the start, reaching it at the end
  const crossings = [trStart + 300, trEnd - 200];
  crossings.forEach((ms, i) => lines.push({ t: 'door', ms: Math.round(ms), door: 1, crossings: i + 1 }));

  // status, once a second; radar_age_ms from the radar lines actually sent
  for (let t = HUB_START_MS; t <= lastMs; t += STATUS_PERIOD_MS) {
    let lastR: number | null = null;
    for (const r of radarTimes) if (r <= t) lastR = r;
    const lastDoor = Math.max(HUB_START_MS, ...crossings.filter((c) => c <= t));
    lines.push({
      t: 'status', ms: t, lidar: true, lidar_hz: 6, lidar_baud: 115200, radar_paired: true,
      radar_age_ms: lastR === null ? null : t - lastR,
      doors: [{ id: 1, age_ms: Math.min(400, t - lastDoor), blocked: crossings.some((c) => Math.abs(c - t) < 250) }],
      fw: '0.2.0',
    });
  }

  // by time; at the same ms: radar, status, door, scan (so the first status already sees a radar frame)
  const order: Record<HubLine['t'], number> = { radar: 0, status: 1, door: 2, scan: 3 };
  lines.sort((a, b) => a.ms - b.ms || order[a.t] - order[b.t]);

  const spotStop = tr.stops.find((s) => s.label === 'spot')!;
  const chair = tr.stops.find((s) => s.label === 'chair') ?? null;
  return {
    kind: opts.kind,
    lines,
    truthAt: truth,
    marks: {
      firstMs: lines[0]!.ms,
      lastMs: lines[lines.length - 1]!.ms,
      enterMs: trStart,
      exitMs: trEnd,
      spotStop: { startMs: spotStop.startMs, endMs: spotStop.endMs },
      spot: opts.kind === 'demo' ? SPOT : FALL_SPOT,
      chairStop: chair ? { startMs: chair.startMs, endMs: chair.endMs } : null,
      radarDropout: p.radarDropout,
      down: p.hidden,
      dropMs: p.dropMs,
    },
  };
}

function radar(ms: number, frames: number, occ: 'occupied' | 'vacant', at: Point | null, targets: number, motion: number): HubLine {
  const occupied = occ === 'occupied' && at !== null;
  return {
    t: 'radar', ms, node: 1, occ,
    heart: occupied ? 68 + ((ms / 1000) % 5) : null,
    breath: occupied ? 14 + ((ms / 3000) % 2) : null,
    dist_mm: occupied ? Math.round(Math.hypot(at[0], at[1])) : null,
    tx_mm: occupied ? Math.round(at[0]) : null,
    ty_mm: occupied ? Math.round(at[1]) : null,
    targets, motion, frames,
  };
}

/** One JSON object per line, as the hub sends them (and as `--replay` and the tracker's `train` read them). */
export function toJsonl(lines: readonly HubLine[]): string {
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}
