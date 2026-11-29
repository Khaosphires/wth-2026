import type { Point } from '@wth/contract';

/**
 * THE HOME LAYOUT. Edit the numbers here to match the taped-out apartment at the booth.
 *
 * Coordinates are the contract's: millimetres, the device at the origin, +y straight out of the
 * front of the device, +x to its right (seen from above). On screen +y points up.
 *
 * Layout: a 4 m x 3 m apartment.
 * The device stands at the middle of the near wall (the living-room side), facing the bedroom,
 * so one LiDAR sees every room (the rooms are taped on the floor, there are no real walls).
 *
 *            x = -2000                 x = 600           x = 2000
 *   y = 3200  +-------------------------+------------------+
 *             |  Bedroom                |  Toilet          |
 *   y = 2300  +-------------------------+------------------+
 *             |                         |                  |
 *             |  Living room            |  Kitchen         |
 *             | /main door              |                  |
 *   y = 200   +-------------------------+------------------+
 *                          [device at (0, 0), facing up]
 */

export type RoomId = 'bedroom' | 'toilet' | 'living' | 'kitchen';

export interface Room {
  id: RoomId;
  name: string;
  /** Corners in mm, in order. */
  polygon: Point[];
  /** CSS colour (identity of the room in the map and the timeline). */
  color: string;
  soft: string;
}

const W_MIN = -2000;
const W_MAX = 2000;
const SPLIT_X = 600;
const NEAR_Y = 200;
const SPLIT_Y = 2300;
const FAR_Y = 3200;

const rect = (x0: number, y0: number, x1: number, y1: number): Point[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

/**
 * Room colours were checked with the dataviz validator (light, all pairs): they pass with warnings,
 * so a room is never told by colour alone: every room carries its name on the map and the timeline.
 */
export const ROOMS: readonly Room[] = [
  { id: 'bedroom', name: 'Bedroom', polygon: rect(W_MIN, SPLIT_Y, SPLIT_X, FAR_Y), color: '#3E57C7', soft: '#e9ecfa' },
  { id: 'toilet', name: 'Toilet', polygon: rect(SPLIT_X, SPLIT_Y, W_MAX, FAR_Y), color: '#E486B9', soft: '#fcedf5' },
  { id: 'living', name: 'Living room', polygon: rect(W_MIN, NEAR_Y, SPLIT_X, SPLIT_Y), color: '#17A589', soft: '#e3f5f1' },
  { id: 'kitchen', name: 'Kitchen', polygon: rect(SPLIT_X, NEAR_Y, W_MAX, SPLIT_Y), color: '#C97A1C', soft: '#faf0e3' },
];

export const ROOM_BY_ID: Record<RoomId, Room> = Object.fromEntries(ROOMS.map((r) => [r.id, r])) as Record<RoomId, Room>;

/** The main door: on the near wall at the bottom-left corner of the living room, as in the sketch. */
export const MAIN_DOOR = {
  /** Hinge corner. */
  hinge: [W_MIN, NEAR_Y] as Point,
  /** Door width, mm. */
  width: 800,
  /** Which door sensor id (from the `doors` message) watches this door. */
  sensorId: 1,
};

/** The whole apartment, for fitting the map to the panel. */
export const HOME_BOUNDS = { minX: W_MIN, maxX: W_MAX, minY: NEAR_Y, maxY: FAR_Y };

/** Is the point inside the polygon (ray casting)? */
export function pointInPolygon(p: Point, poly: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Which room a position is in. A point just outside every room (the person stands on a line, or
 * the tracker overshoots a wall) goes to the nearest room within 300 mm; further away it is
 * `null` (outside the apartment).
 */
export function roomAt(x: number, y: number): RoomId | null {
  for (const r of ROOMS) if (pointInPolygon([x, y], r.polygon)) return r.id;
  let best: { id: RoomId; d: number } | null = null;
  for (const r of ROOMS) {
    const xs = r.polygon.map((p) => p[0]);
    const ys = r.polygon.map((p) => p[1]);
    const dx = Math.max(Math.min(...xs) - x, 0, x - Math.max(...xs));
    const dy = Math.max(Math.min(...ys) - y, 0, y - Math.max(...ys));
    const d = Math.hypot(dx, dy);
    if (d <= 300 && (!best || d < best.d)) best = { id: r.id, d };
  }
  return best?.id ?? null;
}
