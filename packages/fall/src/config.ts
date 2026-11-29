/**
 * Every constant of the original C++ fall check, with its original name, value and comment.
 *
 * Source: the original `FallDetector.h` and `YdlidarX3.h`. Grouped by the C++ class that owns them so the port can be
 * read side by side with the header. Constants added by this port (the input adaptation
 * to docs/contract.md) are in `AdapterK` at the bottom and are marked as ours.
 */

// --- YdlidarX3.h ---------------------------------------------------------------------------

/** one-degree bins per revolution */
export const kLidarBins = 360;

export const YdlidarX3K = {
  /** X3 near blind zone */
  kMinRangeMm: 120,
  /** X3 rated range */
  kMaxRangeMm: 8000,
  kMinSamplesPerScan: 90,
  kMaxSamplesPerPacket: 80,
} as const;

// --- FallDetector.h: PlaneScene ------------------------------------------------------------

export const kMaxTorsos = 6;

export const PlaneSceneK = {
  /** initial background capture */
  kLearnMs: 6000,
  kForegroundMarginMm: 150,
  /** still objects become background */
  kAbsorbMs: 10 * 60 * 1000,
  /** farther returns replace background quickly */
  kRevealMs: 1500,
  kJoinGapM: 0.15,
  // A torso or waist seen from one side: its visible arc is roughly 0.15-0.65 m.
  kTorsoMinM: 0.15,
  kTorsoMaxM: 0.7,
  kMinClusterPoints: 3,
} as const;

// --- FallDetector.h: zones -----------------------------------------------------------------

export const kMaxZones = 8;

// --- FallDetector.h: FallDetector ----------------------------------------------------------

export const FallDetectorK = {
  // Radar triggers. motion is the decoder's max target speed (telemetry motion_cms).
  // Elderly falls are often sideways or slow relative to a level radar, so the speed
  // bar is modest; the LiDAR confirmation is what keeps false alarms down.
  kTriggerSpeed: 70.0,
  /** radar target tracked this recently ... */
  kDropoutMs: 1000,
  /** ... then this many empty reports in a row */
  kDropoutReports: 3,
  // ... and moving at least this fast just before. A person who sits, lies down or goes
  // still also loses their radar target; that alone is not sudden motion.
  kDropoutMotion: 60.0,
  /** trigger and vanish within this of each other */
  kPairMs: 2000,
  /** frail people stoop and rise slowly */
  kStayGoneMs: 6000,
  /** missing this long = vanished */
  kTrackLostMs: 400,
  /** ignore blips */
  kTrackMinAgeMs: 1000,
  /** association between scans */
  kSameTorsoM: 0.5,
  /** a new torso rising near the spot */
  kReturnM: 0.7,
  /** m/s before loss; walking trips still count */
  kMaxSpeedMs: 1.8,
  /** near the X3's 8 m limit, loss means nothing */
  kMaxRangeM: 7.0,
  /** must see this far past the torso */
  kSeePastMm: 150,
  // A torso back up this long ends a fall. Older fallers often kneel up or pull up on
  // furniture and slump again; a brief rise must not cancel the alarm.
  kRecoverMs: 10000,
  kLidarStaleMs: 1000,
  kUnverifiedHoldMs: 10000,
  kVanishedSuspectMs: 30000,
  kVanishKeepMs: 10 * 60 * 1000,
  kPresenceFreshMs: 3000,
  /** a "may have fallen out of view" check */
  kHiddenHoldMs: 60000,
  /** nearer than the torso by this much */
  kOccluderMm: 100,
} as const;

// --- Ours: adaptation to docs/contract.md --------------------------------------------------

export const AdapterK = {
  /** docs/contract.md section A: a `scan` line has 720 bins ... */
  kContractBins: 720,
  /** ... of 0.5 degree each; bin i is LiDAR angle i * 0.5 deg (the hub rounds to the nearest bin). */
  kContractBinDeg: 0.5,
  /**
   * The detector's one-degree bin j is made from contract bins 2j and 2j+1, which cover LiDAR
   * angles [j - 0.25, j + 0.75). The detector puts bin j at (j + 0.5) deg, so its internal
   * frame is turned by +0.25 deg from the LiDAR's. The frame conversion takes it back out.
   */
  kInternalRotationDeg: 0.25,
  /**
   * INFERENCE, not from the original: the contract `radar` line does not carry the MR60BHA2's
   * global presence flag the original used. A radar target seen this recently still counts as
   * "the radar senses someone". Equal to kPresenceFreshMs so the original's freshness rule is
   * unchanged in length.
   */
  kRadarTargetHoldMs: 3000,
  /** Transitions kept for the panel and the log. */
  kTransitionsKept: 20,
} as const;
