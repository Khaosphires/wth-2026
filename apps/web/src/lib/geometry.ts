import type { Point } from '@wth/contract';

/**
 * Floor-plan geometry. Coordinates are millimetres with the device at the origin, `+y` out of the
 * front of the device and `+x` to its right (docs/contract.md). On screen, forward points UP, so a
 * point (x, y) is drawn at SVG (x, -y). The SVG viewBox is in millimetres too, so the browser keeps
 * the aspect ratio for us.
 */

export interface Bounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** Room view used before the LiDAR has given an outline: about 5 m wide, 4 m deep, in front of the device. */
export const DEFAULT_BOUNDS: Bounds = { minX: -2500, maxX: 2500, minY: -600, maxY: 3600 };

/** Two neighbouring outline points further apart than this are not joined (a doorway, a gap in the scan). */
export const OUTLINE_JOIN_MAX_MM = 350;

export function toSvg(p: Point): Point {
  return [p[0], -p[1]];
}

/** Bounds around every point given, always including the device at the origin, with a margin. */
export function boundsOf(points: readonly Point[], marginFraction = 0.08, minMarginMm = 350): Bounds {
  const finite = points.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (finite.length === 0) return DEFAULT_BOUNDS;
  let minX = 0;
  let maxX = 0;
  let minY = 0;
  let maxY = 0;
  for (const [x, y] of finite) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  // A room seen by one LiDAR is never tiny; keep a sensible minimum so a single wall does not fill the screen.
  const minSpan = 2000;
  if (maxX - minX < minSpan) {
    const c = (maxX + minX) / 2;
    minX = c - minSpan / 2;
    maxX = c + minSpan / 2;
  }
  if (maxY - minY < minSpan) {
    const c = (maxY + minY) / 2;
    minY = c - minSpan / 2;
    maxY = c + minSpan / 2;
  }
  const mx = Math.max(minMarginMm, (maxX - minX) * marginFraction);
  const my = Math.max(minMarginMm, (maxY - minY) * marginFraction);
  return { minX: minX - mx, maxX: maxX + mx, minY: minY - my, maxY: maxY + my };
}

/** The SVG viewBox string for some bounds (y flipped so forward is up). */
export function viewBoxOf(b: Bounds): string {
  return `${b.minX} ${-b.maxY} ${b.maxX - b.minX} ${b.maxY - b.minY}`;
}

/**
 * Split an outline (points in scan order) into runs that can be drawn as lines. Neighbours further
 * apart than `joinMax` start a new run, so a doorway or a missing stretch of scan never gets a fake
 * wall drawn across it. The last and first points are joined only if they are close.
 */
export function outlineRuns(outline: readonly Point[], joinMax = OUTLINE_JOIN_MAX_MM): Point[][] {
  const pts = outline.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (pts.length === 0) return [];
  const runs: Point[][] = [];
  let run: Point[] = [pts[0]!];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= joinMax) run.push(b);
    else {
      runs.push(run);
      run = [b];
    }
  }
  runs.push(run);
  if (runs.length > 1) {
    const first = runs[0]!;
    const last = runs[runs.length - 1]!;
    const a = last[last.length - 1]!;
    const b = first[0]!;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= joinMax) {
      runs[0] = [...last, ...first];
      runs.pop();
    }
  } else if (pts.length > 2) {
    const a = pts[pts.length - 1]!;
    const b = pts[0]!;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= joinMax) run.push(b);
  }
  return runs;
}

/** SVG `points` attribute for a run of mm points. */
export function svgPoints(points: readonly Point[]): string {
  return points.map((p) => `${p[0]},${-p[1]}`).join(' ');
}

/** The centre of a polygon's corners (good enough for placing a zone label). */
export function centroid(poly: readonly Point[]): Point | null {
  if (poly.length === 0) return null;
  let x = 0;
  let y = 0;
  for (const p of poly) {
    x += p[0];
    y += p[1];
  }
  return [x / poly.length, y / poly.length];
}

/** A "nice" grid step in mm for a span, so there are roughly 4 to 10 lines. */
export function gridStep(spanMm: number): number {
  if (spanMm <= 4000) return 500;
  if (spanMm <= 9000) return 1000;
  return 2000;
}
