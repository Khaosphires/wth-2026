/**
 * Port of `FallDetector` from the original FallDetector.h. Radar +
 * chest-level LiDAR fall verification with injected time. Method names, member names and
 * the order of every rule follow the header so the two can be reviewed side by side.
 *
 * Original summary (header comment, abridged): a fall is reported when, together,
 *   1. the radar sees sudden motion (or its tracked target drops out), and
 *   2. within two seconds of that, a torso the LiDAR had been tracking disappears into
 *      open space: at its last bearing the LiDAR now sees past it, so it went down, not
 *      behind a partition, monitor or another person, and
 *   3. no new torso rises at that spot for kStayGoneMs.
 * "Torso gone" is negative evidence: treat a report as "check on this person".
 *
 * Additions that do not change behaviour (read-only accessors for the adapter):
 * `spot()`, `hidden()`, `suspectVanish()`, `unverifiedAt()`, `radarPresenceFresh()`,
 * `tracks()`, `clearZones()`. Everything else is the original logic.
 */
import { FallDetectorK as K, kLidarBins, kMaxTorsos, kMaxZones, PlaneSceneK } from './config.js';
import { emptySummary, PlaneScene, type Absorb, type LidarScan, type PlaneCluster, type PlaneSummary } from './plane-scene.js';
import { markAt, notAfter, sdiff, sub } from './time.js';
import { zoneContains, type Zone } from './zone.js';

export type FallState = 'monitoring' | 'confirming' | 'fallen';
export type FallReason =
  | 'none'
  /** radar sudden motion + torso vanished into open space and stayed gone */
  | 'verified'
  /** radar sudden motion while a previously working LiDAR is unavailable */
  | 'radar_unverified'
  /** torso vanished into open space without sudden motion, gone for a long time */
  | 'vanished_torso'
  /** radar sudden motion + a torso lost beside something nearer: cannot tell */
  | 'hidden_vanish';

interface Track {
  active: boolean;
  x: number;
  y: number;
  bornX: number;
  bornY: number;
  since: number;
  seenAt: number;
  // Positions sampled every 500 ms; hist[2] is about 1-1.5 s old.
  histX: [number, number, number];
  histY: [number, number, number];
  histT: [number, number, number];
  histAt: number;
  // Recent sightings with something nearer right beside the cluster's edge: the
  // torso is sliding behind an object or another person. (uint8 shift register)
  edgeOccluded: number;
}

function newTrack(): Track {
  return {
    active: false, x: 0, y: 0, bornX: 0, bornY: 0, since: 0, seenAt: 0,
    histX: [0, 0, 0], histY: [0, 0, 0], histT: [0, 0, 0], histAt: 0, edgeOccluded: 0,
  };
}

// A torso that left the plane. One per track slot, so a second person leaving can
// never overwrite the first person's evidence. Open: it went down in clear view.
// Hidden: lost beside something nearer, so it may have gone behind it or fallen there.
export interface Vanish {
  active: boolean;
  open: boolean;
  x: number;
  y: number;
  at: number;
}

function newVanish(): Vanish {
  return { active: false, open: true, x: 0, y: 0, at: 0 };
}

export class FallDetector {
  readonly scene = new PlaneScene();
  triggers = 0;
  rejections = 0;
  falls = 0;

  private state_: FallState = 'monitoring';
  private summary_: PlaneSummary = emptySummary();
  private readonly tracks_: Track[] = Array.from({ length: kMaxTorsos }, newTrack);
  private readonly vanishes_: Vanish[] = Array.from({ length: kMaxTorsos }, newVanish);
  /** the vanish being confirmed or latched */
  private spot_: Vanish = newVanish();
  /** a hidden vanish paired with a trigger: suspicion only */
  private hidden_: Vanish = newVanish();
  private presence_ = false;
  private suspectVanished_ = false;
  private lidarSeen_ = false;
  private pending_ = false;
  private zeroRun_ = 0;
  private zones_: Zone[] = [];
  private lastVanishX_ = 0;
  private lastVanishY_ = 0;
  private lastVanishAt_ = 0;
  private movingAt_ = 0;
  private presenceAt_ = 0;
  private absentSince_ = 0;
  private radarTrackedAt_ = 0;
  private zeroFrom_ = 0;
  private triggerAt_ = 0;
  private unverifiedAt_ = 0;
  private fallenAt_ = 0;

