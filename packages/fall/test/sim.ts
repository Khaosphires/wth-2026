/**
 * The original's simulated room (fall_test.cpp), re-expressed for the contract input.
 *
 * Same as the original: a 5 m x 4 m room with the LiDAR at the centre, three thin poles,
 * torsos as 0.40 x 0.25 m boxes turned 0.4 rad, rays cast at 440 angles per revolution with
 * 8 mm Gaussian noise, packets of 40 samples whose angles are quantised to 1/64 deg.
 * Coordinates are the original's LiDAR frame: x = r cos(a), y = r sin(a), a = LiDAR angle.
 *
 * Different: instead of X3 bytes for the node's decoder, each revolution becomes a contract
 * `scan` line: samples go to the NEAREST 0.5 deg bin, keeping the nearest distance, which is
 * what the hub does (firmware/hub-s3/src/core/scan_assembler.h). The noise generator is a
 * seeded mulberry32 + Box-Muller, not std::mt19937 + std::normal_distribution, so the noise
 * values differ from the C++ run (same distribution, same seed number 7).
 */
import { FallMonitor } from '../src/monitor.js';
import type { ContractZone, FrameConfig, Point, ScanLine } from '../src/types.js';
import { u32 } from '../src/time.js';

export interface Circle { x: number; y: number; r: number }
export interface Seg { x0: number; y0: number; x1: number; y1: number }

export class Room {
  segs: Seg[];
  circles: Circle[];
  constructor() {
    const w = 2.5;
    const h = 2.0; // 5 m x 4 m office, LiDAR at the centre
    this.segs = [
      { x0: -w, y0: -h, x1: w, y1: -h },
      { x0: w, y0: -h, x1: w, y1: h },
      { x0: w, y0: h, x1: -w, y1: h },
      { x0: -w, y0: h, x1: -w, y1: -h },
    ];
    this.circles = [
      { x: 1.6, y: 1.2, r: 0.03 },
      { x: 1.6, y: 0.4, r: 0.03 },
      { x: -1.8, y: -1.0, r: 0.03 },
    ]; // lamp poles, coat stand
  }
  clone(): Room {
    const r = new Room();
    r.segs = this.segs.map((s) => ({ ...s }));
    r.circles = this.circles.map((c) => ({ ...c }));
    return r;
  }
}

export function addBox(room: Room, cx: number, cy: number, length: number, width: number, angle: number): void {
  const ux = (Math.cos(angle) * length) / 2;
  const uy = (Math.sin(angle) * length) / 2;
  const vx = (-Math.sin(angle) * width) / 2;
  const vy = (Math.cos(angle) * width) / 2;
  const px = [cx - ux - vx, cx + ux - vx, cx + ux + vx, cx - ux + vx];
  const py = [cy - uy - vy, cy + uy - vy, cy + uy + vy, cy - uy + vy];
  for (let i = 0; i < 4; ++i)
    room.segs.push({ x0: px[i]!, y0: py[i]!, x1: px[(i + 1) % 4]!, y1: py[(i + 1) % 4]! });
}

export function addTorso(room: Room, x: number, y: number): void {
  addBox(room, x, y, 0.4, 0.25, 0.4);
}

// A 1.2 m partition screen (too long to be a torso), learned as background.
export function addPartition(room: Room, cx: number, cy: number, angle: number): void {
  addBox(room, cx, cy, 1.2, 0.05, angle);
}

export function cast(room: Room, angleDeg: number): number {
  const a = angleDeg * 0.017453292;
  const dx = Math.cos(a);
  const dy = Math.sin(a);
  let best = Infinity;
  for (const s of room.segs) {
    const ex = s.x1 - s.x0;
    const ey = s.y1 - s.y0;
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) continue;
    const t = (s.x0 * ey - s.y0 * ex) / den;
    const u = (s.x0 * dy - s.y0 * dx) / den;
    if (t > 0 && u >= 0 && u <= 1) best = Math.min(best, t);
  }
  for (const c of room.circles) {
    const b = c.x * dx + c.y * dy;
    const disc = b * b - (c.x * c.x + c.y * c.y - c.r * c.r);
    if (disc >= 0 && b - Math.sqrt(disc) > 0) best = Math.min(best, b - Math.sqrt(disc));
  }
  return best;
}

