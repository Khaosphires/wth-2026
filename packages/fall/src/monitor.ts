/**
 * The server-facing API: feed it docs/contract.md section A lines and the room's zones, tick it
 * with the hub clock, and read a status the alert engine can turn into an `alert` message.
 *
 * Clock: everything here is in HUB milliseconds (the `ms` of the lines, uint32, wraps after
 * 49.7 days), because the original compares scan and radar times with one clock. The server
 * converts `since_ms` etc. to Unix ms with its own hub-to-server clock offset.
 */
import { AdapterK, kMaxZones } from './config.js';
import { FallDetector, type FallReason, type FallState } from './fall-detector.js';
import { downBin, fromContract, toContract } from './frame.js';
import { describePlace, fallMessage, type PlaceNamer } from './messages.js';
import { markAt, sub } from './time.js';
import type { AlertLevel, ContractZone, FallAlertReason, FrameConfig, Point, RadarLine, ScanLine } from './types.js';
import type { Zone } from './zone.js';

export type FallStatusState = 'none' | 'possible_fall' | 'fall';

export interface FallTransition {
  /** hub ms */
  at: number;
  state: FallStatusState;
  detector_state: FallState;
  detector_reason: FallReason;
  /** The original's serial wording: `fall state=... reason=...`. */
  text: string;
}

export interface FallStatus {
  /** `fall` = the original's Fallen; `possible_fall` = any of its suspect cases; else `none`. */
  state: FallStatusState;
  /** For `alert.level`: fall -> emergency, possible_fall -> warning. */
  level: AlertLevel;
  /** For `alert.reason`. */
  reason: FallAlertReason | null;
  /** The original's state and reason names (fallStateName / fallReasonName). */
  detector_state: FallState;
  detector_reason: FallReason;
  /** Plain words for the panel, or null when there is nothing to say. */
  message: string | null;
  /** Contract frame, mm: where the torso left the LiDAR plane, or null when not known. */
  location: Point | null;
  /** hub ms: when `state` last changed to its current value, or null for `none`. */
  since_ms: number | null;
  /** hub ms: when the torso was last seen before it vanished, or null. */
  vanished_at_ms: number | null;
  health: {
    lidar_seen: boolean;
    lidar_learned: boolean;
    lidar_fresh: boolean;
    last_scan_ms: number | null;
    radar_senses_someone: boolean;
  };
  counters: {
    triggers: number;
    rejections: number;
    falls: number;
    tracked_torsos: number;
    plane_torsos: number;
    foreground_points: number;
    scans_used: number;
    scans_refused: number;
    radar_lines: number;
    radar_lines_without_motion: number;
    zones_used: number;
    zones_ignored: number;
  };
  /** The last torso to leave the plane, whatever the outcome (for marking zones). */
  last_vanish: { location: Point; at_ms: number } | null;
  /** Recent state changes, newest first. */
  transitions: FallTransition[];
}

export interface FallMonitorOptions extends FrameConfig {
  /** Names a spot for the message, e.g. from the room's furniture. Default: distance + side. */
  placeNamer?: PlaceNamer;
}

function levelOf(state: FallStatusState): AlertLevel {
  return state === 'fall' ? 'emergency' : state === 'possible_fall' ? 'warning' : 'normal';
}

export class FallMonitor {
  readonly detector = new FallDetector();
  private readonly cfg: FrameConfig;
  private readonly placeNamer: PlaceNamer;
  private lastTargetsAt = 0;
  private lastScanMs: number | null = null;
  private scansUsed = 0;
  private scansRefused = 0;
  private radarLines = 0;
  private radarNoMotion = 0;
  private zonesUsed = 0;
  private zonesIgnored = 0;
  private lastKey = 'none|monitoring|none';
  private stateSince: number | null = null;
  private lastState: FallStatusState = 'none';
  private transitions: FallTransition[] = [];

  constructor(opts: FallMonitorOptions) {
    this.cfg = { lidar_zero_offset_deg: opts.lidar_zero_offset_deg, lidar_clockwise: opts.lidar_clockwise };
    this.placeNamer = opts.placeNamer ?? describePlace;
  }

  /** Replace the zones. `rest` and `exit` count; `other` is ignored; at most kMaxZones are used. */
  setZones(zones: readonly ContractZone[]): void {
    this.detector.clearZones();
    this.zonesUsed = 0;
    this.zonesIgnored = 0;
    for (const z of zones) {
      if ((z.kind !== 'rest' && z.kind !== 'exit') || z.polygon.length < 3 || this.zonesUsed >= kMaxZones) {
        ++this.zonesIgnored;
        continue;
      }
      const zone: Zone = { kind: z.kind, polygon: z.polygon.map(([x, y]) => fromContract(x, y, this.cfg)) };
      if (this.detector.addZone(zone)) ++this.zonesUsed;
      else ++this.zonesIgnored;
    }
  }

