import { describe, expect, it } from 'vitest';
import { countdownOf } from '../src/lib/alerts';
import { NO_READING, ago, countdown, duration, learnedFrom, metres, num, usualStay } from '../src/lib/format';
import { DEFAULT_BOUNDS, boundsOf, outlineRuns, viewBoxOf } from '../src/lib/geometry';
import { placeLabels } from '../src/lib/places';
import { parseMessage, type AlertMsg } from '../src/connection/messages';
import { alertView, sensors } from '../src/state/freshness';
import { Store, nextTrail } from '../src/state/store';

const T0 = 1_764_340_000_000;

describe('format: null is never a number', () => {
  it('num returns null for null, undefined and NaN, and keeps a real 0', () => {
    expect(num(null)).toBeNull();
    expect(num(undefined)).toBeNull();
    expect(num(Number.NaN)).toBeNull();
    expect(num(0)).toBe('0');
    expect(num(14.26, 1)).toBe('14.3');
    expect(metres(null)).toBeNull();
    expect(metres(820)).toBe('0.8 m');
    expect(NO_READING).toBe('No reading');
  });

  it('durations read naturally', () => {
    expect(duration(400, true)).toBe('0.4 s');
    expect(duration(12_000)).toBe('12 s');
    expect(duration(80_000)).toBe('1 min 20 s');
    expect(duration(21 * 60_000)).toBe('21 min');
    expect(duration(125 * 60_000)).toBe('2 h 5 min');
    expect(duration(4320 * 60_000)).toBe('3 days');
    expect(duration(-50)).toBe('0 s');
    expect(ago(300)).toBe('just now');
    expect(countdown(8_200)).toBe('0:09');
    expect(countdown(-1)).toBe('0:00');
    expect(usualStay(1260)).toBe('about 21 min');
  });

  it('learned_from always names the source in plain words', () => {
    expect(learnedFrom('synthetic', 4320)).toBe('Learned from 3 days of simulated data');
    expect(learnedFrom('recorded', 12)).toBe('Learned from 12 min of recordings made here');
    expect(learnedFrom('live', 0)).toBe('Learned from live observation');
  });
});

describe('geometry', () => {
  it('splits the outline at gaps so no fake wall is drawn across a doorway', () => {
    const runs = outlineRuns([
      [0, 3000],
      [200, 3000],
      [400, 3000],
      [2000, 3000], // gap: a doorway
      [2200, 3000],
    ]);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toHaveLength(3);
    expect(runs[1]).toHaveLength(2);
  });

  it('closes the loop only when the last point is near the first', () => {
    const square = outlineRuns([
      [0, 0],
      [300, 0],
      [300, 300],
      [0, 300],
    ]);
    expect(square).toHaveLength(1);
    expect(square[0]![square[0]!.length - 1]).toEqual([0, 0]);
  });

  it('falls back to a default room and always includes the device', () => {
    expect(boundsOf([])).toEqual(DEFAULT_BOUNDS);
    const b = boundsOf([[1000, 3000]]);
    expect(b.minX).toBeLessThan(0);
    expect(b.minY).toBeLessThan(0);
    expect(viewBoxOf({ minX: -1, maxX: 1, minY: 0, maxY: 2 })).toBe('-1 -2 2 2');
  });

  it('numbers unnamed places consistently', () => {
    const labels = placeLabels([
      { id: 'a', name: 'Chair', x_mm: 0, y_mm: 0, visits: 1, usual_stay_s: 1 },
      { id: 'b', name: null, x_mm: 0, y_mm: 0, visits: 1, usual_stay_s: 1 },
      { id: 'c', name: '  ', x_mm: 0, y_mm: 0, visits: 1, usual_stay_s: 1 },
    ]);
    expect([...labels.values()]).toEqual(['Chair', 'Spot 1', 'Spot 2']);
  });
});

function alertMsg(over: Partial<AlertMsg>): AlertMsg {
  return {
    type: 'alert',
    ts: T0,
    level: 'normal',
    reason: null,
    message: 'No alert.',
    location: null,
    since_ts: null,
    escalates_at_ts: null,
    history: [],
    still_alerts_paused: false,
    ...over,
  };
}

