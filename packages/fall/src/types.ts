/**
 * Local copies of the docs/contract.md shapes this package reads and writes.
 *
 * Why local: so this folder installs and tests on its own (`npm install --no-workspaces`), and
 * because when the port started `packages/contract` lacked the 21:42 fall additions. It has them
 * since commit 52204c5. A one-off `tsc` check (not kept, it needs the root install) confirmed
 * that `HubRadarLine`, `HubScanLine` and `Zone` from `@wth/contract` are assignable to the types
 * below, and that `FallStatus.reason`, `.level` and `.location` are assignable to
 * `AlertMessage['reason' | 'level' | 'location']`. The server can pass contract objects directly.
 */

/** `[x, y]` in mm, device coordinates: +y out of the front of the device, +x to its right. */
export type Point = [number, number];

/** Section A `scan` line. `mm[i]` is the distance at LiDAR angle `i * 0.5` deg; 0 = no return. */
export interface ScanLine {
  t: 'scan';
  ms: number;
  mm: number[];
}

export type Occupancy = 'occupied' | 'vacant' | 'unknown';

/** Section A `radar` line: only the fields the fall check reads. */
export interface RadarLine {
  t?: 'radar';
  ms: number;
  occ: Occupancy;
  targets: number;
  /** The radar's motion value for its target as the radar firmware reports it, or null. */
  motion: number | null;
}

/** Section B `room.zones[]`. Only `rest` and `exit` matter to the fall check. */
export interface ContractZone {
  id: string;
  name: string;
  kind: 'rest' | 'exit' | 'other';
  polygon: Point[];
}

/** The two alert reasons the fall check can raise (section B `alert.reason`). */
export type FallAlertReason = 'possible_fall' | 'fall';
export type AlertLevel = 'normal' | 'warning' | 'emergency';

/** Where the LiDAR's angles sit in the device frame (set at installation). */
export interface FrameConfig {
  /** Contract bearing of LiDAR angle 0, degrees (clockwise positive seen from above). */
  lidar_zero_offset_deg: number;
  /** True if LiDAR angles grow clockwise seen from above (the X3 datasheet says they do). */
  lidar_clockwise: boolean;
}