  /** Feed one `scan` line. Returns false if it was refused (wrong length, bad values, too few returns). */
  onScanLine(line: ScanLine): boolean {
    const r = downBin(line.mm, line.ms);
    if (!r.ok) {
      ++this.scansRefused;
      return false;
    }
    ++this.scansUsed;
    this.lastScanMs = r.scan.at;
    this.detector.onScan(r.scan);
    this.record(r.scan.at);
    return true;
  }

  /**
   * Feed one `radar` line. Mapping (see README "Input mappings"):
   * - presence: `occ: "occupied"`, or a target (`targets > 0`) within kRadarTargetHoldMs, is
   *   "senses someone"; `occ: "vacant"` with no recent target is "senses nobody"; `occ:
   *   "unknown"` with no recent target reports nothing (presence goes stale by itself).
   * - target report: `onRadarTargets(targets, motion)` when `motion` is a number. A line with
   *   `motion: null` carries no usable target report (the node sends null when its target data
   *   is stale or invalid), so it is not counted as an empty report.
   */
  onRadarLine(line: RadarLine): void {
    const now = line.ms >>> 0;
    ++this.radarLines;
    const targets = Number.isInteger(line.targets) && line.targets > 0 ? line.targets : 0;
    if (targets > 0) this.lastTargetsAt = markAt(now);
    const held = this.lastTargetsAt !== 0 && sub(now, this.lastTargetsAt) <= AdapterK.kRadarTargetHoldMs;
    if (line.occ === 'occupied' || held) this.detector.onRadarPresence(true, now);
    else if (line.occ === 'vacant') this.detector.onRadarPresence(false, now);
    if (typeof line.motion === 'number' && Number.isFinite(line.motion)) {
      this.detector.onRadarTargets(targets, line.motion, now);
    } else {
      ++this.radarNoMotion;
    }
    this.record(now);
  }

  /** Advance the clock (hub ms). Call it a few times a second even when no line arrives. */
  tick(nowMs: number): void {
    const now = nowMs >>> 0;
    this.detector.tick(now);
    this.record(now);
  }

  status(nowMs: number): FallStatus {
    const now = nowMs >>> 0;
    const d = this.detector;
    const state = this.stateOf(now);
    const detectorState = d.state();
    const detectorReason = d.reason(now);
    const where = this.where(now, detectorReason);
    const location = where ? toContract(where.x, where.y, this.cfg) : null;
    const lv = d.lastVanish();
    return {
      state,
      level: levelOf(state),
      reason: state === 'none' ? null : state,
      detector_state: detectorState,
      detector_reason: detectorReason,
      message: state === 'none' ? null : fallMessage(detectorReason, detectorState, location, this.placeNamer),
      location,
      since_ms: state === 'none' ? null : this.stateSince,
      vanished_at_ms: where ? where.at : null,
      health: {
        lidar_seen: d.lidarSeen(),
        lidar_learned: d.scene.learned(),
        lidar_fresh: d.lidarFresh(now),
        last_scan_ms: this.lastScanMs,
        radar_senses_someone: d.radarPresenceFresh(now),
      },
      counters: {
        triggers: d.triggers,
        rejections: d.rejections,
        falls: d.falls,
        tracked_torsos: d.trackedTorsos(),
        plane_torsos: d.plane().torsoCount,
        foreground_points: d.plane().foregroundPoints,
        scans_used: this.scansUsed,
        scans_refused: this.scansRefused,
        radar_lines: this.radarLines,
        radar_lines_without_motion: this.radarNoMotion,
        zones_used: this.zonesUsed,
        zones_ignored: this.zonesIgnored,
      },
      last_vanish: lv ? { location: toContract(lv.x, lv.y, this.cfg), at_ms: lv.at } : null,
      transitions: [...this.transitions],
    };
  }

  /** Tracked torsos in contract mm (for the zone-marking view and debugging). */
  torsos(): Point[] {
    return this.detector.tracks().map((t) => toContract(t.x, t.y, this.cfg));
  }

  private stateOf(now: number): FallStatusState {
    if (this.detector.fallen()) return 'fall';
    if (this.detector.suspected(now)) return 'possible_fall';
    return 'none';
  }

  private where(now: number, reason: FallReason): { x: number; y: number; at: number } | null {
    const d = this.detector;
    const st = d.state();
    if (st === 'fallen' || st === 'confirming') return d.spot();
    if (reason === 'hidden_vanish') return d.hidden();
    if (reason === 'vanished_torso') return d.suspectVanish(now);
    return null;
  }

  private record(now: number): void {
    const state = this.stateOf(now);
    const ds = this.detector.state();
    const dr = this.detector.reason(now);
    const key = `${state}|${ds}|${dr}`;
    if (state !== this.lastState) {
      this.stateSince = state === 'none' ? null : now;
      this.lastState = state;
    }
    if (key === this.lastKey) return;
    this.lastKey = key;
    const entry: FallTransition = {
      at: now, state, detector_state: ds, detector_reason: dr, text: `fall state=${ds} reason=${dr}`,
    };
    this.transitions = [entry, ...this.transitions].slice(0, AdapterK.kTransitionsKept);
  }
}
