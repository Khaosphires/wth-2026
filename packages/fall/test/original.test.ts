/**
 * The original's 48 checks (fall_test.cpp), one for one, same scenarios and expected results,
 * driven through the contract input (720-bin `scan` lines and `radar` lines) by test/sim.ts.
 * Each `it` name is the original check text word for word.
 */
import { describe, expect, it } from 'vitest';
import { YdlidarX3 } from '../src/x3-decoder.js';
import type { LidarScan } from '../src/plane-scene.js';
import { u32 } from '../src/time.js';
import { addPartition, addTorso, contractToSim, Harness, Noise, Room, x3Revolution } from './sim.js';

type Check = (ok: boolean, what: string) => void;

/** Runs a scenario now (it is synchronous and deterministic) and registers one test per check. */
function scenario(title: string, body: (check: Check) => void): void {
  const results: Array<[string, boolean]> = [];
  body((ok, what) => results.push([what, ok]));
  describe(title, () => {
    for (const [what, ok] of results) it(what, () => expect(ok).toBe(true));
  });
}

scenario('parser', (check) => {
  const lidar = new YdlidarX3();
  lidar.angleCorrection = false;
  const noise = new Noise(7);
  const room = new Room();
  // Garbage, a corrupted packet, then two clean revolutions.
  for (const b of [0x00, 0xaa, 0x12, 0x55, 0xff]) lidar.feed(b, 0);
  const rev = x3Revolution(room, noise, 0);
  const bad = [...rev];
  bad[30] = bad[30]! ^ 0x5a;
  for (const b of bad) lidar.feed(b, 1);
  for (let k = 0; k < 3; ++k) for (const b of rev) lidar.feed(b, 2 + k);
  check(lidar.rejected >= 1, 'parser rejects a packet with a bad checksum');
  check(lidar.scans >= 2, 'parser resynchronises and completes revolutions');
  const s: LidarScan = lidar.lastScan();
  const wall = s.rangeMm[0]! / 1000.0; // straight ahead hits the x = 2.5 m wall
  check(Math.abs(wall - 2.5) < 0.03, '0 degree range matches the wall');
  check(Math.abs(s.rangeMm[90]! / 1000.0 - 2.0) < 0.03, '90 degree range matches the side wall');
  check(Math.abs(YdlidarX3.correctionDegrees(155.3)) < 1e-4, 'angle correction is zero at the reference distance');
  // A stalled byte stream resets the partial packet.
  const stall = new YdlidarX3();
  stall.feed(0xaa, 0);
  stall.feed(0x55, 500);
  check(stall.rejected === 1, 'a gap inside a packet discards it');
});

scenario('sudden motion, torso stays up', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, 1.0, -0.5);
  h.run(standing, 2000);
  h.step(standing, 180); // sit down hard / stand up fast / wave arms
  h.run(standing, 6000);
  check(h.fall.state() === 'monitoring' && !h.fall.fallen() && !h.fall.suspected(h.now),
    'sudden motion while the torso stays at chest level is rejected');
  check(h.fall.rejections === 1, 'the rejected trigger is counted');
});

scenario('verified fall, helper, recovery', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, 1.0, -0.5);
  h.run(standing, 2000);
  check(h.fall.trackedTorsos() === 1, 'a standing person is tracked as one torso');
  h.step(standing, 220); // radar: sudden motion
  const empty = new Room(); // torso drops below the scan plane
  h.run(empty, 2000);
  check(h.fall.state() === 'confirming' && !h.fall.fallen(), 'a vanished torso is confirmed before alarming');
  h.run(empty, 5000);
  check(h.fall.fallen(), 'sudden motion plus a torso vanishing into open space and staying gone is a fall');
  h.lidarPowered = false;
  h.run(empty, 5000);
  check(h.fall.fallen(), 'losing the LiDAR does not cancel a confirmed fall');
  h.lidarPowered = true;
  h.run(empty, 1000);
  const helper = new Room(); addTorso(helper, 1.6, -0.9); // someone walks up to help ...
  for (let x = 2.2; x > 1.45; x -= 0.12) { const r = new Room(); addTorso(r, x, -0.9); h.step(r); }
  h.run(helper, 4000);
  check(h.fall.fallen(), 'a helper walking up beside the person does not clear the fall');
  const up = helper.clone(); addTorso(up, 1.0, -0.5); // ... and the person gets up at the spot
  h.run(up, 5000);
  check(h.fall.fallen(), 'kneeling up or pulling up briefly does not clear the fall');
  h.run(up, 5500);
  check(!h.fall.fallen(), 'the fall clears once the person has been back up for 10 s');
});

