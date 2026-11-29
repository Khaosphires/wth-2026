/**
 * Port of `YdlidarX3` from the original YdlidarX3.h: the X3 byte-stream decoder that
 * builds 360 one-degree bins per revolution.
 *
 * NOT on the server path. In this project the hub decodes the X3 (firmware/hub-s3) and the
 * server receives 720-bin `scan` lines (docs/contract.md section A); `adapter.ts` handles
 * those. This port exists so the original's six parser checks run one for one, and so a raw
 * X3 byte capture can be replayed through the detector if one is ever recorded.
 *
 * Original header comment: once powered, the X2/X3 family streams without a start command:
 *   bytes 0-1  PH   0xAA 0x55 (word 0x55AA, little-endian)
 *   byte  2    CT   bit0 = 1 marks the zero-angle packet that starts a new revolution
 *   byte  3    LSN  number of 2-byte samples in this packet
 *   bytes 4-5  FSA  first sample angle, (FSA >> 1) / 64 degrees
 *   bytes 6-7  LSA  last sample angle,  (LSA >> 1) / 64 degrees
 *   bytes 8-9  CS   XOR of every other 16-bit word in the packet
 *   bytes 10.. Si   distance, Si / 4 millimetres; 0 means no return
 */
import { kLidarBins, YdlidarX3K as K } from './config.js';
import type { LidarScan } from './plane-scene.js';
import { sub } from './time.js';

export type ScanSink = (scan: LidarScan) => void;

function emptyScan(): LidarScan {
  return { rangeMm: new Uint16Array(kLidarBins), samples: 0, at: 0 };
}

export class YdlidarX3 {
  static readonly kMinRangeMm = K.kMinRangeMm;
  static readonly kMaxRangeMm = K.kMaxRangeMm;
  static readonly kMinSamplesPerScan = K.kMinSamplesPerScan;
  /** X2-family triangulation correction */
  angleCorrection = true;

  packets = 0;
  rejected = 0;
  scans = 0;
  lastScanAt = 0;
  /** smoothed revolution rate */
  scanHz = 0;

  private readonly buffer_ = new Uint8Array(10 + 2 * K.kMaxSamplesPerPacket);
  private used_ = 0;
  private lastByteAt_ = 0;
  private working_: LidarScan = emptyScan();
  private done_: LidarScan = emptyScan();
  private haveStart_ = false;
  private lastStartAt_ = 0;
  private sink_: ScanSink | null = null;

  setSink(sink: ScanSink | null): void {
    this.sink_ = sink;
  }

  lastScan(): LidarScan {
    return this.done_;
  }

  reset(): void {
    this.used_ = 0;
    this.clearWorking();
    this.haveStart_ = false;
  }

  feed(byte: number, now: number): void {
    now >>>= 0;
    if (this.used_ && sub(now, this.lastByteAt_) > 100) {
      this.used_ = 0;
      ++this.rejected;
    }
    this.lastByteAt_ = now;
    if (this.used_ >= this.buffer_.length) {
      this.used_ = 0;
      ++this.rejected;
    }
    this.buffer_[this.used_++] = byte & 0xff;
    while (this.used_) {
      if (this.buffer_[0] !== 0xaa) { this.discard(1); continue; }
      if (this.used_ < 2) return;
      if (this.buffer_[1] !== 0x55) { this.discard(1); continue; }
      if (this.used_ < 10) return;
      const count = this.buffer_[3]!;
      if (count === 0 || count > K.kMaxSamplesPerPacket) { ++this.rejected; this.discard(1); continue; }
      const size = 10 + 2 * count;
      if (this.used_ < size) return;
      if (!this.checksumOk(count)) { ++this.rejected; this.discard(1); continue; }
      this.decode(count, now);
      ++this.packets;
      this.discard(size);
    }
  }

  static correctionDegrees(distanceMm: number): number {
    if (!(distanceMm > 0)) return 0;
    return Math.atan((21.8 * (155.3 - distanceMm)) / (155.3 * distanceMm)) * 57.29578;
  }

  private word(i: number): number {
    return this.buffer_[i]! | (this.buffer_[i + 1]! << 8);
  }

  private discard(size: number): void {
    this.used_ -= size;
    if (this.used_) this.buffer_.copyWithin(0, size, size + this.used_);
  }

  private clearWorking(): void {
    this.working_.rangeMm.fill(0);
    this.working_.samples = 0;
  }

  private checksumOk(count: number): boolean {
    let cs = this.word(0); // PH
    cs ^= this.word(2); // CT | LSN << 8
    cs ^= this.word(4); // FSA
    cs ^= this.word(6); // LSA
    for (let i = 0; i < count; ++i) cs ^= this.word(10 + 2 * i);
    return cs === this.word(8);
  }

  private finishScan(now: number): void {
    if (this.haveStart_ && this.working_.samples >= K.kMinSamplesPerScan) {
      this.working_.at = now;
      this.done_ = { rangeMm: this.working_.rangeMm.slice(), samples: this.working_.samples, at: now };
      ++this.scans;
      const period = sub(now, this.lastStartAt_);
      if (period > 0 && period < 2000) {
        const hz = 1000.0 / period;
        this.scanHz = this.scanHz > 0 ? 0.8 * this.scanHz + 0.2 * hz : hz;
      }
      this.lastScanAt = now;
      if (this.sink_) this.sink_(this.done_);
    }
    this.haveStart_ = true;
    this.lastStartAt_ = now;
    this.clearWorking();
  }

  private decode(count: number, now: number): void {
    if (this.buffer_[2]! & 0x01) this.finishScan(now);
    if (!this.haveStart_) return; // ignore the partial revolution before the first zero packet
    const fsaRaw = this.word(4);
    const lsaRaw = this.word(6);
    if (!(fsaRaw & 1) || !(lsaRaw & 1)) { ++this.rejected; return; } // check bits must be set
    const fsa = (fsaRaw >> 1) / 64.0;
    const lsa = (lsaRaw >> 1) / 64.0;
    let span = lsa - fsa;
    if (span < 0) span += 360.0;
    for (let i = 0; i < count; ++i) {
      const distance = this.word(10 + 2 * i) / 4.0;
      if (distance < K.kMinRangeMm || distance > K.kMaxRangeMm) continue;
      let angle = fsa + (count > 1 ? (span * i) / (count - 1) : 0.0);
      if (this.angleCorrection) angle += YdlidarX3.correctionDegrees(distance);
      angle = angle % 360.0;
      if (angle < 0) angle += 360.0;
      const bin = Math.trunc(angle) % kLidarBins;
      const mm = Math.trunc(distance + 0.5) & 0xffff;
      const cur = this.working_.rangeMm[bin]!;
      if (!cur || mm < cur) {
        if (!cur) ++this.working_.samples;
        this.working_.rangeMm[bin] = mm;
      }
    }
  }
}
