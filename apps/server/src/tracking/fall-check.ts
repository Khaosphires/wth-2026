import { FallMonitor, type FallStatus } from '@wth/fall';
import type { HubRadarLine, HubScanLine, Zone } from '@wth/contract';
import type { Logger } from '../log.js';
import type { FallSignal } from '../seams.js';

/** While lines keep coming, the monitor is ticked with the latest line's hub `ms`; after this much silence the hub clock is extrapolated. */
const EXTRAPOLATE_AFTER_MS = 500;

export interface FallCheckOptions {
  zones: readonly Zone[];
  lidar_zero_offset_deg: number;
  lidar_clockwise: boolean;
  logger: Logger;
}

/**
 * The experimental fall check (`@wth/fall`) behind the bridge's
 * `fallSignal` seam.
 *
 * Clock: the monitor runs on the HUB's clock (the `ms` of scan and radar lines), because it compares
 * scan and radar times on one clock. The server keeps the latest line's `ms` and the server time it
 * arrived; hub "now" is that `ms`, or, after `EXTRAPOLATE_AFTER_MS` of silence, that `ms` plus the
 * silence. A hub clock that jumps backwards (hub reboot) recreates the monitor.
 * Radar lines are passed as they arrive: `motion: null` stays null (not a target report), nothing is
 * filled in. The monitor learns the empty room by itself (6 s), separately from the tracker; it has no
 * relearn, so `reset()` (called on the client's `relearn`) builds a new one.
 */
export class FallCheck {
  private monitor: FallMonitor;
  private readonly opts: FallCheckOptions;
  private lastHubMs: number | null = null;
  private lastArrival = 0;
  private lastTick = 0;
  private lastState: FallStatus['state'] = 'none';

  constructor(opts: FallCheckOptions) {
    this.opts = opts;
    this.monitor = this.build();
  }

  private build(): FallMonitor {
    const m = new FallMonitor({ lidar_zero_offset_deg: this.opts.lidar_zero_offset_deg, lidar_clockwise: this.opts.lidar_clockwise });
    m.setZones(this.opts.zones);
    const c = m.status(0).counters;
    this.opts.logger.info(`fall check: new monitor, learning the empty room (6 s); zones used ${c.zones_used}, ignored ${c.zones_ignored} (only rest and exit zones count, at most 8)`);
    this.lastHubMs = null;
    this.lastTick = 0;
    this.lastState = 'none';
    return m;
  }

  /** Forget everything, room included (there is no relearn in the fall package). */
  reset(): void {
    this.monitor = this.build();
  }

  onScan(scan: HubScanLine, nowMs: number): void {
    this.noteHubTime(scan.ms, nowMs);
    this.monitor.onScanLine(scan);
  }

  onRadar(radar: HubRadarLine, nowMs: number): void {
    this.noteHubTime(radar.ms, nowMs);
    this.monitor.onRadarLine(radar);
  }

  private noteHubTime(ms: number, nowMs: number): void {
    if (this.lastHubMs !== null && ms + 5000 < this.lastHubMs) {
      this.opts.logger.warn(`fall check: hub clock went back from ${this.lastHubMs} to ${ms} ms (hub restarted?); starting the fall check again`);
      this.monitor = this.build();
    }
    if (this.lastHubMs === null || ms >= this.lastHubMs) {
      this.lastHubMs = ms;
      this.lastArrival = nowMs;
    }
  }

  /** Hub ms now, or null before the first line. */
  hubNow(nowMs: number): number | null {
    if (this.lastHubMs === null) return null;
    const silence = nowMs - this.lastArrival;
    return silence >= EXTRAPOLATE_AFTER_MS ? this.lastHubMs + silence : this.lastHubMs;
  }

  /** Tick the monitor and read its status (null before any hub line). */
  status(nowMs: number): FallStatus | null {
    const hub = this.hubNow(nowMs);
    if (hub === null) return null;
    const t = Math.max(hub, this.lastTick);
    this.lastTick = t;
    this.monitor.tick(t);
    const s = this.monitor.status(t);
    if (s.state !== this.lastState) {
      this.opts.logger.info(`fall check: ${this.lastState} -> ${s.state} (${s.detector_state}/${s.detector_reason})${s.location ? ` at [${s.location.map(Math.round).join(', ')}] mm` : ''}`);
      this.lastState = s.state;
    }
    return s;
  }

  /** The seam the alert engine reads. */
  signal(nowMs: number): FallSignal {
    const s = this.status(nowMs);
    if (!s || s.state === 'none') return { state: 'none', location: null, message: '' };
    const location: [number, number] | null = s.location ? [Math.round(s.location[0]), Math.round(s.location[1])] : null;
    return { state: s.state, location, message: s.message ?? 'Check on them.' };
  }
}
