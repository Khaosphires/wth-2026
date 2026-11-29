import { BIN_DEG, SCAN_BINS, type Point } from './types.js';

const DEG = Math.PI / 180;

/** Wrap an angle in degrees to [-180, 180). */
export function wrapDeg(a: number): number {
  let w = ((a + 180) % 360 + 360) % 360 - 180;
  if (w === -180 && a > 0) w = 180;
  return w;
}

export interface LidarMount {
  lidar_zero_offset_deg: number;
  lidar_clockwise: boolean;
}

/**
 * Contract bearing (0 = straight ahead, clockwise positive seen from above) of scan bin `i`.
 * LiDAR angle a = i * 0.5 deg. bearing = (clockwise ? a : -a) + lidar_zero_offset_deg.
 */
export function binToBearingDeg(i: number, m: LidarMount): number {
  const a = i * BIN_DEG;
  return wrapDeg((m.lidar_clockwise ? a : -a) + m.lidar_zero_offset_deg);
}

/** Inverse of binToBearingDeg: the LiDAR angle (0..360) that looks along `bearingDeg`. */
export function bearingToLidarDeg(bearingDeg: number, m: LidarMount): number {
  const rel = bearingDeg - m.lidar_zero_offset_deg;
  const a = m.lidar_clockwise ? rel : -rel;
  return ((a % 360) + 360) % 360;
}

/** Nearest bin for a LiDAR angle (as the hub does it: round(angle * 2) mod 720). */
export function lidarDegToBin(a: number): number {
  return ((Math.round(a / BIN_DEG) % SCAN_BINS) + SCAN_BINS) % SCAN_BINS;
}

/** Contract frame point at range r along a bearing: x = r sin b, y = r cos b. */
export function polarToXY(rangeMm: number, bearingDeg: number): Point {
  return [rangeMm * Math.sin(bearingDeg * DEG), rangeMm * Math.cos(bearingDeg * DEG)];
}

/** Bearing of a point, contract convention: atan2(x, y). */
export function bearingOf(x: number, y: number): number {
  return wrapDeg(Math.atan2(x, y) / DEG);
}

/** Heading of a velocity vector, same convention as bearing. */
export const headingOf = bearingOf;

export function pointInPolygon(x: number, y: number, poly: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance along a ray from (ox,oy) with unit direction (dx,dy) to segment a-b, or Infinity. */
export function raySegment(ox: number, oy: number, dx: number, dy: number, a: Point, b: Point): number {
  const ex = b[0] - a[0];
  const ey = b[1] - a[1];
  const den = dx * ey - dy * ex;
  if (Math.abs(den) < 1e-12) return Infinity;
  const wx = a[0] - ox;
  const wy = a[1] - oy;
  const t = (wx * ey - wy * ex) / den;
  const u = (wx * dy - wy * dx) / den;
  return t > 1e-9 && u >= 0 && u <= 1 ? t : Infinity;
}

/** Distance along a ray to a circle (centre c, radius r), or Infinity. */
export function rayCircle(ox: number, oy: number, dx: number, dy: number, cx: number, cy: number, r: number): number {
  const fx = ox - cx;
  const fy = oy - cy;
  const b = fx * dx + fy * dy;
  const c = fx * fx + fy * fy - r * r;
  const disc = b * b - c;
  if (disc < 0) return Infinity;
  const s = Math.sqrt(disc);
  const t1 = -b - s;
  if (t1 > 1e-9) return t1;
  const t2 = -b + s;
  return t2 > 1e-9 ? t2 : Infinity;
}

export function dist(a: readonly [number, number], b: readonly [number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}
