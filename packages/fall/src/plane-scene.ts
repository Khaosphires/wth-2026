/**
 * Port of `PlaneScene` from the original FallDetector.h: learns the empty scan plane per
 * one-degree bin and segments what is new. Same order of operations as the header.
 *
 * Differences forced by TypeScript (also listed in the README):
 * - Arithmetic is float64, not float32. Threshold comparisons can differ only for values
 *   within float32 rounding of a threshold.
 * - `torsos` is a growable array of at most kMaxTorsos entries instead of a fixed C array
 *   plus a count; `torsoCount` is kept and always equals `torsos.length`.
 */
import { kLidarBins, kMaxTorsos, PlaneSceneK as K } from './config.js';
import { markAt, sub } from './time.js';

export interface LidarScan {
  /** nearest return per bin, 0 = no return (360 one-degree bins) */
  rangeMm: Uint16Array;
  /** returns with a nonzero distance */
  samples: number;
  /** time the revolution finished */
  at: number;
}

export interface PlaneCluster {
  /** centroid, metres, LiDAR frame */
  cx: number;
  cy: number;
  /** extent along principal axis, metres */
  length: number;
  points: number;
  /** angular span, inclusive, may wrap past 359 */
  firstBin: number;
  lastBin: number;
}

export interface PlaneSummary {
  /** background learned and scan usable */
  valid: boolean;
  torsoCount: number;
  torsos: PlaneCluster[];
  foregroundPoints: number;
  at: number;
}

export function emptySummary(): PlaneSummary {
  return { valid: false, torsoCount: 0, torsos: [], foregroundPoints: 0, at: 0 };
}

/** What the background may absorb this scan. */
export type Absorb =
  /** a fall is pending or latched: freeze everything */
  | 'none'
  /** only foreground that is not torso-shaped (moved furniture) */
  | 'objects'
  /** the radar has sensed nobody for a long time: torso-sized objects too */
  | 'all';

export class PlaneScene {
  private readonly background_ = new Uint16Array(kLidarBins);
  private readonly closerSince_ = new Uint32Array(kLidarBins);
  private readonly fartherSince_ = new Uint32Array(kLidarBins);
  private learned_ = false;
  private started_ = false;
  private absorb_: Absorb = 'objects';
  private startedAt_ = 0;
  // Scratch kept off the Arduino loop stack (8 KB on ESP32).
  private readonly foreground_ = new Uint8Array(kLidarBins);
  private readonly torsoBin_ = new Uint8Array(kLidarBins);
  private readonly xs_ = new Float64Array(kLidarBins);
  private readonly ys_ = new Float64Array(kLidarBins);
  private readonly bins_ = new Uint16Array(kLidarBins);

  learned(): boolean {
    return this.learned_;
  }

  setAbsorb(mode: Absorb): void {
    this.absorb_ = mode;
  }

  update(scan: LidarScan): PlaneSummary {
    const out = emptySummary();
    out.at = scan.at;
    if (!this.started_) {
      this.started_ = true;
      this.startedAt_ = scan.at;
    }
    if (!this.learned_) {
      // The farthest return per bin is the empty room once people step aside.
      for (let i = 0; i < kLidarBins; ++i)
        this.background_[i] = Math.max(this.background_[i]!, scan.rangeMm[i]!);
      if (sub(scan.at, this.startedAt_) >= K.kLearnMs) this.learned_ = true;
      return out;
    }
    for (let i = 0; i < kLidarBins; ++i) {
      const r = scan.rangeMm[i]!;
      const bg = this.background_[i]!;
      const fg = r !== 0 && (bg === 0 || r + K.kForegroundMarginMm < bg);
      this.foreground_[i] = fg ? 1 : 0;
      if (fg) {
        ++out.foregroundPoints;
        if (!this.closerSince_[i]) this.closerSince_[i] = markAt(scan.at);
      } else {
        this.closerSince_[i] = 0;
      }
      if (r && bg && r > bg + K.kForegroundMarginMm) {
        if (!this.fartherSince_[i]) this.fartherSince_[i] = markAt(scan.at);
        if (sub(scan.at, this.fartherSince_[i]!) >= K.kRevealMs) {
          this.background_[i] = r;
          this.fartherSince_[i] = 0;
        }
      } else {
        this.fartherSince_[i] = 0;
      }
    }
    this.segment(scan, out);
    this.absorbStill(scan, out);
    out.valid = true;
    return out;
  }

