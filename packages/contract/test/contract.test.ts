import { describe, expect, it } from 'vitest';
import {
  DOOR_OFFLINE_AFTER_MS,
  SCAN_BIN_COUNT,
  WS_PORT,
  parseClientMessage,
  parseHubLine,
  parseServerMessage,
  serverInvariantViolations,
  type ServerMessage,
} from '../src/index.js';

/** The three example lines from docs/contract.md section A (the scan line has its 720 values filled in). */
const STATUS_EXAMPLE =
  '{"t":"status","ms":12000,"lidar":true,"lidar_hz":6.1,"lidar_baud":115200,"radar_paired":true,"radar_age_ms":180,"doors":[{"id":1,"age_ms":420,"blocked":false}],"fw":"0.2.0"}';
/** The same line from firmware 0.1.0, which predates door sensors. */
const STATUS_V01 =
  '{"t":"status","ms":12000,"lidar":true,"lidar_hz":6.1,"lidar_baud":115200,"radar_paired":true,"radar_age_ms":180,"fw":"0.1.0"}';
/** The same radar line from firmware 0.1.0, which predates `motion`. */
const RADAR_V01 =
  '{"t":"radar","ms":12010,"node":1,"occ":"occupied","heart":71.4,"breath":14.2,"dist_mm":820,"tx_mm":-40,"ty_mm":815,"targets":1,"frames":4410}';
/** The radar line from firmware 0.2.1, which adds the reason code `why` after `occ`. */
const RADAR_V021 =
  '{"t":"radar","ms":12010,"node":1,"occ":"occupied","why":0,"heart":71.4,"breath":14.2,"dist_mm":820,"tx_mm":-40,"ty_mm":815,"targets":1,"motion":3,"frames":4410}';
const DOOR_EXAMPLE = '{"t":"door","ms":12400,"door":1,"crossings":7}';
const RADAR_EXAMPLE =
  '{"t":"radar","ms":12010,"node":1,"occ":"occupied","heart":71.4,"breath":14.2,"dist_mm":820,"tx_mm":-40,"ty_mm":815,"targets":1,"motion":3,"frames":4410}';
const scanLine = (n = SCAN_BIN_COUNT, fill: (i: number) => unknown = (i) => (i % 7 === 0 ? 0 : 1500 + i)) =>
  JSON.stringify({ t: 'scan', ms: 12050, mm: Array.from({ length: n }, (_, i) => fill(i)) });

const radar = (patch: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(RADAR_EXAMPLE), ...patch });
const status = (patch: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(STATUS_EXAMPLE), ...patch });

describe('constants', () => {
  it('exports the port and bin count from the contract', () => {
    expect(DOOR_OFFLINE_AFTER_MS).toBe(5000);
    expect(WS_PORT).toBe(8787);
    expect(SCAN_BIN_COUNT).toBe(720);
  });
});

