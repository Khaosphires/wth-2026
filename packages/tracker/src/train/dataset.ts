/**
 * Training windows, built by running THIS tracker over scans (synthetic or recorded), so the model
 * learns from exactly what it will see at run time.
 *
 * One window per scan where the person is confirmed, moving (speed >= heading_min_speed_mms), has
 * enough history, and stays tracked (same track id) for the next 2 s.
 * Target: the tracker's OWN filtered positions 0.5/1/1.5/2 s later (the only target that exists for
 * real recordings). On synthetic data the true positions are stored too, for evaluation only.
 */
import type { TrackerConfig } from '../config.js';
import type { HabitModel } from '../habits/model.js';
import { computeFeatures } from '../predict/features.js';
import { PersonTracker } from '../tracker.js';
import type { TrackState } from '../track.js';
import { HORIZONS_S, type Point, type ScanLine } from '../types.js';
import type { MlpWeights } from '../predict/mlp.js';

export type SegmentLabel = 'straight' | 'turning' | 'stopping';

export interface Window {
  t: number;
  state: TrackState;
  base: number[];
  withHabit: number[];
  /** Tracker's own later filtered positions. */
  target: Point[];
  /** Simulator truth at t + h (synthetic only). */
  truth: Point[] | null;
  label: SegmentLabel | null;
  /** Data group (file or trajectory) for splitting. */
  group: string;
}

export interface TruthFn {
  (tMs: number): { x: number; y: number; vx: number; vy: number; moving: boolean } | null;
}

interface FrameRec {
  t: number;
  id: number;
  confirmed: boolean;
  state: TrackState | null;
  base: number[] | null;
  withHabit: number[] | null;
}

export interface RunResult {
  windows: Window[];
  /** Minutes with a confirmed track. */
  trackMinutes: number;
  scans: number;
}

function interpState(frames: readonly FrameRec[], from: number, t: number): TrackState | null {
  for (let j = from; j < frames.length - 1; j++) {
    const a = frames[j]!;
    const b = frames[j + 1]!;
    if (a.t <= t && t <= b.t && a.state && b.state) {
      const u = (t - a.t) / (b.t - a.t);
      return { t, x: a.state.x + (b.state.x - a.state.x) * u, y: a.state.y + (b.state.y - a.state.y) * u, vx: 0, vy: 0 };
    }
  }
  return null;
}

/** Angle between two velocity vectors in degrees. */
function turnDeg(ax: number, ay: number, bx: number, by: number): number {
  const d = Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
  return Math.abs((d * 180) / Math.PI);
}

export function labelSegment(truth: TruthFn, t: number): SegmentLabel | null {
  const a = truth(t);
  const b = truth(t + 2000);
  if (!a || !b) return null;
  for (let s = 100; s <= 2000; s += 100) {
    const m = truth(t + s);
    if (!m || !m.moving) return 'stopping';
  }
  if (!a.moving) return 'stopping';
  return turnDeg(a.vx, a.vy, b.vx, b.vy) > 30 ? 'turning' : 'straight';
}

export interface RunOptions {
  truth?: TruthFn;
  habits?: HabitModel | null;
  weights?: MlpWeights | null;
  group: string;
}

/** Run the tracker over a scan sequence and cut windows. */
export function runAndCut(scans: Iterable<ScanLine>, cfg: Partial<TrackerConfig>, opts: RunOptions): RunResult {
  const trk = new PersonTracker({ config: cfg, weights: opts.weights ?? null, habits: opts.habits ?? null });
  const c = trk.config;
  const frames: FrameRec[] = [];
  let n = 0;
  let trackMs = 0;
  let prevT: number | null = null;
  for (const scan of scans) {
    n++;
    trk.onScan(scan);
    const f = trk.frame;
    if (!f || trk.room.status !== 'ready') continue;
    if (f.confirmed && prevT !== null && f.t - prevT < 2000) trackMs += f.t - prevT;
    prevT = f.t;
    let base: number[] | null = null;
    let withHabit: number[] | null = null;
    if (f.confirmed && f.state && Math.hypot(f.state.vx, f.state.vy) >= c.heading_min_speed_mms) {
      const ctx = { history: f.history, outline: trk.room.outline, historyS: c.learned_history_s, habit: trk.habitTarget() };
      base = computeFeatures(ctx, false);
      withHabit = computeFeatures(ctx, true);
    }
    frames.push({ t: f.t, id: f.trackId, confirmed: f.confirmed, state: f.state, base, withHabit });
  }
  opts.habits?.endStop();

  const windows: Window[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    if (!f.base || !f.withHabit || !f.state) continue;
    let ok = true;
    let j = i + 1;
    for (; j < frames.length && frames[j - 1]!.t < f.t + 2000; j++) {
      if (!frames[j]!.confirmed || frames[j]!.id !== f.id) {
        ok = false;
        break;
      }
    }
    if (!ok || frames[j - 1]!.t < f.t + 2000) continue;
    const target: Point[] = [];
    for (const h of HORIZONS_S) {
      const s = interpState(frames, i, f.t + h * 1000);
      if (!s) {
        ok = false;
        break;
      }
      target.push([s.x, s.y]);
    }
    if (!ok) continue;
    let truth: Point[] | null = null;
    let label: SegmentLabel | null = null;
    if (opts.truth) {
      const tf = opts.truth;
      const pts = HORIZONS_S.map((h) => tf(f.t + h * 1000));
      if (pts.some((p) => !p)) continue;
      truth = pts.map((p) => [p!.x, p!.y] as Point);
      label = labelSegment(tf, f.t);
      if (!label) continue;
    }
    windows.push({ t: f.t, state: f.state, base: f.base, withHabit: f.withHabit, target, truth, label, group: opts.group });
  }
  return { windows, trackMinutes: trackMs / 60000, scans: n };
}

/** Parse a hub .jsonl recording into scan lines (other line types and bad lines are skipped). */
export function parseRecording(text: string): { scans: ScanLine[]; skipped: number } {
  const scans: ScanLine[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    try {
      const o = JSON.parse(s) as { t?: unknown; ms?: unknown; mm?: unknown };
      if (o.t === 'scan' && typeof o.ms === 'number' && Array.isArray(o.mm) && o.mm.length === 720 && o.mm.every((v) => Number.isInteger(v) && v >= 0)) {
        scans.push({ t: 'scan', ms: o.ms, mm: o.mm as number[] });
      } else if (o.t === 'scan') skipped++;
    } catch {
      skipped++;
    }
  }
  return { scans, skipped };
}