  background(bin: number): number {
    return this.background_[bin % kLidarBins]!;
  }

  private absorbStill(scan: LidarScan, out: PlaneSummary): void {
    if (this.absorb_ === 'none') return;
    // Never absorb a still person while anyone may be present: that would make
    // their torso "vanish" after ten minutes of sitting quietly.
    this.torsoBin_.fill(0);
    for (const c of out.torsos)
      for (let b = c.firstBin; ; b = (b + 1) % kLidarBins) {
        this.torsoBin_[b] = 1;
        if (b === c.lastBin) break;
      }
    for (let i = 0; i < kLidarBins; ++i) {
      if (!this.foreground_[i] || !this.closerSince_[i]) continue;
      if (this.torsoBin_[i] && this.absorb_ !== 'all') continue;
      if (sub(scan.at, this.closerSince_[i]!) >= K.kAbsorbMs) {
        this.background_[i] = scan.rangeMm[i]!;
        this.closerSince_[i] = 0;
      }
    }
  }

  private static point(scan: LidarScan, bin: number): [number, number] {
    const a = (bin + 0.5) * 0.017453292;
    const r = scan.rangeMm[bin]! * 0.001;
    return [r * Math.cos(a), r * Math.sin(a)];
  }

  private segment(scan: LidarScan, out: PlaneSummary): void {
    // Start after two consecutive non-foreground bins: one-bin holes are bridged
    // inside objects, so a single hole must never be where the sweep begins.
    let start = kLidarBins;
    for (let i = 0; i < kLidarBins; ++i)
      if (!this.foreground_[i] && !this.foreground_[(i + 1) % kLidarBins]) {
        start = (i + 2) % kLidarBins;
        break;
      }
    if (start === kLidarBins) return; // (nearly) everything is foreground: unusable scan
    let n = 0;
    let misses = 0;
    let lastX = 0;
    let lastY = 0;
    for (let k = 0; k <= kLidarBins; ++k) {
      const bin = (start + k) % kLidarBins;
      const end = k === kLidarBins;
      if (!end && this.foreground_[bin]) {
        const [x, y] = PlaneScene.point(scan, bin);
        if (n && Math.hypot(x - lastX, y - lastY) > K.kJoinGapM) {
          this.classify(n, out);
          n = 0;
        }
        this.xs_[n] = x;
        this.ys_[n] = y;
        this.bins_[n] = bin;
        ++n;
        lastX = x;
        lastY = y;
        misses = 0;
        continue;
      }
      if (!end && n && ++misses <= 1) continue; // tolerate one missing bin inside an object
      if (n) this.classify(n, out);
      n = 0;
      misses = 0;
    }
  }

  private classify(n: number, out: PlaneSummary): void {
    if (n < K.kMinClusterPoints || out.torsoCount >= kMaxTorsos) return;
    let mx = 0;
    let my = 0;
    for (let i = 0; i < n; ++i) {
      mx += this.xs_[i]!;
      my += this.ys_[i]!;
    }
    mx /= n;
    my /= n;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let i = 0; i < n; ++i) {
      const dx = this.xs_[i]! - mx;
      const dy = this.ys_[i]! - my;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
    }
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const ux = Math.cos(theta);
    const uy = Math.sin(theta);
    let lo = 1e9;
    let hi = -1e9;
    for (let i = 0; i < n; ++i) {
      const along = (this.xs_[i]! - mx) * ux + (this.ys_[i]! - my) * uy;
      lo = Math.min(lo, along);
      hi = Math.max(hi, along);
    }
    const length = hi - lo;
    if (length < K.kTorsoMinM || length > K.kTorsoMaxM) return; // arms, chair legs, furniture
    out.torsos.push({
      cx: mx,
      cy: my,
      length,
      points: n,
      firstBin: this.bins_[0]!,
      lastBin: this.bins_[n - 1]!,
    });
    out.torsoCount = out.torsos.length;
  }
}