describe('parseHubLine: accepts the document examples', () => {
  it('status', () => {
    const r = parseHubLine(STATUS_EXAMPLE);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.t === 'status') {
      expect(r.value.lidar).toBe(true);
      expect(r.value.lidar_hz).toBe(6.1);
      expect(r.value.radar_age_ms).toBe(180);
      expect(r.value.fw).toBe('0.2.0');
      expect(r.value.doors).toEqual([{ id: 1, age_ms: 420, blocked: false }]);
    } else throw new Error('expected a status line');
  });

  it('door', () => {
    const r = parseHubLine(DOOR_EXAMPLE);
    expect(r).toEqual({ ok: true, value: { t: 'door', ms: 12400, door: 1, crossings: 7 } });
  });

  it('status from firmware 0.1.0 (no doors) is accepted and read as an empty door list', () => {
    const r = parseHubLine(STATUS_V01);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.t === 'status') {
      expect(r.value.doors).toEqual([]);
      expect(r.value.fw).toBe('0.1.0');
    } else throw new Error('expected a status line');
  });

  it('status with an empty doors list, several doors and a blocked door', () => {
    for (const doors of [[], [{ id: 1, age_ms: 0, blocked: true }, { id: 8, age_ms: 4999.5, blocked: false }]]) {
      const r = parseHubLine(status({ doors }));
      expect(r.ok).toBe(true);
      if (r.ok && r.value.t === 'status') expect(r.value.doors).toEqual(doors);
    }
  });

  it('radar', () => {
    const r = parseHubLine(RADAR_EXAMPLE);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.t === 'radar') {
      expect(r.value.occ).toBe('occupied');
      expect(r.value.heart).toBe(71.4);
      expect(r.value.tx_mm).toBe(-40);
      expect(r.value.frames).toBe(4410);
      expect(r.value.motion).toBe(3);
    } else throw new Error('expected a radar line');
  });

  it('radar from firmware 0.1.0 (no motion) is accepted and read as motion null', () => {
    const r = parseHubLine(RADAR_V01);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.t === 'radar') {
      expect(r.value.motion).toBeNull();
      expect(r.value.heart).toBe(71.4);
    } else throw new Error('expected a radar line');
  });

  it('radar with motion null, zero or fractional is accepted and stays as sent', () => {
    for (const motion of [null, 0, 3, 0.25, 120.5]) {
      const r = parseHubLine(radar({ motion }));
      expect(r.ok).toBe(true);
      if (r.ok && r.value.t === 'radar') expect(r.value.motion).toBe(motion);
    }
  });

  it('radar from firmware 0.2.1 carries why, 0 to 3, and keeps it', () => {
    const r = parseHubLine(RADAR_V021);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.t === 'radar') {
      expect(r.value.why).toBe(0);
      expect(r.value.motion).toBe(3);
    } else throw new Error('expected a radar line');
    for (const why of [0, 1, 2, 3]) {
      const x = parseHubLine(radar({ why }));
      expect(x.ok).toBe(true);
      if (x.ok && x.value.t === 'radar') expect(x.value.why).toBe(why);
    }
  });

  it('radar from firmware 0.2.0 or earlier (no why) is accepted and why stays undefined, not 0', () => {
    for (const line of [RADAR_EXAMPLE, RADAR_V01]) {
      const r = parseHubLine(line);
      expect(r.ok).toBe(true);
      if (r.ok && r.value.t === 'radar') {
        expect(r.value.why).toBeUndefined();
        expect('why' in r.value).toBe(false);
      } else throw new Error('expected a radar line');
    }
  });

  it('scan with exactly 720 bins, zeros allowed', () => {
    const r = parseHubLine(scanLine());
    expect(r.ok).toBe(true);
    if (r.ok && r.value.t === 'scan') expect(r.value.mm).toHaveLength(720);
  });

  it('accepts nulls where the contract allows them', () => {
    expect(
      parseHubLine(
        radar({ occ: 'unknown', heart: null, breath: null, dist_mm: null, tx_mm: null, ty_mm: null, targets: 0 }),
      ).ok,
    ).toBe(true);
    expect(parseHubLine(status({ lidar: false, lidar_hz: null, lidar_baud: null, radar_age_ms: null })).ok).toBe(true);
  });

  it('tolerates surrounding whitespace and a trailing CR', () => {
    expect(parseHubLine(`  ${STATUS_EXAMPLE}\r`).ok).toBe(true);
  });
});

