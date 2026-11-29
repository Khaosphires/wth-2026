// Doorway crossing detection from a digital IR obstacle sensor. Pure C++ (host-tested).
//
// Input: the raw sensor level, polarity already applied (true = something in front),
// sampled about every millisecond. Output: one crossing each time the sensor is blocked
// for a plausible "person walking past" time and then clears. It never says in or out.
//
// Rules and why (person walking 0.5-1.8 m/s; a short-range reflective sensor on the door
// frame sees the body only while its 0.2-0.35 m depth passes; all numbers are estimates,
// to be checked on the hardware):
//   kSettleMs    15 ms  a level counts only after it has held this long. Comparator
//                       modules chatter for a few ms near their threshold; 15 ms is far
//                       below the shortest real block (~140 ms).
//   kMinActiveMs 120 ms a block shorter than this is not a person. Fast walk 0.25 m at
//                       1.8 m/s = ~140 ms (counted); a hand waved past (~0.1 m at
//                       1.5-2 m/s) = ~50-70 ms (rejected).
//   kMinGapMs    400 ms a new block that starts less than this after the previous block
//                       cleared is the same person (swinging arm, bag, trailing leg) and is
//                       merged. Two people 1 s apart at normal speed (~250 ms block each)
//                       leave a ~750 ms gap and count as two. Trade-off: two SLOW walkers
//                       (~700 ms blocks) only 1 s apart leave ~300 ms and count as one.
//   kStuckMs     5000 ms walking past takes well under 1 s. Blocked longer than this =
//                       someone standing in the doorway or something parked in front: it
//                       reports blocked and that whole episode counts as NO crossing,
//                       because we cannot tell whether they went through or stepped back.
#pragma once

#include <stdint.h>

namespace door {

class CrossingDetector {
 public:
  static constexpr uint32_t kSettleMs = 15;
  static constexpr uint32_t kMinActiveMs = 120;
  static constexpr uint32_t kMinGapMs = 400;
  static constexpr uint32_t kStuckMs = 5000;

  // Returns true when this sample completes a NEW crossing (crossings() already counts it).
  bool update(bool rawActive, uint32_t nowMs);

  bool blocked() const { return stable_; }   // debounced: something in front now
  bool stuck() const { return stuck_; }      // blocked for longer than kStuckMs
  uint32_t crossings() const { return crossings_; }

  uint32_t rejectedShort = 0;  // blocks shorter than kMinActiveMs
  uint32_t mergedPulses = 0;   // blocks merged into the previous crossing (gap rule)
  uint32_t stuckEpisodes = 0;  // blocks longer than kStuckMs (not counted)

 private:
  bool started_ = false;
  bool candidate_ = false;
  uint32_t candidateSince_ = 0;
  bool stable_ = false;
  uint32_t activeStart_ = 0;
  bool stuck_ = false;
  bool haveClear_ = false;
  uint32_t lastClear_ = 0;
  uint32_t crossings_ = 0;
};

}  // namespace door