scenario('vanish before trigger', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, -1.0, 0.8);
  h.run(standing, 2000);
  const empty = new Room();
  h.run(empty, 700); // the torso leaves the plane first ...
  h.step(empty, 200); // ... then the radar sees the impact
  h.run(empty, 6500);
  check(h.fall.fallen(), "the torso may vanish just before the radar's sudden motion");
});

scenario('radar dropout trigger', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, -1.0, 0.8);
  h.run(standing, 2000);
  const empty = new Room();
  h.step(standing, 80); // moving just before ...
  h.step(empty, 0, 0); // one empty radar report is tracker flicker ...
  check(h.fall.triggers === 1, 'a single empty radar report is not a trigger');
  h.step(empty, 0, 0); h.step(empty, 0, 0); // ... three in a row is a dropout
  check(h.fall.triggers === 2, 'three empty radar reports right after motion are a dropout trigger');
  h.run(empty, 6000);
  check(h.fall.fallen(), 'a radar dropout trigger can also be verified as a fall');
});

scenario('bending down', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, 1.0, -0.5);
  h.run(standing, 2000);
  h.step(standing, 200);
  const empty = new Room();
  h.run(empty, 4500); // bends down slowly to pick something up ...
  check(h.fall.state() === 'confirming', 'bending down below the plane starts a confirmation');
  h.run(standing, 8000); // ... and takes a few seconds to stand again
  check(!h.fall.fallen() && h.fall.rejections === 1, 'bending down and coming back up is rejected');
});

scenario('partition', (check) => {
  const h = new Harness();
  const office = new Room(); addPartition(office, 1.2, 1.0, 0.0);
  h.run(office, 7000);
  let x = -1.5;
  for (let i = 0; i < 48; ++i) { // walks slowly (0.5 m/s) until hidden behind the partition
    const walking = office.clone(); addTorso(walking, x, 1.5); x += 0.07;
    h.step(walking, i === 44 ? 150 : 0);
  }
  h.run(office, 6000);
  check(!h.fall.fallen() && h.fall.state() === 'monitoring',
    'a slow walker passing behind a partition is never a confirmed fall');
  check(h.fall.reason(h.now) === 'hidden_vanish',
    'a torso lost beside something nearer, with sudden motion, asks for a check');
  h.run(office, 60000);
  check(!h.fall.suspected(h.now), 'that check expires after a minute');
});

scenario('trip while walking', (check) => {
  const h = new Harness();
  h.learn();
  let x = -1.6;
  for (let i = 0; i < 12; ++i) { // trips mid-stride at about 1.2 m/s in open floor
    const walking = new Room(); addTorso(walking, x, 1.1); x += 0.17;
    h.step(walking, i === 11 ? 260 : 0);
  }
  h.run(new Room(), 6000);
  check(h.fall.fallen(), 'a trip while walking at normal speed is detected');
});

scenario('LiDAR gone quiet', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, 1.0, -0.5);
  h.run(standing, 2000);
  h.lidarPowered = false;
  h.run(standing, 1500);
  h.step(standing, 200);
  check(!h.fall.fallen() && h.fall.suspected(h.now) && h.fall.reason(h.now) === 'radar_unverified',
    'with a working LiDAR gone quiet, sudden motion is only a suspicion');
  h.run(standing, 11000);
  check(!h.fall.suspected(h.now), 'an unverified suspicion expires');
  for (let k = 0; k < 25; ++k) { h.now = u32(h.now + 86400000); h.fall.tick(h.now); } // 25 days later
  check(!h.fall.suspected(h.now), 'an expired suspicion never comes back when the clock ages past 24.9 days');
});