describe('parseHubLine: rejects bad input', () => {
  const rejects: Array<[string, string]> = [
    ['scan with 719 bins', scanLine(719)],
    ['scan with 721 bins', scanLine(721)],
    ['scan with a negative distance', scanLine(720, (i) => (i === 3 ? -5 : 100))],
    ['scan with a fractional bin', scanLine(720, (i) => (i === 3 ? 10.5 : 100))],
    ['scan with a string bin', scanLine(720, (i) => (i === 3 ? '100' : 100))],
    ['scan with a null bin (use 0 for no return)', scanLine(720, (i) => (i === 3 ? null : 100))],
    ['heart as a string', radar({ heart: '71.4' })],
    ['heart as an object', radar({ heart: {} })],
    ['heart as an array', radar({ heart: [71] })],
    ['heart as a boolean', radar({ heart: true })],
    ['occ not in the enum', radar({ occ: 'present' })],
    ['occ null', radar({ occ: null })],
    ['motion as a string', radar({ motion: '3' })],
    ['motion as an object', radar({ motion: {} })],
    ['motion as a boolean', radar({ motion: true })],
    ['why out of range (4)', radar({ why: 4 })],
    ['why out of range (-1)', radar({ why: -1 })],
    ['why fractional', radar({ why: 1.5 })],
    ['why null', radar({ why: null })],
    ['why as a string', radar({ why: '2' })],
    ['why as a boolean', radar({ why: true })],
    ['targets fractional', radar({ targets: 1.5 })],
    ['frames negative', radar({ frames: -1 })],
    ['node a string', radar({ node: 'one' })],
    ['lidar_hz as a string', status({ lidar_hz: '6.1' })],
    ['lidar as a number', status({ lidar: 1 })],
    ['fw missing', JSON.stringify({ ...JSON.parse(STATUS_EXAMPLE), fw: undefined })],
    ['door id 0', JSON.stringify({ ...JSON.parse(DOOR_EXAMPLE), door: 0 })],
    ['door id 9', JSON.stringify({ ...JSON.parse(DOOR_EXAMPLE), door: 9 })],
    ['door id fractional', JSON.stringify({ ...JSON.parse(DOOR_EXAMPLE), door: 1.5 })],
    ['door id a string', JSON.stringify({ ...JSON.parse(DOOR_EXAMPLE), door: '1' })],
    ['door crossings negative', JSON.stringify({ ...JSON.parse(DOOR_EXAMPLE), crossings: -1 })],
    ['door crossings null', JSON.stringify({ ...JSON.parse(DOOR_EXAMPLE), crossings: null })],
    ['status doors null', status({ doors: null })],
    ['status doors a string', status({ doors: 'none' })],
    ['status doors an object', status({ doors: { id: 1 } })],
    ['status door with id 0', status({ doors: [{ id: 0, age_ms: 1, blocked: false }] })],
    ['status door with id 9', status({ doors: [{ id: 9, age_ms: 1, blocked: false }] })],
    ['status door with age_ms null', status({ doors: [{ id: 1, age_ms: null, blocked: false }] })],
    ['status door with age_ms negative', status({ doors: [{ id: 1, age_ms: -1, blocked: false }] })],
    ['status door blocked as a number', status({ doors: [{ id: 1, age_ms: 1, blocked: 1 }] })],
    ['status door missing blocked', status({ doors: [{ id: 1, age_ms: 1 }] })],
    ['unknown t', '{"t":"ping","ms":1}'],
    ['t missing', '{"ms":1}'],
    ['ms as a string', status({ ms: '12000' })],
  ];
  it.each(rejects)('%s', (_name, line) => {
    expect(parseHubLine(line).ok).toBe(false);
  });

  it.each(['dist_mm', 'tx_mm', 'ty_mm', 'heart', 'breath', 'occ', 'targets', 'frames', 'node', 'ms'])(
    'radar line missing %s',
    (field) => {
      const o = JSON.parse(RADAR_EXAMPLE) as Record<string, unknown>;
      delete o[field];
      expect(parseHubLine(JSON.stringify(o)).ok).toBe(false);
    },
  );

  it.each(['ms', 'door', 'crossings'])('door line missing %s', (field) => {
    const o = JSON.parse(DOOR_EXAMPLE) as Record<string, unknown>;
    delete o[field];
    expect(parseHubLine(JSON.stringify(o)).ok).toBe(false);
  });

  it.each(['lidar', 'lidar_hz', 'lidar_baud', 'radar_paired', 'radar_age_ms', 'fw', 'ms'])(
    'status line missing %s',
    (field) => {
      const o = JSON.parse(STATUS_EXAMPLE) as Record<string, unknown>;
      delete o[field];
      expect(parseHubLine(JSON.stringify(o)).ok).toBe(false);
    },
  );

  it('reports a typed error with a kind, never a thrown exception', () => {
    const r = parseHubLine('not json at all');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe('not_json');
      expect(r.error.message.length).toBeGreaterThan(0);
    }
    const r2 = parseHubLine(radar({ heart: 'x' }));
    if (!r2.ok) {
      expect(r2.error.kind).toBe('invalid');
      expect(r2.error.issues?.[0]).toContain('heart');
    } else throw new Error('expected rejection');
    const r3 = parseHubLine('   ');
    if (!r3.ok) expect(r3.error.kind).toBe('empty');
    else throw new Error('expected rejection');
  });
});

