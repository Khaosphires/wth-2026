import { describe, expect, it } from 'vitest';
import { CONFIRM_MS, emptyActivity, onDoors, onLost, onPerson, timeIn, visitsTo } from '../src/home/activity';
import { roomAt } from '../src/home/layout';
import type { PersonMsg } from '../src/connection/messages';

const T0 = 1_764_340_000_000;

function at(x: number, y: number, ts = T0): PersonMsg {
  return {
    type: 'person', ts, present: true, x_mm: x, y_mm: y, bearing_deg: 0, distance_mm: 1000, speed_mms: 0,
    heading_deg: null, still_s: 0, zone: null, predicted_path: [[x, y], [x, y], [x, y], [x, y]],
  };
}
const gone: PersonMsg = {
  type: 'person', ts: T0, present: false, x_mm: null, y_mm: null, bearing_deg: null, distance_mm: null, speed_mms: null,
  heading_deg: null, still_s: null, zone: null, predicted_path: null,
};

describe('home layout', () => {
  it('puts points in the rooms of the sketch', () => {
    expect(roomAt(-1000, 2800)).toBe('bedroom');
    expect(roomAt(1300, 2800)).toBe('toilet');
    expect(roomAt(-500, 1000)).toBe('living');
    expect(roomAt(1300, 1000)).toBe('kitchen');
    expect(roomAt(-2150, 1000)).toBe('living'); // just past the wall, within 300 mm
    expect(roomAt(0, 5000)).toBeNull(); // far outside
  });
});

describe('activity', () => {
  it('changes room only after the new room lasts a second, and dates the change from when it began', () => {
    let a = onPerson(emptyActivity(), at(-500, 1000), T0);
    a = onPerson(a, at(1300, 1000), T0 + 100); // into the kitchen
    expect(a.segments).toHaveLength(1);
    a = onPerson(a, at(1300, 1000), T0 + 100 + CONFIRM_MS);
    expect(a.segments.map((s) => s.place)).toEqual(['living', 'kitchen']);
    expect(a.segments[1]!.from).toBe(T0 + 100);
    expect(a.events[0]!.text).toBe('Moved to the kitchen');
  });

  it('ignores a flicker across a line', () => {
    let a = onPerson(emptyActivity(), at(-500, 1000), T0);
    a = onPerson(a, at(700, 1000), T0 + 100);
    a = onPerson(a, at(500, 1000), T0 + 400);
    a = onPerson(a, at(500, 1000), T0 + 3000);
    expect(a.segments).toHaveLength(1);
    expect(a.events).toHaveLength(0);
  });

  it('says "not seen", never "went out", and counts toilet visits', () => {
    let a = onPerson(emptyActivity(), at(1300, 2800), T0); // toilet
    a = onPerson(a, gone, T0 + 60_000);
    a = onPerson(a, gone, T0 + 62_000);
    expect(a.events[0]!.text).toBe('Not seen in the home');
    a = onPerson(a, at(1300, 2800), T0 + 120_000);
    a = onPerson(a, at(1300, 2800), T0 + 122_000);
    expect(a.events[0]!.text).toBe('Seen again in the toilet');
    const v = visitsTo(a.segments, 'toilet', T0 + 180_000, true);
    expect(v.count).toBe(2);
    expect(v.longestMs).toBe(60_000);
    expect(v.currentMs).toBe(60_000);
  });

  it('never counts a data gap as time in a room', () => {
    let a = onPerson(emptyActivity(), at(-500, 1000), T0);
    a = onLost(a, T0 + 10_000);
    a = onPerson(a, at(-500, 1000), T0 + 70_000);
    expect(timeIn(a.segments, T0 + 80_000).living).toBe(20_000);
  });

  it('words a door crossing without a direction', () => {
    let a = onDoors(emptyActivity(), { type: 'doors', ts: T0, doors: [{ id: 1, name: 'Main door', online: true, blocked: false, crossings: 0, last_crossing_ts: null }] }, T0, (t) => t);
    expect(a.events).toHaveLength(0);
    a = onDoors(a, { type: 'doors', ts: T0, doors: [{ id: 1, name: 'Main door', online: true, blocked: false, crossings: 1, last_crossing_ts: T0 + 5 }] }, T0, (t) => t);
    expect(a.events[0]!.text).toBe('Main door: someone crossed');
    expect(a.events[0]!.text).not.toMatch(/enter|left|leave|came|went/i);
  });
});
