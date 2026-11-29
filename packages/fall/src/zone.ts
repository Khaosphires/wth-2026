/**
 * Areas, in the detector's own frame (metres), where a torso leaving the plane is normal:
 * a bed or a low armchair/recliner (the person lies or sits down), or a doorway (the
 * person walks out). A vanish inside one is never a fall.
 *
 * Port difference: the original `Zone` is an axis-aligned rectangle (x0, y0, x1, y1) with
 * inclusive edges. docs/contract.md gives zones as polygons, and a rectangle drawn in the
 * contract frame is no longer axis-aligned in the LiDAR frame once the zero offset turns it,
 * so this port stores a polygon and tests containment by ray casting. `rectZone` builds the
 * original rectangle as a 4-point polygon. A point exactly on an edge may fall either way.
 */
export type ZoneKind = 'rest' | 'exit';

export interface Zone {
  kind: ZoneKind;
  /** [x, y] vertices, metres, detector frame. */
  polygon: ReadonlyArray<readonly [number, number]>;
}

export function rectZone(kind: ZoneKind, x0: number, y0: number, x1: number, y1: number): Zone {
  return {
    kind,
    polygon: [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ],
  };
}

export function zoneContains(zone: Zone, x: number, y: number): boolean {
  const p = zone.polygon;
  if (p.length < 3) return false;
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i]!;
    const [xj, yj] = p[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