describe('parseHubLine never throws', () => {
  const garbage: unknown[] = [
    '',
    ' ',
    '{',
    '}',
    '{"t":',
    '{"t":"scan","ms":1,"mm":[',
    'null',
    'true',
    '1',
    '"x"',
    '[]',
    '[1,2,3]',
    '{}',
    '{"t":null}',
    '{"__proto__":{"t":"scan"}}',
    '{"t":"scan","constructor":{"prototype":1}}',
    '\u0000\u0001\u0002',
    '���',
    'é'.repeat(10_000),
    '{"t":"status"' + ','.repeat(5000) + '}',
    '[['.repeat(50_000),
    undefined,
    null,
    42,
    {},
    [],
    Symbol('x'),
    () => 1,
  ];
  it.each(garbage.map((g, i) => [i, g] as const))('garbage #%i', (_i, g) => {
    expect(() => parseHubLine(g as string)).not.toThrow();
    expect(parseHubLine(g as string).ok).toBe(false);
  });

  it('survives 2000 seeded random strings and random truncations of real lines', () => {
    let s = 12345;
    const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const alphabet = '{}[]",:0123456789tnulfalse scanradarstatusmm_ms\n\t\\é\u0000';
    const real = [STATUS_EXAMPLE, RADAR_EXAMPLE, scanLine()];
    for (let i = 0; i < 2000; i++) {
      const len = Math.floor(rnd() * 80);
      let str = '';
      for (let k = 0; k < len; k++) str += alphabet[Math.floor(rnd() * alphabet.length)];
      expect(() => parseHubLine(str)).not.toThrow();
      const line = real[i % real.length] as string;
      const cut = line.slice(0, Math.floor(rnd() * line.length));
      expect(() => parseHubLine(cut)).not.toThrow();
      // a truncated line is never accepted
      if (cut.length < line.length - 1) expect(parseHubLine(cut).ok).toBe(false);
    }
  });
});

const NOW = 1_764_000_000_000;
const goodServer: Record<ServerMessage['type'], unknown> = {
  room: {
    type: 'room',
    ts: NOW,
    status: 'ready',
    outline: [
      [0, -60],
      [2000, -60],
    ],
    zones: [{ id: 'chair', name: 'Chair', kind: 'rest', polygon: [[-400, 300], [400, 300], [400, 1000]] },
      { id: 'doorway', name: 'Doorway', kind: 'exit', polygon: [[-2000, 1700], [-1500, 1700], [-1500, 2700]] }],
  },
  person: {
    type: 'person',
    ts: NOW,
    present: true,
    x_mm: 80,
    y_mm: 750,
    bearing_deg: 6.1,
    distance_mm: 754,
    speed_mms: 0,
    heading_deg: null,
    still_s: 12,
    zone: 'chair',
    predicted_path: [[80, 750], [80, 750], [80, 750], [80, 750]],
  },
  vitals: {
    type: 'vitals',
    ts: NOW,
    occupancy: 'occupied',
    heart_bpm: 70.2,
    breath_rpm: 15.1,
    distance_mm: 754,
    age_ms: 60,
  },
  alert: {
    type: 'alert',
    ts: NOW,
    level: 'warning',
    reason: 'still_too_long',
    message: 'x',
    location: [900, 2200],
    since_ts: NOW - 1000,
    escalates_at_ts: NOW + 9000,
    history: [{ ts: NOW - 1000, level: 'warning', reason: 'still_too_long', message: 'x' }],
  },
  habits: {
    type: 'habits',
    ts: NOW,
    status: 'ready',
    places: [
      { id: 'chair', name: 'Chair', x_mm: 80, y_mm: 750, visits: 23, usual_stay_s: 1260 },
      { id: 'spot-2', name: null, x_mm: 900, y_mm: 2200, visits: 9, usual_stay_s: 95 },
    ],
    likely_next: { place_id: 'spot-2', probability: 0.62 },
    learned_from: { source: 'synthetic', minutes: 4320 },
  },
  doors: {
    type: 'doors',
    ts: NOW,
    doors: [
      { id: 1, name: 'Bedroom door', online: true, blocked: false, crossings: 7, last_crossing_ts: NOW - 4000 },
      { id: 2, name: null, online: false, blocked: false, crossings: 0, last_crossing_ts: null },
    ],
  },
  health: { type: 'health', ts: NOW, hub: 'online', lidar: 'online', radar: 'unpaired', source: 'mock' },
};

