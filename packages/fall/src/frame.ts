/**
 * The input mapping from docs/contract.md section A to the detector's own scan format, and
 * the coordinate conversion between the detector's frame and the contract frame.
 *
 * Detector frame (as in the original): metres, x = r cos(a'), y = r sin(a'), where a' is the
 * LiDAR angle plus kInternalRotationDeg (see AdapterK for why). Contract frame: mm, device at
 * the origin, +y forward, +x right, bearing b clockwise from +y, so x = r sin(b), y = r cos(b),
 * with b = (clockwise ? a : -a) + lidar_zero_offset_deg (the same rule as packages/tracker).
 */
import { AdapterK, kLidarBins, YdlidarX3K } from './config.js';
import type { LidarScan } from './plane-scene.js';
import type { FrameConfig, Point } from './types.js';

const DEG = Math.PI / 180;

export type DownBinResult =
  | { ok: true; scan: LidarScan }
  | { ok: false; why: 'bad_length' | 'bad_value' | 'too_few_returns' };

/**
 * 720 bins of 0.5 deg -> 360 bins of 1 deg, keeping the nearest return in range, as the
 * original decoder does per bin. Returns outside the X3's 120-8000 mm are dropped, and a
 * scan with fewer than kMinSamplesPerScan returns is refused, as the original decoder does
 * before it ever hands a scan to the detector.
 */
export function downBin(mm: readonly unknown[], at: number): DownBinResult {
  if (!Array.isArray(mm) || mm.length !== AdapterK.kContractBins) return { ok: false, why: 'bad_length' };
  const rangeMm = new Uint16Array(kLidarBins);
  let samples = 0;
  for (let j = 0; j < kLidarBins; ++j) {
    let best = 0;
    for (const v of [mm[2 * j], mm[2 * j + 1]]) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return { ok: false, why: 'bad_value' };
      if (v < YdlidarX3K.kMinRangeMm || v > YdlidarX3K.kMaxRangeMm) continue;
      if (!best || v < best) best = v;
    }
    rangeMm[j] = best;
    if (best) ++samples;
  }
  if (samples < YdlidarX3K.kMinSamplesPerScan) return { ok: false, why: 'too_few_returns' };
  return { ok: true, scan: { rangeMm, samples, at: at >>> 0 } };
}

/** Detector frame (m) -> contract frame (mm). */
export function toContract(x: number, y: number, cfg: FrameConfig): Point {
  const r = Math.hypot(x, y) * 1000;
  const a = Math.atan2(y, x) / DEG - AdapterK.kInternalRotationDeg;
  const b = (cfg.lidar_clockwise ? a : -a) + cfg.lidar_zero_offset_deg;
  return [r * Math.sin(b * DEG), r * Math.cos(b * DEG)];
}

/** Contract frame (mm) -> detector frame (m). */
export function fromContract(xMm: number, yMm: number, cfg: FrameConfig): [number, number] {
  const r = Math.hypot(xMm, yMm) / 1000;
  const b = Math.atan2(xMm, yMm) / DEG;
  const rel = b - cfg.lidar_zero_offset_deg;
  const a = (cfg.lidar_clockwise ? rel : -rel) + AdapterK.kInternalRotationDeg;
  return [r * Math.cos(a * DEG), r * Math.sin(a * DEG)];
}

/** Contract bearing (deg, -180..180, clockwise from straight ahead) of a contract point. */
export function bearingOf(p: Point): number {
  return Math.atan2(p[0], p[1]) / DEG;
}
