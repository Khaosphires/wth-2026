/**
 * The demo, start to finish, at the contract's rates (scans ~6/s, radar ~4/s):
 * a person walks into open space about 2 m from the device, drops to the floor with a sudden
 * movement, stays down, and gets up again. Then the same drop inside a `rest` zone and inside
 * an `exit` zone, which must raise nothing.
 */
import { describe, expect, it } from 'vitest';
import type { ContractZone } from '../src/types.js';
import { LiveSim } from './live-sim.js';
import { addTorso, Room, simToContract } from './sim.js';

const SPOT = [1.2, 1.4] as const; // sim frame, metres: about 1.85 m from the device

function walkInAndStand(sim: LiveSim): void {
  sim.learn();
  // Walks in from near the wall at 0.6 m/s towards the spot.
  for (let x = 2.1; x > SPOT[0]; x -= 0.1) {
    sim.room = new Room(); addTorso(sim.room, x, SPOT[1]);
    sim.radar = { occ: 'vacant', targets: 1, motion: 35 };
    sim.advance(167);
  }
  sim.room = new Room(); addTorso(sim.room, SPOT[0], SPOT[1]);
  sim.radar = { occ: 'vacant', targets: 1, motion: 0 };
  sim.advance(3000);
}

function drop(sim: LiveSim): void {
  sim.queueRadar({ occ: 'vacant', targets: 1, motion: 120 }); // the sudden movement
  sim.room = new Room(); // the torso goes below the LiDAR plane
  sim.radar = { occ: 'vacant', targets: 0, motion: 0 };
}

describe('demo: drop in open space, then stand up', () => {
  const sim = new LiveSim();
  walkInAndStand(sim);
  const before = sim.monitor.status(sim.now);
  drop(sim);
  sim.advance(3000);
  const checking = sim.monitor.status(sim.now);
  sim.advance(3500);
  const fallen = sim.monitor.status(sim.now);
  // Stands up at the same spot.
  sim.room = new Room(); addTorso(sim.room, SPOT[0], SPOT[1]);
  sim.radar = { occ: 'vacant', targets: 1, motion: 40 };
  sim.advance(5000);
  const kneeling = sim.monitor.status(sim.now);
  sim.radar = { occ: 'vacant', targets: 1, motion: 0 };
  sim.advance(6000);
  const cleared = sim.monitor.status(sim.now);

  it('tracks the person standing in the open, nothing raised', () => {
    expect(before.counters.tracked_torsos).toBe(1);
    expect(before.state).toBe('none');
    expect(before.health.lidar_fresh).toBe(true);
    expect(before.health.radar_senses_someone).toBe(true);
  });

  it('during the 6 s wait the state is still none, but the detector is confirming', () => {
    expect(checking.state).toBe('none');
    expect(checking.detector_state).toBe('confirming');
    // Two triggers, as in the original: the sudden-motion line itself, then the dropout rule
    // (motion >= 60 followed by three empty reports). The second arrives while confirming.
    expect(checking.counters.triggers).toBe(2);
  });

  it('6 s after the drop: fall, emergency, at the right place', () => {
    expect(fallen.state).toBe('fall');
    expect(fallen.level).toBe('emergency');
    expect(fallen.reason).toBe('fall');
    expect(fallen.detector_reason).toBe('verified');
    const want = simToContract(SPOT[0], SPOT[1]);
    expect(Math.hypot(fallen.location![0] - want[0], fallen.location![1] - want[1])).toBeLessThan(250);
    expect(fallen.since_ms).not.toBeNull();
    expect(fallen.transitions[0]!.text).toBe('fall state=fallen reason=verified');
  });

  it('the message asks to check, never states a fall, never mentions heart or breathing', () => {
    expect(fallen.message).toMatch(/^Check on them/);
    expect(fallen.message).toMatch(/may be on the floor/);
    expect(fallen.message).not.toMatch(/fall detected|has fallen|heart|breath/i);
  });

  it('up for 5 s is not enough to clear it', () => {
    expect(kneeling.state).toBe('fall');
  });

  it('up for more than 10 s clears it by itself', () => {
    expect(cleared.state).toBe('none');
    expect(cleared.level).toBe('normal');
    expect(cleared.counters.falls).toBe(1);
  });
});

function zoneAround(kind: 'rest' | 'exit'): ContractZone {
  const [cx, cy] = simToContract(SPOT[0], SPOT[1]);
  return {
    id: kind, name: kind === 'rest' ? 'Bed' : 'Door', kind,
    polygon: [[cx - 600, cy - 600], [cx + 600, cy - 600], [cx + 600, cy + 600], [cx - 600, cy + 600]],
  };
}

for (const kind of ['rest', 'exit'] as const) {
  describe(`demo: the same drop inside a ${kind} zone`, () => {
    const sim = new LiveSim();
    sim.monitor.setZones([zoneAround(kind)]);
    walkInAndStand(sim);
    drop(sim);
    sim.advance(10000);
    const st = sim.monitor.status(sim.now);
    sim.advance(25000); // and well past the 30 s slow-collapse window
    const later = sim.monitor.status(sim.now);

    it('raises nothing', () => {
      expect(st.counters.triggers).toBe(2); // sudden motion + dropout, both seen
      expect(st.state).toBe('none');
      expect(later.state).toBe('none');
      expect(st.last_vanish).not.toBeNull();
    });
  });
}