describe('server messages', () => {
  it.each(Object.entries(goodServer))('accepts a valid %s', (_t, msg) => {
    expect(parseServerMessage(JSON.stringify(msg)).ok).toBe(true);
    expect(parseServerMessage(msg).ok).toBe(true);
  });

  it('accepts nulls for absent person and vitals', () => {
    const p = { type: 'person', ts: NOW, present: false, x_mm: null, y_mm: null, bearing_deg: null, distance_mm: null, speed_mms: null, heading_deg: null, still_s: null, zone: null, predicted_path: null };
    const v = { type: 'vitals', ts: NOW, occupancy: 'unknown', heart_bpm: null, breath_rpm: null, distance_mm: null, age_ms: null };
    const a = { type: 'alert', ts: NOW, level: 'normal', reason: null, message: 'ok', location: null, since_ts: null, escalates_at_ts: null, history: [] };
    for (const m of [p, v, a]) expect(parseServerMessage(m).ok).toBe(true);
  });

  it('an alert without still_alerts_paused (an older sender) is read as false; true is kept; a non-boolean is rejected', () => {
    const a = { type: 'alert', ts: NOW, level: 'normal', reason: null, message: 'ok', location: null, since_ts: null, escalates_at_ts: null, history: [] };
    const old = parseServerMessage(a);
    expect(old.ok && old.value.type === 'alert' && old.value.still_alerts_paused).toBe(false);
    const paused = parseServerMessage({ ...a, still_alerts_paused: true });
    expect(paused.ok && paused.value.type === 'alert' && paused.value.still_alerts_paused).toBe(true);
    expect(parseServerMessage({ ...a, still_alerts_paused: 'yes' }).ok).toBe(false);
  });

  const bad: Array<[string, unknown]> = [
    ['alert level critical', { ...(goodServer.alert as object), level: 'critical' }],
    ['alert reason made up', { ...(goodServer.alert as object), reason: 'fell' }],
    ['alert location missing', { ...(goodServer.alert as object), location: undefined }],
    ['alert location with 3 numbers', { ...(goodServer.alert as object), location: [1, 2, 3] }],
    ['alert location as a string', { ...(goodServer.alert as object), location: '900,2200' }],
    ['alert reason made up (fell)', { ...(goodServer.alert as object), reason: 'fell' }],
    ['alert history entry with a made-up reason', { ...(goodServer.alert as object), history: [{ ts: NOW, level: 'warning', reason: 'fell', message: '' }] }],
    ['alert history longer than 20', { ...(goodServer.alert as object), history: Array.from({ length: 21 }, () => ({ ts: NOW, level: 'normal', reason: null, message: '' })) }],
    ['alert history entry with a bad level', { ...(goodServer.alert as object), history: [{ ts: NOW, level: 'bad', reason: null, message: '' }] }],
    ['alert history missing', { ...(goodServer.alert as object), history: undefined }],
    ['alert escalates_at_ts as string', { ...(goodServer.alert as object), escalates_at_ts: 'soon' }],
    ['person predicted_path with 3 points', { ...(goodServer.person as object), predicted_path: [[0, 0], [0, 0], [0, 0]] }],
    ['person predicted_path with a 3-number point', { ...(goodServer.person as object), predicted_path: [[0, 0, 0], [0, 0], [0, 0], [0, 0]] }],
    ['person heading 400', { ...(goodServer.person as object), heading_deg: 400 }],
    ['person predicted_path missing', { ...(goodServer.person as object), predicted_path: undefined }],
    ['person bearing 200', { ...(goodServer.person as object), bearing_deg: 200 }],
    ['person present missing', { ...(goodServer.person as object), present: undefined }],
    ['vitals occupancy made up', { ...(goodServer.vitals as object), occupancy: 'asleep' }],
    ['vitals heart 0-as-string', { ...(goodServer.vitals as object), heart_bpm: '0' }],
    ['health radar made up', { ...(goodServer.health as object), radar: 'maybe' }],
    ['health source made up', { ...(goodServer.health as object), source: 'file' }],
    ['room status made up', { ...(goodServer.room as object), status: 'done' }],
    ['room point with 3 numbers', { ...(goodServer.room as object), outline: [[1, 2, 3]] }],
    ['room zone kind made up', { ...(goodServer.room as object), zones: [{ id: 'a', name: 'a', kind: 'bed', polygon: [] }] }],
    ['missing ts', { ...(goodServer.health as object), ts: undefined }],
    ['habits status made up', { ...(goodServer.habits as object), status: 'done' }],
    ['habits source made up', { ...(goodServer.habits as object), learned_from: { source: 'guess', minutes: 1 } }],
    ['habits probability 1.5', { ...(goodServer.habits as object), likely_next: { place_id: 'chair', probability: 1.5 } }],
    ['habits place without visits', { ...(goodServer.habits as object), places: [{ id: 'a', name: null, x_mm: 0, y_mm: 0, usual_stay_s: 1 }] }],
    ['habits visits fractional', { ...(goodServer.habits as object), places: [{ id: 'a', name: null, x_mm: 0, y_mm: 0, visits: 1.5, usual_stay_s: 1 }] }],
    ['habits learned_from missing', { ...(goodServer.habits as object), learned_from: undefined }],
    ['doors door id 9', { ...(goodServer.doors as object), doors: [{ id: 9, name: null, online: true, blocked: false, crossings: 0, last_crossing_ts: null }] }],
    ['doors door name a number', { ...(goodServer.doors as object), doors: [{ id: 1, name: 5, online: true, blocked: false, crossings: 0, last_crossing_ts: null }] }],
    ['doors door missing last_crossing_ts', { ...(goodServer.doors as object), doors: [{ id: 1, name: null, online: true, blocked: false, crossings: 0 }] }],
    ['doors door crossings negative', { ...(goodServer.doors as object), doors: [{ id: 1, name: null, online: true, blocked: false, crossings: -1, last_crossing_ts: null }] }],
    ['doors door online as a string', { ...(goodServer.doors as object), doors: [{ id: 1, name: null, online: 'yes', blocked: false, crossings: 0, last_crossing_ts: null }] }],
    ['doors not an array', { ...(goodServer.doors as object), doors: null }],
    ['unknown type', { type: 'nope', ts: NOW }],
  ];
  it.each(bad)('rejects %s', (_n, msg) => {
    expect(parseServerMessage(msg).ok).toBe(false);
  });
});

