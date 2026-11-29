/**
 * Detection: foreground returns -> clusters -> physically plausible person candidates.
 * Empty bins (0) are simply absent: they never create a cluster and a cluster may skip over up to
 * `cluster_max_bin_gap` of them, because at 0.6-1 deg resolution about a third of 0.5-deg bins are
 * empty in any one scan.
 */
import type { TrackerConfig } from './config.js';
import { binToBearingDeg, polarToXY } from './geometry.js';
import { foregroundMargin } from './room.js';
import { SCAN_BINS, type Point, type ScanLine } from './types.js';

export interface Cluster {
  bins: number[];
  points: Point[];
  /** Centre estimate: point mean pushed back along the ray by surface_to_centre_mm. */
  x: number;
  y: number;
  width: number;
  range: number;
}

export function foregroundBins(scan: ScanLine, background: Float64Array, cfg: TrackerConfig): number[] {
  const out: number[] = [];
  for (let i = 0; i < SCAN_BINS; i++) {
    const r = scan.mm[i] ?? 0;
    if (r < cfg.lidar_min_range_mm || r > cfg.lidar_max_range_mm) continue;
    const bg = background[i]!;
    if (!Number.isFinite(bg) || r < bg - foregroundMargin(bg, cfg)) out.push(i);
  }
  return out;
}

function makeCluster(bins: number[], scan: ScanLine, cfg: TrackerConfig): Cluster {
  const points = bins.map((i) => polarToXY(scan.mm[i]!, binToBearingDeg(i, cfg)));
  let sx = 0;
  let sy = 0;
  for (const [x, y] of points) {
    sx += x;
    sy += y;
  }
  const mx = sx / points.length;
  const my = sy / points.length;
  const range = Math.hypot(mx, my) || 1;
  const k = (range + cfg.surface_to_centre_mm) / range;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return { bins, points, x: mx * k, y: my * k, width: Math.hypot(first[0] - last[0], first[1] - last[1]), range: range + cfg.surface_to_centre_mm };
}

/** All clusters of foreground returns (no gating). */
export function clusterForeground(bins: readonly number[], scan: ScanLine, cfg: TrackerConfig): Cluster[] {
  if (bins.length === 0) return [];
  const groups: number[][] = [];
  let cur: number[] = [bins[0]!];
  const near = (a: number, b: number): boolean => {
    const gap = (b - a + SCAN_BINS) % SCAN_BINS;
    if (gap === 0 || gap > cfg.cluster_max_bin_gap + 1) return false;
    const pa = polarToXY(scan.mm[a]!, binToBearingDeg(a, cfg));
    const pb = polarToXY(scan.mm[b]!, binToBearingDeg(b, cfg));
    return Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) <= cfg.cluster_join_mm;
  };
  for (let k = 1; k < bins.length; k++) {
    const b = bins[k]!;
    if (near(cur[cur.length - 1]!, b)) cur.push(b);
    else {
      groups.push(cur);
      cur = [b];
    }
  }
  groups.push(cur);
  // Wrap-around: the last group may continue into the first (bin 719 -> bin 0).
  if (groups.length > 1) {
    const lastG = groups[groups.length - 1]!;
    const firstG = groups[0]!;
    if (near(lastG[lastG.length - 1]!, firstG[0]!)) {
      groups[0] = [...lastG, ...firstG];
      groups.pop();
    }
  }
  return groups.map((g) => makeCluster(g, scan, cfg));
}

/** Gate by point count and physical width: rejects single-bin noise and big furniture changes. */
export function isPersonSized(c: Cluster, cfg: TrackerConfig): boolean {
  return c.points.length >= cfg.cluster_min_points && c.width >= cfg.cluster_min_width_mm && c.width <= cfg.cluster_max_width_mm;
}

export function detect(scan: ScanLine, background: Float64Array, cfg: TrackerConfig): Cluster[] {
  return clusterForeground(foregroundBins(scan, background, cfg), scan, cfg).filter((c) => isPersonSized(c, cfg));
}