scenario('no LiDAR attached', (check) => {
  const h = new Harness();
  h.lidarPowered = false; // node built with a LiDAR pin but nothing attached
  const room = new Room();
  for (let i = 0; i < 40; ++i) h.step(room, i % 5 === 0 ? 250 : 0, i % 7 === 0 ? 0 : 1);
  check(h.fall.triggers > 0 && !h.fall.suspected(h.now) && !h.fall.fallen(), 'a LiDAR that never sent a scan raises nothing');
});

scenario('LiDAR lost mid-confirmation', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, 1.0, -0.5);
  h.run(standing, 2000);
  h.step(standing, 220);
  const empty = new Room();
  h.run(empty, 1000);
  h.lidarPowered = false;
  h.run(empty, 8000);
  check(h.fall.state() === 'confirming' && h.fall.suspected(h.now),
    'a LiDAR lost mid-confirmation keeps the evidence as a suspicion');
  h.lidarPowered = true;
  h.run(empty, 1500);
  check(h.fall.fallen(), 'the fall is confirmed once the LiDAR returns and nobody got up');
});

scenario('scan stamped after tick', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, 1.0, -0.5);
  h.run(standing, 2000);
  h.step(standing, 220);
  h.run(new Room(), 1000);
  const scanAt = h.fall.plane().at;
  h.fall.tick(u32(scanAt - 1)); // firmware ticks with a time read before the last scan arrived
  check(h.fall.lidarFresh(u32(scanAt - 1)) && h.fall.state() === 'confirming',
    'a scan stamped a moment after the tick time is fresh, not stale');
});

scenario('forward stumble', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, 0.5, -0.8);
  h.run(standing, 2000);
  for (let i = 0; i < 6; ++i) { // stumbles about 0.5 m forward while going down
    const stumbling = new Room(); addTorso(stumbling, 0.5 + 0.08 * i, -0.8);
    h.step(stumbling, i === 4 ? 240 : 0);
  }
  h.run(new Room(), 6000);
  check(h.fall.fallen(), 'a forward stumble of about half a metre before the fall still counts');
});

scenario('two people', (check) => {
  const h = new Harness();
  h.learn();
  const two = new Room(); addTorso(two, 1.0, -0.5); addTorso(two, -1.2, 1.0);
  h.run(two, 2000);
  check(h.fall.trackedTorsos() === 2, 'two people are tracked separately');
  h.step(two, 250);
  const one = new Room(); addTorso(one, -1.2, 1.0); // only the first person falls
  h.run(one, 6000);
  check(h.fall.fallen() && Math.abs(h.fall.fallX() - 1.0) < 0.3, 'one of two people falling is detected at the right spot');
});

scenario('carer close by', (check) => {
  const h = new Harness();
  h.learn();
  const pair = new Room(); addTorso(pair, 1.0, -0.5); addTorso(pair, 1.0, 0.15); // carer standing 0.65 m away
  h.run(pair, 2000);
  h.step(pair, 250);
  const carer = new Room(); addTorso(carer, 1.0, 0.15);
  h.run(carer, 6000);
  check(h.fall.fallen(), 'someone already standing close by does not veto the fall');
});

scenario('second person leaving', (check) => {
  const h = new Harness();
  h.learn();
  const a = new Room(); addTorso(a, 1.0, -0.5); addTorso(a, -1.0, 0.4);
  h.run(a, 2000);
  const b = new Room(); addTorso(b, -1.0, 0.4);
  h.run(b, 300); // A goes down without much radar motion ...
  for (let i = 1; i <= 6; ++i) { // ... B hurries off (1.75 m/s) and leaves the plane ...
    const r = new Room(); addTorso(r, -1.0 - 0.25 * i, 0.4); h.step(r);
  }
  const none = new Room();
  h.step(none, 230); // ... and the radar sees motion
  h.run(none, 6000);
  check(h.fall.fallen() && Math.abs(h.fall.fallX() - 1.0) < 0.3,
    "a second person leaving does not overwrite the first person's evidence");
});