describe('server invariants (the contract text, checked separately from parsing)', () => {
  it('flags an absent person with a position', () => {
    const p = { ...(goodServer.person as object), present: false } as ServerMessage;
    expect(serverInvariantViolations(p).length).toBeGreaterThan(0);
  });
  it('flags vitals with a reading while not occupied', () => {
    const v = { ...(goodServer.vitals as object), occupancy: 'vacant' } as ServerMessage;
    expect(serverInvariantViolations(v).length).toBeGreaterThan(0);
  });
  it('flags a present person without a predicted path, and an absent one with a heading', () => {
    expect(serverInvariantViolations({ ...(goodServer.person as object), predicted_path: null } as ServerMessage).length).toBeGreaterThan(0);
    expect(serverInvariantViolations({ ...(goodServer.person as object), present: false, x_mm: null, y_mm: null, bearing_deg: null, distance_mm: null, speed_mms: null, still_s: null, zone: null, predicted_path: null, heading_deg: 10 } as ServerMessage).length).toBeGreaterThan(0);
  });
  it('fall only at emergency, possible_fall only at warning (also in history), location null when normal', () => {
    const alert = goodServer.alert as object;
    const mk = (over: object) => ({ ...alert, ...over }) as ServerMessage;
    expect(parseServerMessage(mk({ level: 'emergency', reason: 'fall', escalates_at_ts: null })).ok).toBe(true);
    expect(parseServerMessage(mk({ level: 'warning', reason: 'possible_fall', escalates_at_ts: null })).ok).toBe(true);
    expect(serverInvariantViolations(mk({ level: 'emergency', reason: 'fall', escalates_at_ts: null }))).toEqual([]);
    expect(serverInvariantViolations(mk({ level: 'warning', reason: 'possible_fall', escalates_at_ts: null }))).toEqual([]);
    expect(serverInvariantViolations(mk({ level: 'warning', reason: 'fall' })).length).toBeGreaterThan(0);
    expect(serverInvariantViolations(mk({ level: 'emergency', reason: 'possible_fall', escalates_at_ts: null })).length).toBeGreaterThan(0);
    const bad = [{ ts: NOW, level: 'warning', reason: 'fall', message: 'x' }];
    expect(serverInvariantViolations(mk({ history: bad })).length).toBeGreaterThan(0);
    const bad2 = [{ ts: NOW, level: 'emergency', reason: 'possible_fall', message: 'x' }];
    expect(serverInvariantViolations(mk({ history: bad2 })).length).toBeGreaterThan(0);
    // location is null when normal, any value otherwise is allowed to be null (a sensor alert has no place)
    expect(serverInvariantViolations(mk({ level: 'normal', reason: null, since_ts: null, escalates_at_ts: null, location: [1, 2] })).length).toBeGreaterThan(0);
    expect(serverInvariantViolations(mk({ location: null }))).toEqual([]);
  });
  it('flags a non-normal alert without a reason, and a normal one with a reason', () => {
    expect(serverInvariantViolations({ ...(goodServer.alert as object), reason: null } as ServerMessage).length).toBeGreaterThan(0);
    expect(
      serverInvariantViolations({ ...(goodServer.alert as object), level: 'normal', since_ts: null, escalates_at_ts: null, location: null } as ServerMessage).length,
    ).toBeGreaterThan(0);
  });
  it('flags an escalation time on an emergency, and history that is not newest first', () => {
    expect(serverInvariantViolations({ ...(goodServer.alert as object), level: 'emergency' } as ServerMessage).length).toBeGreaterThan(0);
    const h = [
      { ts: NOW - 5, level: 'warning', reason: 'still_too_long', message: 'a' },
      { ts: NOW, level: 'emergency', reason: 'still_too_long', message: 'b' },
    ];
    expect(serverInvariantViolations({ ...(goodServer.alert as object), history: h } as ServerMessage).length).toBeGreaterThan(0);
  });
  it('flags habits that guess while learning, or point at a place that does not exist', () => {
    expect(serverInvariantViolations({ ...(goodServer.habits as object), status: 'learning' } as ServerMessage).length).toBeGreaterThan(0);
    expect(
      serverInvariantViolations({ ...(goodServer.habits as object), likely_next: { place_id: 'nowhere', probability: 0.5 } } as ServerMessage).length,
    ).toBeGreaterThan(0);
    expect(serverInvariantViolations({ ...(goodServer.habits as object), likely_next: null } as ServerMessage)).toEqual([]);
  });
  it('doors: accepts an empty list; flags a duplicate id and an offline door that is blocked', () => {
    expect(serverInvariantViolations({ type: 'doors', ts: NOW, doors: [] })).toEqual([]);
    const d = (over: object) => ({ id: 1, name: null, online: true, blocked: false, crossings: 0, last_crossing_ts: null, ...over });
    expect(serverInvariantViolations({ type: 'doors', ts: NOW, doors: [d({}), d({})] } as ServerMessage).length).toBeGreaterThan(0);
    expect(serverInvariantViolations({ type: 'doors', ts: NOW, doors: [d({ online: false, blocked: true })] } as ServerMessage).length).toBeGreaterThan(0);
  });
  it('passes the valid examples', () => {
    for (const m of Object.values(goodServer)) expect(serverInvariantViolations(m as ServerMessage)).toEqual([]);
  });
});

