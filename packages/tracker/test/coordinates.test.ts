/**
 * Coordinate convention, checked with HAND-MADE scans (not the simulator, which shares the mapping
 * code and would hide a sign error): a round wall at 4 m, plus a blob of returns at 2 m around one bin.
 */
import { describe, expect, it } from 'vitest';
import { binToBearingDeg, PersonTracker, type PersonFields } from '../src/index.js';

function wallScan(ms: number): { ms: number; mm: number[] } {
  return { ms, mm: new Array<number>(720).fill(4000) };
}

function blobScan(ms: number, centreBin: number, rangeMm: number): { ms: number; mm: number[] } {
  const s = wallScan(ms);
  for (let d = -8; d <= 8; d++) s.mm[(centreBin + d + 720) % 720] = rangeMm;
  return s;
}

function personAt(cfg: { lidar_clockwise: boolean; lidar_zero_offset_deg: number }, bin: number): PersonFields {
  const t = new PersonTracker({ config: cfg });
  let ms = 0;
  for (let k = 0; k < 70; k++) t.onScan(wallScan((ms += 167)));
  expect(t.room.status).toBe('ready');
  let last: PersonFields | undefined;
  for (let k = 0; k < 6; k++) last = t.onScan(blobScan((ms += 167), bin, 2000)).person;
  return last!;
}

describe('coordinate convention (contract: +y forward, +x right, bearing clockwise from straight ahead)', () => {
  for (const clockwise of [true, false]) {
    describe(`lidar_clockwise = ${clockwise}, zero offset 0`, () => {
      it('a person straight ahead at 2 m gives x ~ 0, y ~ 2000, bearing ~ 0 (bin 0, cluster wraps 719 -> 0)', () => {
        const p = personAt({ lidar_clockwise: clockwise, lidar_zero_offset_deg: 0 }, 0);
        expect(p.present).toBe(true);
        expect(Math.abs(p.x_mm!)).toBeLessThan(30);
        expect(p.y_mm!).toBeGreaterThan(1950);
        expect(p.y_mm!).toBeLessThan(2200); // 2000 + surface_to_centre_mm (120)
        expect(Math.abs(p.bearing_deg!)).toBeLessThan(1);
      });
      it('a person to the device right gives positive x and positive bearing', () => {
        // Clockwise LiDAR: right (+90 deg) is LiDAR angle 90 = bin 180. Counter-clockwise: LiDAR angle 270 = bin 540.
        const bin = clockwise ? 180 : 540;
        const p = personAt({ lidar_clockwise: clockwise, lidar_zero_offset_deg: 0 }, bin);
        expect(p.present).toBe(true);
        expect(p.x_mm!).toBeGreaterThan(1950);
        expect(Math.abs(p.y_mm!)).toBeLessThan(30);
        expect(p.bearing_deg!).toBeGreaterThan(89);
        expect(p.bearing_deg!).toBeLessThan(91);
      });
      it('a person to the device left gives negative x and negative bearing', () => {
        const bin = clockwise ? 540 : 180;
        const p = personAt({ lidar_clockwise: clockwise, lidar_zero_offset_deg: 0 }, bin);
        expect(p.x_mm!).toBeLessThan(-1950);
        expect(p.bearing_deg!).toBeLessThan(-89);
      });
    });
  }

  it('lidar_zero_offset_deg rotates the frame: offset 90 puts LiDAR angle 0 on the device right', () => {
    expect(binToBearingDeg(0, { lidar_clockwise: true, lidar_zero_offset_deg: 90 })).toBe(90);
    const p = personAt({ lidar_clockwise: true, lidar_zero_offset_deg: 90 }, 0);
    expect(p.x_mm!).toBeGreaterThan(1950);
    expect(p.bearing_deg!).toBeCloseTo(90, 0);
  });

  it('bearing stays inside -180..180 behind the device', () => {
    const p = personAt({ lidar_clockwise: true, lidar_zero_offset_deg: 0 }, 360);
    expect(p.y_mm!).toBeLessThan(-1950);
    expect(Math.abs(p.bearing_deg!)).toBeGreaterThan(179);
    expect(Math.abs(p.bearing_deg!)).toBeLessThanOrEqual(180);
  });
});