  addZone(zone: Zone): boolean {
    if (this.zones_.length >= kMaxZones) return false;
    this.zones_.push(zone);
    return true;
  }

  /** Addition: lets the adapter replace the zone list when the room's zones change. */
  clearZones(): void {
    this.zones_ = [];
  }

  // Where the last torso left the plane, whatever the outcome: for setting up zones.
  lastVanish(): { x: number; y: number; at: number } | null {
    if (!this.lastVanishAt_) return null;
    return { x: this.lastVanishX_, y: this.lastVanishY_, at: this.lastVanishAt_ };
  }

  // Called for each radar target report.
  onRadarTargets(count: number, motion: number, now: number): void {
    now >>>= 0;
    let trigger = Number.isFinite(motion) && motion >= K.kTriggerSpeed;
    if (count > 0 && Number.isFinite(motion) && motion >= K.kDropoutMotion) this.movingAt_ = markAt(now);
    if (count > 0) {
      this.radarTrackedAt_ = markAt(now);
      this.zeroRun_ = 0;
    } else if (count === 0 && this.radarTrackedAt_) {
      // A person who drops below the radar's beam disappears abruptly. One empty
      // report is ordinary tracker flicker; several in a row is a real loss.
      if (this.zeroRun_ === 0) this.zeroFrom_ = now;
      this.zeroRun_ = (this.zeroRun_ + 1) & 0xff;
      if (this.zeroRun_ >= K.kDropoutReports) {
        if (
          sub(this.zeroFrom_, this.radarTrackedAt_) <= K.kDropoutMs &&
          this.radarPresence(now) &&
          this.movingAt_ &&
          sub(this.zeroFrom_, this.movingAt_) <= K.kDropoutMs
        )
          trigger = true;
        this.radarTrackedAt_ = 0;
        this.zeroRun_ = 0;
      }
    }
    if (trigger) this.onTrigger(now);
  }

  // Global MR60BHA2 presence: includes a still, breathing person anywhere in range.
  onRadarPresence(detected: boolean, now: number): void {
    now >>>= 0;
    if (detected) this.absentSince_ = 0;
    else if (!this.absentSince_) this.absentSince_ = markAt(now);
    this.presence_ = detected;
    this.presenceAt_ = now;
  }

  onScan(scan: LidarScan): void {
    this.scene.setAbsorb(this.absorbMode(scan.at));
    this.summary_ = this.scene.update(scan);
    if (!this.summary_.valid) return;
    this.lidarSeen_ = true;
    this.updateTracks(scan, this.summary_);
    this.step(scan.at);
  }

  tick(now: number): void {
    this.step(now >>> 0);
  }

  lidarFresh(now: number): boolean {
    // Signed: a scan stamped a moment after `now` is fresh, not 49 days old.
    return this.scene.learned() && this.summary_.valid && sdiff(now >>> 0, this.summary_.at) <= K.kLidarStaleMs;
  }

  // True once the LiDAR has produced a usable scan. Before that, the feature is off.
  lidarSeen(): boolean {
    return this.lidarSeen_;
  }

  state(): FallState {
    return this.state_;
  }

  reason(now: number): FallReason {
    now >>>= 0;
    if (this.state_ === 'fallen') return 'verified';
    if (this.state_ === 'confirming' && !this.lidarFresh(now)) return 'radar_unverified';
    if (this.unverifiedAt_ && sub(now, this.unverifiedAt_) <= K.kUnverifiedHoldMs) return 'radar_unverified';
    if (this.suspectVanished_) return 'vanished_torso';
    if (this.hidden_.active) return 'hidden_vanish';
    return 'none';
  }

  fallen(): boolean {
    return this.state_ === 'fallen';
  }

  suspected(now: number): boolean {
    const r = this.reason(now);
    return r === 'radar_unverified' || r === 'vanished_torso' || r === 'hidden_vanish';
  }

  plane(): PlaneSummary {
    return this.summary_;
  }

