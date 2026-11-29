/**
 * Room learning: a per-bin background distance learned while the room is empty.
 *
 * Statistic: the MEDIAN of the returns a bin got during the learning window. A person who walks
 * through occupies any one bin for well under half of the window, so the median ignores them; a
 * minimum would keep them. A bin with fewer than `learn_min_returns_per_bin` returns is "open"
 * (background = Infinity): nothing static was seen there (doorway, window, black surface, > 8 m), so
 * any return there later is foreground and must still pass the cluster gates.
 * The effective background of bin i is the nearest of bins i-k..i+k: at 0.6-1 deg angular resolution a
 * sample filed in bin i may have hit the nearer of two surfaces at an edge, which would otherwise read
 * as foreground on every scan.
 *
 * If someone stands still for most of the window they BECOME background until relearn(). The quality
 * signal below catches movement during learning, not a person who keeps still the whole time.
 */
import { binToBearingDeg, polarToXY } from './geometry.js';
import type { TrackerConfig } from './config.js';
import { SCAN_BINS, type Point, type ScanLine } from './types.js';

export interface RoomQuality {
  /** Fraction of bins that got a background. */
  coverage: number;
  /** Bins where at least 10 % of learning returns were clearly nearer than the median: movement seen. */
  disturbed_bins: number;
  scans: number;
}

export function rangeSigma(r: number, cfg: TrackerConfig): number {
  return r < cfg.range_sigma_near_limit_mm ? cfg.range_sigma_near_mm : cfg.range_sigma_far_frac * r;
}

/** How much nearer than the background a return must be to count as foreground. */
export function foregroundMargin(bg: number, cfg: TrackerConfig): number {
  return cfg.fg_margin_floor_mm + cfg.fg_margin_sigma_k * rangeSigma(bg, cfg);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export class RoomModel {
  status: 'learning' | 'ready' = 'learning';
  /** Effective background per bin (Infinity = open). Valid when ready. */
  background = new Float64Array(SCAN_BINS).fill(Infinity);
  outline: Point[] = [];
  quality: RoomQuality = { coverage: 0, disturbed_bins: 0, scans: 0 };
  private returns: number[][] = [];
  private startMs: number | null = null;
  private scans = 0;

  constructor(private readonly cfg: TrackerConfig) {
    this.reset();
  }

  reset(): void {
    this.status = 'learning';
    this.returns = Array.from({ length: SCAN_BINS }, () => []);
    this.startMs = null;
    this.scans = 0;
    this.background = new Float64Array(SCAN_BINS).fill(Infinity);
    this.outline = [];
    this.quality = { coverage: 0, disturbed_bins: 0, scans: 0 };
  }

  /** Feed a scan while learning. Returns true on the scan that finishes learning. */
  learn(scan: ScanLine): boolean {
    if (this.status === 'ready') return false;
    if (this.startMs === null) this.startMs = scan.ms;
    this.scans++;
    for (let i = 0; i < SCAN_BINS; i++) {
      const r = scan.mm[i] ?? 0;
      if (r >= this.cfg.lidar_min_range_mm && r <= this.cfg.lidar_max_range_mm) this.returns[i]!.push(r);
    }
    const elapsed = scan.ms - this.startMs;
    if (elapsed >= this.cfg.learn_seconds * 1000 && this.scans >= this.cfg.learn_min_scans) {
      this.finish();
      return true;
    }
    return false;
  }

  private finish(): void {
    const raw = new Float64Array(SCAN_BINS).fill(Infinity);
    let covered = 0;
    let disturbed = 0;
    for (let i = 0; i < SCAN_BINS; i++) {
      const rs = this.returns[i]!;
      if (rs.length < this.cfg.learn_min_returns_per_bin) continue;
      const m = median(rs);
      raw[i] = m;
      covered++;
      const margin = foregroundMargin(m, this.cfg);
      const near = rs.filter((r) => r < m - margin).length;
      if (near / rs.length >= 0.1) disturbed++;
    }
    const k = this.cfg.background_neighbour_bins;
    for (let i = 0; i < SCAN_BINS; i++) {
      let b = Infinity;
      for (let j = -k; j <= k; j++) b = Math.min(b, raw[(i + j + SCAN_BINS) % SCAN_BINS]!);
      this.background[i] = b;
    }
    this.outline = [];
    for (let i = 0; i < SCAN_BINS; i++) {
      const r = raw[i]!;
      if (Number.isFinite(r)) {
        const [x, y] = polarToXY(r, binToBearingDeg(i, this.cfg));
        this.outline.push([Math.round(x), Math.round(y)]);
      }
    }
    this.quality = { coverage: covered / SCAN_BINS, disturbed_bins: disturbed, scans: this.scans };
    this.returns = [];
    this.status = 'ready';
  }
}