/** Seeded normal noise (mulberry32 + Box-Muller). */
export class Noise {
  private s: number;
  private spare: number | null = null;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  private uniform(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  normal(sigma: number): number {
    if (this.spare !== null) {
      const v = this.spare;
      this.spare = null;
      return v * sigma;
    }
    const u = Math.max(this.uniform(), 1e-12);
    const v = this.uniform();
    const m = Math.sqrt(-2 * Math.log(u));
    this.spare = m * Math.sin(2 * Math.PI * v);
    return m * Math.cos(2 * Math.PI * v) * sigma;
  }
}

const PER_REV = 440;
const PER_PACKET = 40;

/** One revolution as raw (angle, distance mm) samples, as the X3 would report them. */
function samples(room: Room, noise: Noise, noiseMm: number): Array<{ angle: number; raw: number }> {
  const out: Array<{ angle: number; raw: number }> = [];
  for (let start = 0; start < PER_REV; start += PER_PACKET) {
    const f = Math.trunc((360 * start) / PER_REV * 64) / 64;
    const l = Math.trunc((360 * (start + PER_PACKET - 1)) / PER_REV * 64) / 64;
    let span = l - f;
    if (span < 0) span += 360;
    for (let i = start; i < start + PER_PACKET; ++i) {
      const d = cast(room, (360 * i) / PER_REV) * 1000 + (noiseMm ? noise.normal(noiseMm) : 0);
      const raw = Number.isFinite(d) && d > 0 && d < 8000 ? Math.trunc(d * 4) & 0xffff : 0;
      out.push({ angle: f + (span * (i - start)) / (PER_PACKET - 1), raw });
    }
  }
  return out;
}

/** The hub's 720-bin scan of one revolution (nearest bin centre, nearest distance). */
export function scan720(room: Room, noise: Noise, noiseMm = 8): number[] {
  const mm = new Array<number>(720).fill(0);
  for (const { angle, raw } of samples(room, noise, noiseMm)) {
    const distance = raw / 4;
    if (distance < 120 || distance > 8000) continue;
    const v = Math.trunc(distance + 0.5);
    let bin = Math.round(angle * 2) % 720;
    if (bin < 0) bin += 720;
    if (mm[bin] === 0 || v < mm[bin]!) mm[bin] = v;
  }
  return mm;
}

/** Encodes one revolution as an X3 zero packet followed by 40-sample packets (parser tests). */
export function x3Revolution(room: Room, noise: Noise, noiseMm: number): number[] {
  const out: number[] = [];
  const packet = (ct: number, fsa: number, lsa: number, s: number[]): void => {
    const f = (((Math.trunc(fsa * 64) & 0xffff) << 1) | 1) & 0xffff;
    const l = (((Math.trunc(lsa * 64) & 0xffff) << 1) | 1) & 0xffff;
    let cs = 0x55aa ^ ((ct | (s.length << 8)) & 0xffff) ^ f ^ l;
    for (const v of s) cs ^= v;
    out.push(0xaa, 0x55, ct, s.length, f & 0xff, f >> 8, l & 0xff, l >> 8, cs & 0xff, (cs >> 8) & 0xff);
    for (const v of s) out.push(v & 0xff, v >> 8);
  };
  packet(1, 0, 0, [0]);
  for (let start = 0; start < PER_REV; start += PER_PACKET) {
    const s: number[] = [];
    for (let i = start; i < start + PER_PACKET; ++i) {
      const d = cast(room, (360 * i) / PER_REV) * 1000 + (noiseMm ? noise.normal(noiseMm) : 0);
      s.push(Number.isFinite(d) && d > 0 && d < 8000 ? Math.trunc(d * 4) & 0xffff : 0);
    }
    packet(0, (360 * start) / PER_REV, (360 * (start + PER_PACKET - 1)) / PER_REV, s);
  }
  return out;
}

export const FRAME_CW: FrameConfig = { lidar_zero_offset_deg: 0, lidar_clockwise: true };

/** Original LiDAR frame (m) -> contract (mm) for a given frame config. */
export function simToContract(x: number, y: number, cfg: FrameConfig = FRAME_CW): Point {
  const r = Math.hypot(x, y) * 1000;
  const a = (Math.atan2(y, x) * 180) / Math.PI;
  const b = ((cfg.lidar_clockwise ? a : -a) + cfg.lidar_zero_offset_deg) * (Math.PI / 180);
  return [r * Math.sin(b), r * Math.cos(b)];
}

/** Contract (mm) -> original LiDAR frame (m). */
export function contractToSim(p: Point, cfg: FrameConfig = FRAME_CW): [number, number] {
  const r = Math.hypot(p[0], p[1]) / 1000;
  const rel = (Math.atan2(p[0], p[1]) * 180) / Math.PI - cfg.lidar_zero_offset_deg;
  const a = ((cfg.lidar_clockwise ? rel : -rel) * Math.PI) / 180;
  return [r * Math.cos(a), r * Math.sin(a)];
}

/** A rectangle in the original's LiDAR frame, as a contract zone polygon. */
export function rectToContractZone(
  id: string, kind: 'rest' | 'exit', x0: number, y0: number, x1: number, y1: number, cfg: FrameConfig = FRAME_CW,
): ContractZone {
  return {
    id, name: id, kind,
    polygon: [simToContract(x0, y0, cfg), simToContract(x1, y0, cfg), simToContract(x1, y1, cfg), simToContract(x0, y1, cfg)],
  };
}

/**
 * The original Harness, one ~7 Hz revolution per step, radar report each step.
 *
 * Timing kept from the original: the X3 hands over a revolution when the NEXT revolution's
 * zero packet arrives, so the scan of `room` at step k reaches the detector at step k+1; with
 * the LiDAR unpowered nothing arrives and the half-finished revolution is handed over when
 * power returns. Radar: presence true -> `occ: "occupied"` with the given target count;
 * presence false -> `occ: "vacant"`, `targets: 0` (see README, test port notes).
 */
export class Harness {
  readonly monitor: FallMonitor;
  readonly noise = new Noise(7);
  now = 1000;
  lidarPowered = true;
  presence = true;
  private pending: number[] | null = null;
  private zones: ContractZone[] = [];
  constructor(readonly cfg: FrameConfig = FRAME_CW) {
    this.monitor = new FallMonitor(cfg);
  }
  get fall() {
    return this.monitor.detector;
  }
  // Advance one ~7 Hz revolution with optional radar target report.
  step(room: Room, radarMotion = 0, radarCount = 1): void {
    if (this.lidarPowered) {
      if (this.pending) this.monitor.onScanLine({ t: 'scan', ms: this.now, mm: this.pending } satisfies ScanLine);
      this.pending = scan720(room, this.noise);
    }
    this.now = u32(this.now + 143);
    this.monitor.onRadarLine(
      this.presence
        ? { ms: this.now, occ: 'occupied', targets: radarCount, motion: radarMotion }
        : { ms: this.now, occ: 'vacant', targets: 0, motion: radarMotion },
    );
    this.monitor.tick(this.now);
  }
  run(room: Room, ms: number): void {
    for (const end = this.now + ms; this.now < end; ) this.step(room);
  }
  learn(): void {
    this.run(new Room(), 7000);
    if (!this.fall.scene.learned()) throw new Error('background not learned');
  }
  addZone(kind: 'rest' | 'exit', x0: number, y0: number, x1: number, y1: number): void {
    this.zones = [...this.zones, rectToContractZone(`z${this.zones.length + 1}`, kind, x0, y0, x1, y1, this.cfg)];
    this.monitor.setZones(this.zones);
  }
}