describe('zone kinds', () => {
  it('accepts rest, exit and other; rejects anything else', () => {
    const room = (kind: string) => ({ type: 'room', ts: NOW, status: 'ready', outline: [], zones: [{ id: 'z', name: 'Z', kind, polygon: [[0, 0], [1, 0], [1, 1]] }] });
    for (const k of ['rest', 'exit', 'other']) expect(parseServerMessage(room(k)).ok).toBe(true);
    for (const k of ['bed', 'door', '']) expect(parseServerMessage(room(k)).ok).toBe(false);
  });
});

describe('parseClientMessage', () => {
  it('accepts relearn as a string, buffer, array buffer and object', () => {
    const json = JSON.stringify({ type: 'relearn' });
    const want = { ok: true, value: { type: 'relearn' } };
    expect(parseClientMessage(json)).toEqual(want);
    expect(parseClientMessage(Buffer.from(json))).toEqual(want);
    expect(parseClientMessage(new TextEncoder().encode(json).buffer)).toEqual(want);
    expect(parseClientMessage({ type: 'relearn' })).toEqual(want);
  });

  it('ignores extra keys', () => {
    expect(parseClientMessage('{"type":"relearn","ts":5,"who":"me"}')).toEqual({ ok: true, value: { type: 'relearn' } });
  });

  it('accepts set_still_alerts with paused true or false', () => {
    expect(parseClientMessage('{"type":"set_still_alerts","paused":true}')).toEqual({ ok: true, value: { type: 'set_still_alerts', paused: true } });
    expect(parseClientMessage({ type: 'set_still_alerts', paused: false })).toEqual({ ok: true, value: { type: 'set_still_alerts', paused: false } });
  });

  it.each([
    ['paused missing', '{"type":"set_still_alerts"}'],
    ['paused as a string', '{"type":"set_still_alerts","paused":"true"}'],
    ['paused null', '{"type":"set_still_alerts","paused":null}'],
  ])('rejects set_still_alerts with %s', (_n, raw) => {
    expect(parseClientMessage(raw).ok).toBe(false);
  });

  it.each([
    ['ack (removed: alerts are automatic)', '{"type":"ack"}'],
    ['unknown type', '{"type":"shutdown"}'],
    ['missing type', '{}'],
    ['type as a number', '{"type":1}'],
    ['not json', 'relearn'],
    ['array', '[{"type":"relearn"}]'],
    ['null', 'null'],
    ['empty', ''],
  ])('rejects %s without throwing', (_n, raw) => {
    expect(() => parseClientMessage(raw)).not.toThrow();
    expect(parseClientMessage(raw).ok).toBe(false);
  });

  it('rejects non-text, non-object input without throwing', () => {
    for (const raw of [undefined, null, 5, true, Symbol('x'), () => 1, [Buffer.from('{"type":"relearn"}')]]) {
      expect(() => parseClientMessage(raw)).not.toThrow();
      expect(parseClientMessage(raw).ok).toBe(false);
    }
  });
});
