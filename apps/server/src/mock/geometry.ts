import type { Point } from '@wth/contract';

/**
 * The mock room, in the contract's coordinates (mm, device at the origin, +y out of the front of the
 * device, +x to its right, seen from above). The device sits against the back wall (y = -60: the
 * wall is a few centimetres behind the LiDAR's centre) facing into the room.
 *
 * Roughly 4 m wide, 3.5 m deep, irregular: a cut corner at the far left, a cabinet against the right
 * wall, a bookshelf on the far wall, and a doorway gap in the left wall (y 1700 to 2700).
 */
export type Segment = readonly [Point, Point];

export const DOORWAY = { x: -2000, y0: 1700, y1: 2700 } as const;

const rect = (x0: number, y0: number, x1: number, y1: number): Segment[] => [
  [[x0, y0], [x1, y0]],
  [[x1, y0], [x1, y1]],
  [[x1, y1], [x0, y1]],
  [[x0, y1], [x0, y0]],
];

export const WALLS: readonly Segment[] = [
  [[-2000, -60], [2000, -60]], // back wall, behind the device
  [[2000, -60], [2000, 3500]], // right wall
  [[2000, 3500], [-1500, 3500]], // far wall
  [[-1500, 3500], [-2000, 3000]], // cut corner
  [[-2000, 3000], [DOORWAY.x, DOORWAY.y1]], // left wall, above the doorway
  [[DOORWAY.x, DOORWAY.y0], [-2000, -60]], // left wall, below the doorway
];

/** Furniture the LiDAR sees as bumps in the outline. */
export const FURNITURE: readonly Segment[] = [
  ...rect(1500, 1800, 2000, 2500), // cabinet against the right wall
  ...rect(200, 3200, 1000, 3500), // bookshelf on the far wall
];

export function pointInPolygon(p: Point, polygon: readonly Point[]): boolean {
  const [x, y] = p;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance along a ray from the origin to a segment, or null if it misses. */
function rayHit(dx: number, dy: number, [[ax, ay], [bx, by]]: Segment): number | null {
  const ex = bx - ax;
  const ey = by - ay;
  const denom = dx * ey - dy * ex;
  if (Math.abs(denom) < 1e-9) return null;
  const t = (ax * ey - ay * ex) / denom; // along the ray
  const u = (ax * dy - ay * dx) / denom; // along the segment
  return t > 0 && u >= 0 && u <= 1 ? t : null;
}

/**
 * What the LiDAR would see from the origin: one return per degree, clockwise from straight ahead
 * (the order a scan comes in), nearest hit wins, rays that leave through the doorway return nothing
 * and are skipped. A few millimetres of fixed pseudo-random noise, so it is the same every run.
 */
export function buildOutline(): Point[] {
  const out: Point[] = [];
  let seed = 20261128;
  const noise = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed / 0x7fffffff - 0.5) * 12;
  };
  for (let deg = 0; deg < 360; deg++) {
    const rad = (deg * Math.PI) / 180;
    const dx = Math.sin(rad);
    const dy = Math.cos(rad);
    let best: number | null = null;
    for (const seg of [...WALLS, ...FURNITURE]) {
      const t = rayHit(dx, dy, seg);
      if (t !== null && (best === null || t < best)) best = t;
    }
    if (best === null) continue;
    const r = best + noise();
    out.push([Math.round(dx * r), Math.round(dy * r)]);
  }
  return out;
}