  trackedTorsos(): number {
    let n = 0;
    for (const t of this.tracks_) n += t.active ? 1 : 0;
    return n;
  }

  fallenSince(): number {
    return this.fallenAt_;
  }

  fallX(): number {
    return this.spot_.x;
  }

  fallY(): number {
    return this.spot_.y;
  }

  // --- Read-only additions for the adapter (no behaviour change) -------------------------

  /** The vanish being confirmed or latched (valid while state is confirming or fallen). */
  spot(): Readonly<Vanish> {
    return { ...this.spot_ };
  }

  /** The hidden vanish behind a `hidden_vanish` suspicion. */
  hidden(): Readonly<Vanish> {
    return { ...this.hidden_ };
  }

  /** The first vanish meeting the `vanished_torso` condition evaluated by the last step. */
  suspectVanish(now: number): Readonly<Vanish> | null {
    now >>>= 0;
    if (!this.suspectVanished_) return null;
    const fresh = this.lidarFresh(now);
    for (const v of this.vanishes_)
      if (v.active && v.open && fresh && sub(now, v.at) >= K.kVanishedSuspectMs) return { ...v };
    return null;
  }

  /** When an unverified radar trigger was raised, or 0. */
  unverifiedAt(): number {
    return this.unverifiedAt_;
  }

  /** Same test the detector uses for "the radar still senses someone". */
  radarPresenceFresh(now: number): boolean {
    return this.radarPresence(now >>> 0);
  }

  /** Active torso tracks, detector frame (metres). */
  tracks(): Array<{ x: number; y: number; since: number }> {
    return this.tracks_.filter((t) => t.active).map((t) => ({ x: t.x, y: t.y, since: t.since }));
  }

  // --- Original private logic -------------------------------------------------------------

  private radarPresence(now: number): boolean {
    return this.presence_ && sub(now, this.presenceAt_) <= K.kPresenceFreshMs;
  }

  private static withinPair(a: number, b: number): boolean {
    const d = sdiff(a, b);
    return d <= K.kPairMs && d >= -K.kPairMs;
  }

  private absorbMode(now: number): Absorb {
    if (this.state_ !== 'monitoring') return 'none';
    for (const v of this.vanishes_) if (v.active && v.open) return 'none';
    // Torso-sized objects are absorbed only after the radar has sensed nobody for as
    // long as the absorption itself takes (for example overnight).
    if (this.absentSince_ && sub(now, this.absentSince_) >= PlaneSceneK.kAbsorbMs) return 'all';
    return 'objects';
  }

  private onTrigger(now: number): void {
    ++this.triggers;
    if (this.state_ !== 'monitoring') return;
    if (!this.lidarFresh(now)) {
      // A LiDAR that has never sent a scan is "not installed": stay silent so a node
      // without one behaves exactly as before. One that went quiet cannot verify,
      // so report a suspicion, never a fall.
      if (this.lidarSeen_) this.unverifiedAt_ = markAt(now);
      return;
    }
    this.triggerAt_ = markAt(now);
    this.pending_ = true;
    // The torso may already have vanished just before the radar saw the motion.
    let best: Vanish | null = null;
    for (const v of this.vanishes_)
      if (v.active && FallDetector.withinPair(now, v.at) && (!best || FallDetector.betterPair(v, best))) best = v;
    if (best) this.pair(best);
  }

  // Prefer clear-view evidence, then the most recent.
  private static betterPair(a: Vanish, b: Vanish): boolean {
    if (a.open !== b.open) return a.open;
    return sdiff(a.at, b.at) > 0;
  }

  private pair(v: Vanish): void {
    if (v.open) {
      this.startConfirming(v);
      return;
    }
    this.hidden_ = { ...v, at: markAt(v.at) }; // check on them, but never claim a fall
    this.pending_ = false;
  }

  private startConfirming(v: Vanish): void {
    this.state_ = 'confirming';
    this.spot_ = { ...v };
    this.pending_ = false;
  }

  private static bearingBin(x: number, y: number): number {
    let deg = Math.atan2(y, x) * 57.29578;
    if (deg < 0) deg += 360.0;
    return Math.trunc(deg) % kLidarBins;
  }

