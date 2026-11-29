/**
 * A closer-to-the-device simulation than the original harness: scans at about 6 per second and
 * radar lines at about 4 per second, as docs/contract.md section A describes, on one hub clock.
 * Room geometry and scan generation come from test/sim.ts.
 */
import { FallMonitor } from '../src/monitor.js';
import type { FrameConfig, Occupancy } from '../src/types.js';
import { FRAME_CW, Noise, Room, scan720 } from './sim.js';

export interface RadarState {
  occ: Occupancy;
  targets: number;
  motion: number | null;
}

export class LiveSim {
  readonly monitor: FallMonitor;
  readonly noise = new Noise(11);
  now = 1000;
  scanPeriodMs = 167;
  radarPeriodMs = 250;
  room = new Room();
  radar: RadarState = { occ: 'vacant', targets: 0, motion: 0 };
  /** One-shot radar lines sent at the next radar slots, before `radar` applies again. */
  private queued: RadarState[] = [];
  private nextScan = 1000;
  private nextRadar = 1100;

  constructor(readonly cfg: FrameConfig = FRAME_CW) {
    this.monitor = new FallMonitor(cfg);
  }

  queueRadar(...lines: RadarState[]): void {
    this.queued.push(...lines);
  }

  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const next = Math.min(this.nextScan, this.nextRadar);
      if (next > end) break;
      this.now = next;
      if (next === this.nextScan) {
        this.monitor.onScanLine({ t: 'scan', ms: this.now, mm: scan720(this.room, this.noise) });
        this.nextScan += this.scanPeriodMs;
      } else {
        const r = this.queued.shift() ?? this.radar;
        this.monitor.onRadarLine({ t: 'radar', ms: this.now, ...r });
        this.nextRadar += this.radarPeriodMs;
      }
      this.monitor.tick(this.now);
    }
    this.now = end;
    this.monitor.tick(this.now);
  }

  /** Learn the empty room (nobody near the radar). */
  learn(): void {
    this.room = new Room();
    this.radar = { occ: 'vacant', targets: 0, motion: 0 };
    this.advance(7000);
  }
}