describe('alerts', () => {
  it('counts down in laptop time, corrected for the server clock', () => {
    const a = alertMsg({ level: 'warning', reason: 'still_too_long', since_ts: T0, escalates_at_ts: T0 + 10_000 });
    // server clock is 2 s ahead of the laptop
    const cd = countdownOf(a, 2000, T0 - 2000 + 4000);
    expect(cd?.remainingMs).toBe(6000);
    expect(cd?.fraction).toBeCloseTo(0.6);
    expect(cd?.due).toBe(false);
    expect(countdownOf(a, 2000, T0 + 20_000)?.due).toBe(true);
    expect(countdownOf(alertMsg({ level: 'emergency', reason: 'fall', since_ts: T0 }), 0, T0)).toBeNull();
  });

  it('never shows "normal" without data', () => {
    const store = new Store(T0);
    expect(alertView(store.getState(), T0)).toEqual({ kind: 'no-data', why: 'disconnected' });
    store.setConnection('open', T0);
    expect(alertView(store.getState(), T0)).toEqual({ kind: 'no-data', why: 'never' });
    store.apply(alertMsg({ level: 'warning', reason: 'still_too_long', since_ts: T0, escalates_at_ts: T0 + 10_000 }), T0);
    expect(alertView(store.getState(), T0 + 1000).kind).toBe('live');
    // a warning repeats every second; silence means stale
    expect(alertView(store.getState(), T0 + 10_000)).toEqual({ kind: 'no-data', why: 'stale' });
    // a normal alert is only sent on change, so it stays valid while connected
    store.apply(alertMsg({}), T0 + 11_000);
    expect(alertView(store.getState(), T0 + 60_000).kind).toBe('live');
    store.setConnection('closed', T0 + 61_000);
    expect(alertView(store.getState(), T0 + 61_000)).toEqual({ kind: 'no-data', why: 'disconnected' });
  });
});

describe('store', () => {
  it('treats sensors as unknown when health is missing or old', () => {
    const store = new Store(T0);
    store.setConnection('open', T0);
    expect(sensors(store.getState(), T0).lidar).toBe('unknown');
    store.apply({ type: 'health', ts: T0, hub: 'online', lidar: 'offline', radar: 'unpaired', source: 'mock' }, T0);
    expect(sensors(store.getState(), T0 + 500)).toEqual({ hub: 'online', lidar: 'offline', radar: 'unpaired' });
    expect(sensors(store.getState(), T0 + 10_000).lidar).toBe('unknown');
  });

  it('keeps a short trail and drops it when the person is gone', () => {
    const present = {
      type: 'person' as const, ts: T0, present: true, x_mm: 100, y_mm: 900, bearing_deg: 6, distance_mm: 905,
      speed_mms: 300, heading_deg: 0, still_s: 0, zone: null, predicted_path: [[100, 950], [100, 1000], [100, 1050], [100, 1100]] as [number, number][],
    };
    const t1 = nextTrail([], present, T0);
    const t2 = nextTrail(t1, { ...present, y_mm: 1000 }, T0 + 5000);
    expect(t2).toHaveLength(1); // the first point is older than 3 s
    const gone = nextTrail(t2, { ...present, present: false, x_mm: null, y_mm: null, bearing_deg: null, distance_mm: null, speed_mms: null, heading_deg: null, still_s: null, predicted_path: null }, T0 + 5100);
    expect(gone).toEqual([]);
  });
});

describe('vitals history', () => {
  it('stores stale or missing readings as gaps, never as numbers', async () => {
    const { nextVitalsHistory } = await import('../src/state/store');
    const v = { type: 'vitals' as const, ts: T0, occupancy: 'occupied' as const, heart_bpm: 70, breath_rpm: 15, distance_mm: 800, age_ms: 100 };
    let h = nextVitalsHistory([], v, T0);
    h = nextVitalsHistory(h, { ...v, age_ms: 9000 }, T0 + 250);
    h = nextVitalsHistory(h, { ...v, heart_bpm: null, breath_rpm: null, occupancy: 'unknown' }, T0 + 500);
    expect(h.map((x) => x.heart)).toEqual([70, null, null]);
    expect(nextVitalsHistory(h, v, T0 + 200_000)).toHaveLength(1);
  });
});

describe('messages', () => {
  it('accepts the fall-check reasons, alert location and exit zones from docs/contract.md', () => {
    const a = parseMessage(JSON.stringify({ ...alertMsg({ level: 'emergency', reason: 'fall', since_ts: T0, message: 'Check on them now.' }), location: [900, 2200] }));
    expect(a.ok).toBe(true);
    const r = parseMessage(
      JSON.stringify({ type: 'room', ts: T0, status: 'ready', outline: [], zones: [{ id: 'door', name: 'Door', kind: 'exit', polygon: [[0, 0]] }] }),
    );
    expect(r.ok).toBe(true);
  });

  it('rejects junk without throwing', () => {
    expect(parseMessage('').ok).toBe(false);
    expect(parseMessage('{"type":"vitals"').ok).toBe(false);
    expect(parseMessage(JSON.stringify({ type: 'person', ts: T0 })).ok).toBe(false);
    expect(parseMessage(JSON.stringify({ type: 'ack' })).ok).toBe(false);
  });
});