  // Is anything nearer than the torso just outside either edge of its cluster?
  private static edgeBlocked(scan: LidarScan, c: PlaneCluster): boolean {
    const bins = kLidarBins;
    const rangeMm = Math.hypot(c.cx, c.cy) * 1000.0;
    for (let k = 1; k <= 3; ++k) {
      const before = scan.rangeMm[(c.firstBin - k + bins) % bins]!;
      const after = scan.rangeMm[(c.lastBin + k) % bins]!;
      if ((before && before + K.kOccluderMm < rangeMm) || (after && after + K.kOccluderMm < rangeMm)) return true;
    }
    return false;
  }

  // At the torso's last bearing, does the LiDAR now see past where it stood?
  // If something is at or in front of that range instead, the torso went behind
  // an object or another person, or merged with something: it did not go down.
  private static seesPast(scan: LidarScan, x: number, y: number): boolean {
    const range = Math.hypot(x, y);
    if (!(range > 0) || range > K.kMaxRangeM) return false;
    const bins = kLidarBins;
    const centre = FallDetector.bearingBin(x, y);
    const rangeMm = range * 1000.0;
    for (let k = -2; k <= 2; ++k) {
      const r = scan.rangeMm[(centre + k + bins) % bins]!;
      if (r && r <= rangeMm + K.kSeePastMm) return false;
    }
    return true;
  }

  private risenNear(x: number, y: number, after: number, minAgeMs: number, now: number): boolean {
    for (const t of this.tracks_) {
      if (!t.active || !notAfter(after, t.since)) continue; // born after the vanish
      if (Math.hypot(t.bornX - x, t.bornY - y) > K.kReturnM) continue; // at the spot, not walked in
      if (sub(now, t.since) >= minAgeMs) return true;
    }
    return false;
  }

  private updateTracks(scan: LidarScan, s: PlaneSummary): void {
    const now = s.at;
    const used: boolean[] = new Array<boolean>(kMaxTorsos).fill(false);
    for (let slot = 0; slot < kMaxTorsos; ++slot) {
      const t = this.tracks_[slot]!;
      if (!t.active) continue;
      let best = -1;
      let bestD: number = K.kSameTorsoM;
      for (let i = 0; i < s.torsoCount; ++i) {
        if (used[i]) continue;
        const d = Math.hypot(s.torsos[i]!.cx - t.x, s.torsos[i]!.cy - t.y);
        if (d <= bestD) {
          bestD = d;
          best = i;
        }
      }
      if (best >= 0) {
        used[best] = true;
        const c = s.torsos[best]!;
        t.x = c.cx;
        t.y = c.cy;
        t.seenAt = now;
        t.edgeOccluded = ((t.edgeOccluded << 1) | (FallDetector.edgeBlocked(scan, c) ? 1 : 0)) & 0xff;
        if (sub(now, t.histAt) >= 500) {
          for (let k = 2; k > 0; --k) {
            t.histX[k] = t.histX[k - 1]!;
            t.histY[k] = t.histY[k - 1]!;
            t.histT[k] = t.histT[k - 1]!;
          }
          t.histX[0] = t.x;
          t.histY[0] = t.y;
          t.histT[0] = now;
          t.histAt = now;
        }
        continue;
      }
      if (sub(now, t.seenAt) < K.kTrackLostMs) continue;
      // The torso left the scan plane.
      t.active = false;
      if (sub(t.seenAt, t.since) < K.kTrackMinAgeMs) continue; // a blip, not a person
      // Faster than any walking trip just before loss: running past, or a tracking jump.
      const dt = sub(t.seenAt, t.histT[2]);
      const drifted = dt >= 300 && Math.hypot(t.x - t.histX[2], t.y - t.histY[2]) > K.kMaxSpeedMs * dt * 0.001;
      this.lastVanishX_ = t.x;
      this.lastVanishY_ = t.y;
      this.lastVanishAt_ = markAt(t.seenAt);
      if (drifted) continue; // moving faster than a person who trips: not a fall
      let zoned = false; // lay down, sat down low, or walked out
      for (const z of this.zones_) zoned = zoned || zoneContains(z, t.x, t.y);
      if (zoned) continue;
      // Open: the LiDAR now sees past the spot and nothing nearer was eating into the
      // cluster's edge in its last sightings. Otherwise it may have gone behind something.
      const open = FallDetector.seesPast(scan, t.x, t.y) && (t.edgeOccluded & 0x7) === 0;
      this.vanishes_[slot] = { active: true, open, x: t.x, y: t.y, at: t.seenAt };
      // Last seen up to two seconds either side of the radar's sudden motion.
      if (this.state_ === 'monitoring' && this.pending_ && FallDetector.withinPair(t.seenAt, this.triggerAt_))
        this.pair(this.vanishes_[slot]!);
    }
    for (let i = 0; i < s.torsoCount; ++i) {
      if (used[i]) continue;
      for (let slot = 0; slot < kMaxTorsos; ++slot) {
        if (this.tracks_[slot]!.active) continue;
        const c = s.torsos[i]!;
        const t = newTrack();
        t.active = true;
        t.x = t.bornX = c.cx;
        t.y = t.bornY = c.cy;
        t.since = t.seenAt = t.histAt = now;
        for (let k = 0; k < 3; ++k) {
          t.histX[k] = t.x;
          t.histY[k] = t.y;
          t.histT[k] = now;
        }
        this.tracks_[slot] = t;
        break;
      }
    }
  }

