/**
 * The single person track: association, presence hysteresis, Kalman filter, stillness.
 *
 * Presence: a new candidate needs `confirm_hits` associated scans (missing at most
 * `tentative_max_misses` in a row) before `present` turns true, so one noisy scan never creates a
 * person. A confirmed person is dropped only after `absent_after_ms` without an associated cluster,
 * so one or two missed scans never drop them (the filter coasts meanwhile).
 *
 * Association: single target. With a track, the cluster nearest the predicted position inside the
 * gate (gate_mm + 2 sigma of the predicted position); a second blob outside the gate is ignored.
 * Without a track, the widest valid cluster starts a candidate.
 *
 * still_s (the alert rules depend on it): an anchor point is set at the filtered position when the
 * track starts. On every scan with an associated cluster, if the filtered position is more than
 * `still_radius_mm` from the anchor, the anchor moves to the current position and its time resets.
 * still_s = time since the anchor was last reset. While walking it stays below still_radius / speed
 * (0.25 s at 1 m/s); jitter of a still person (filtered, ~10-30 mm) stays far inside the radius.
 * A person who was already still when the track started counts from the start of the track (a lower bound).
 */
import type { TrackerConfig } from './config.js';
import type { Cluster } from './detect.js';
import { CVKalman } from './kalman.js';

export interface TrackState {
  t: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export type TrackPhase = 'none' | 'tentative' | 'confirmed';


export class Track {
  phase: TrackPhase = 'none';
  /** Increments each time a new candidate starts, so consumers can tell tracks apart. */
  id = 0;
  history: TrackState[] = [];
  lastT: number | null = null;
  private kf: CVKalman | null = null;
  private hits = 0;
  private misses = 0;
  private lastHitT = 0;
  private anchor = { x: 0, y: 0, t: 0 };

  constructor(private readonly cfg: TrackerConfig) {}

  drop(): void {
    this.phase = 'none';
    this.kf = null;
    this.history = [];
    this.hits = 0;
    this.misses = 0;
  }

  /** Clock reset: forget the track and the time base. */
  resetClock(): void {
    this.drop();
    this.lastT = null;
  }

  get state(): TrackState | null {
    if (!this.kf || this.lastT === null) return null;
    return { t: this.lastT, x: this.kf.x, y: this.kf.y, vx: this.kf.vx, vy: this.kf.vy };
  }

  get stillS(): number | null {
    if (!this.kf || this.lastT === null) return null;
    return Math.max(0, (this.lastT - this.anchor.t) / 1000);
  }

  private measVar(range: number): number {
    const c = this.cfg;
    return c.kf_meas_sigma_mm ** 2 + (c.kf_meas_sigma_range_frac * range) ** 2;
  }

  /** One scan at effective time t (ms) with the valid clusters of that scan. */
  step(t: number, clusters: readonly Cluster[]): void {
    const c = this.cfg;
    if (this.lastT !== null && (t <= this.lastT || t - this.lastT > c.max_dt_ms)) this.drop();
    const dtS = this.lastT === null ? 0 : (t - this.lastT) / 1000;
    this.lastT = t;

    if (!this.kf) {
      const start = widest(clusters);
      if (start) this.start(t, start);
      return;
    }

    this.kf.predict(dtS);
    const gate = c.gate_mm + 2 * Math.sqrt(this.kf.posVar);
    let best: Cluster | null = null;
    let bestD = Infinity;
    for (const cl of clusters) {
      const d = Math.hypot(cl.x - this.kf.x, cl.y - this.kf.y);
      if (d <= gate && d < bestD) {
        best = cl;
        bestD = d;
      }
    }

    if (best) {
      this.kf.update(best.x, best.y, this.measVar(best.range));
      this.hits++;
      this.misses = 0;
      this.lastHitT = t;
      if (this.phase === 'tentative' && this.hits >= c.confirm_hits) this.phase = 'confirmed';
      if (Math.hypot(this.kf.x - this.anchor.x, this.kf.y - this.anchor.y) > c.still_radius_mm) {
        this.anchor = { x: this.kf.x, y: this.kf.y, t };
      }
    } else {
      this.misses++;
      const lost = this.phase === 'tentative' ? this.misses > c.tentative_max_misses : t - this.lastHitT > c.absent_after_ms;
      if (lost) {
        this.drop();
        const start = widest(clusters);
        if (start) this.start(t, start);
        return;
      }
    }
    this.pushHistory();
  }

  private start(t: number, cl: Cluster): void {
    const c = this.cfg;
    this.kf = new CVKalman(cl.x, cl.y, this.measVar(cl.range), c.kf_init_speed_sigma_mms ** 2, c.kf_accel_sigma_mms2 ** 2);
    this.phase = c.confirm_hits <= 1 ? 'confirmed' : 'tentative';
    this.id++;
    this.hits = 1;
    this.misses = 0;
    this.lastHitT = t;
    this.anchor = { x: cl.x, y: cl.y, t };
    this.history = [];
    this.pushHistory();
  }

  private pushHistory(): void {
    const s = this.state;
    if (!s) return;
    this.history.push(s);
    while (this.history.length > 2 && this.history[0]!.t < s.t - (this.cfg.learned_history_s + 1.5) * 1000) this.history.shift();
  }
}

function widest(clusters: readonly Cluster[]): Cluster | null {
  let best: Cluster | null = null;
  for (const c of clusters) if (!best || c.width > best.width) best = c;
  return best;
}