scenario('long still sit', (check) => {
  const h = new Harness();
  h.learn();
  const seated = new Room(); addTorso(seated, 1.0, -0.5);
  h.run(seated, 30 * 60 * 1000); // sits still for half an hour, radar senses them
  check(h.fall.trackedTorsos() === 1 && !h.fall.suspected(h.now) && !h.fall.fallen(),
    'a person sitting still for 30 minutes is never absorbed into the background');
  h.step(seated, 220);
  h.run(new Room(), 6000);
  check(h.fall.fallen(), 'a fall after a long still sit is still detected');
});

scenario('bag absorbed', (check) => {
  const h = new Harness();
  h.learn();
  h.presence = false;
  const bag = new Room(); addTorso(bag, -0.6, -1.3); // torso-sized bag left overnight, nobody sensed
  h.run(bag, 11 * 60 * 1000);
  check(h.fall.trackedTorsos() === 0, 'a torso-sized object is absorbed once the radar has sensed nobody for 10 minutes');
});

scenario('seam', (check) => {
  const h = new Harness();
  h.learn();
  const room = new Room(); addTorso(room, 1.2, 0.02); // a person standing across the 0 degree bearing
  h.run(room, 2000);
  check(h.fall.trackedTorsos() === 1 && h.fall.plane().torsoCount === 1, 'a torso across the 359-0 degree seam is one cluster');
});

scenario('went still', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, -1.0, 0.8);
  h.run(standing, 2000);
  const empty = new Room();
  h.step(empty, 0, 0); h.step(empty, 0, 0); h.step(empty, 0, 0); // sat or lay down quietly
  h.run(empty, 8000);
  check(h.fall.triggers === 0 && !h.fall.fallen(), 'a radar target lost because the person went still is not sudden motion');
});

scenario('rest zone', (check) => {
  const h = new Harness();
  h.learn();
  h.addZone('rest', -1.6, 0.3, -0.4, 1.4); // the bed
  const standing = new Room(); addTorso(standing, -1.0, 0.8);
  h.run(standing, 2000);
  h.step(standing, 90); // sits on the bed edge a little briskly ...
  const empty = new Room();
  h.run(empty, 10000); // ... and lies down below the plane
  check(!h.fall.fallen() && !h.fall.suspected(h.now), 'lying down on a bed (rest zone) is not a fall');
  const lv = h.monitor.status(h.now).last_vanish;
  const x = lv ? contractToSim(lv.location)[0] : NaN;
  check(lv !== null && Math.abs(x + 1.0) < 0.3, 'the vanish position is reported for zone setup');
  h.step(standing);
  const chair = new Room(); addTorso(chair, 1.0, -0.5);
  h.run(chair, 2000);
  h.step(chair, 90);
  h.run(empty, 10000);
  check(h.fall.fallen(), 'the same movement outside any zone is still a fall');
});

scenario('exit zone', (check) => {
  const h = new Harness();
  h.learn();
  h.addZone('exit', 1.8, -0.6, 2.5, 0.6); // the doorway
  let x = 0.2;
  for (let i = 0; i < 30; ++i) { // a care-home resident walks slowly (0.5 m/s) to the door
    const r = new Room(); addTorso(r, x, 0.0); x += 0.07; h.step(r, i === 29 ? 80 : 0);
  }
  h.run(new Room(), 10000);
  check(!h.fall.fallen() && !h.fall.suspected(h.now), 'walking out through a doorway (exit zone) is not a fall');
});

scenario('slow collapse', (check) => {
  const h = new Harness();
  h.learn();
  const standing = new Room(); addTorso(standing, -0.5, -1.2);
  h.run(standing, 2000);
  const empty = new Room();
  h.run(empty, 31000); // slow collapse: no sudden motion at all
  check(!h.fall.fallen() && h.fall.reason(h.now) === 'vanished_torso',
    'a torso gone into open space for 30 s with radar presence raises a suspicion');
  const left = new Harness();
  left.learn();
  left.presence = false;
  left.run(standing, 2000);
  left.run(empty, 31000);
  check(!left.fall.suspected(left.now), 'a vanished torso with no one sensed by the radar raises nothing');
});