  private step(now: number): void {
    // Expire markers explicitly: an unsigned age is only meaningful for 49 days.
    if (this.unverifiedAt_ && sub(now, this.unverifiedAt_) > K.kUnverifiedHoldMs) this.unverifiedAt_ = 0;
    if (
      this.hidden_.active &&
      (sub(now, this.hidden_.at) > K.kHiddenHoldMs ||
        (this.lidarFresh(now) && this.risenNear(this.hidden_.x, this.hidden_.y, this.hidden_.at, 0, now)))
    )
      this.hidden_.active = false;
    if (this.pending_ && sdiff(now, this.triggerAt_) > K.kPairMs + K.kTrackLostMs + 400) {
      this.pending_ = false;
      if (this.state_ === 'monitoring') ++this.rejections; // sudden motion, every torso still up
    }
    const fresh = this.lidarFresh(now);
    switch (this.state_) {
      case 'monitoring':
        break;
      case 'confirming':
        // A LiDAR that drops out mid-confirmation keeps the evidence and reports a
        // suspicion (see reason()) until it returns and can finish the check.
        if (!fresh) break;
        if (this.risenNear(this.spot_.x, this.spot_.y, this.spot_.at, 0, now)) {
          this.state_ = 'monitoring';
          ++this.rejections; // came back up: bent down, crouched briefly
          this.clearVanishNear(this.spot_.x, this.spot_.y);
          break;
        }
        if (sub(now, this.spot_.at) >= K.kStayGoneMs) {
          this.state_ = 'fallen';
          this.fallenAt_ = markAt(now);
          ++this.falls;
          this.unverifiedAt_ = 0;
        }
        break;
      case 'fallen':
        // Latched until a torso rises at that spot and stays up (the person got up).
        // Someone walking up to help does not clear it, and a stale LiDAR keeps it.
        if (fresh && this.risenNear(this.spot_.x, this.spot_.y, this.spot_.at, K.kRecoverMs, now)) {
          this.state_ = 'monitoring';
          this.clearVanishNear(this.spot_.x, this.spot_.y);
        }
        break;
    }
    this.suspectVanished_ = false;
    for (const v of this.vanishes_) {
      if (!v.active) continue;
      if (sub(now, v.at) > K.kVanishKeepMs || (fresh && this.risenNear(v.x, v.y, v.at, 0, now))) {
        v.active = false;
        continue;
      }
      // Gone into open space with no sudden motion seen, while the radar still
      // senses someone: possibly a slow collapse.
      if (
        v.open &&
        this.state_ === 'monitoring' &&
        fresh &&
        sub(now, v.at) >= K.kVanishedSuspectMs &&
        this.radarPresence(now)
      )
        this.suspectVanished_ = true;
    }
  }

  private clearVanishNear(x: number, y: number): void {
    for (const v of this.vanishes_) if (v.active && Math.hypot(v.x - x, v.y - y) <= K.kReturnM) v.active = false;
  }
}
