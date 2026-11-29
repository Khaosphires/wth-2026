#include "crossing_detector.h"

namespace door {

bool CrossingDetector::update(bool raw, uint32_t now) {
  if (!started_) {  // the first sample defines the starting level, with no edge
    started_ = true;
    candidate_ = raw;
    candidateSince_ = now;
    stable_ = raw;
    activeStart_ = now;
    stuck_ = raw;  // blocked at power-up: we never saw it start, so it is never counted
    return false;
  }
  if (raw != candidate_) {
    candidate_ = raw;
    candidateSince_ = now;
  }

  bool counted = false;
  if (candidate_ != stable_ && now - candidateSince_ >= kSettleMs) {
    stable_ = candidate_;
    const uint32_t edge = candidateSince_;  // when the level really changed
    if (stable_) {
      activeStart_ = edge;
      stuck_ = false;
    } else {
      const uint32_t duration = edge - activeStart_;
      if (stuck_) {
        ++stuckEpisodes;
        stuck_ = false;
        haveClear_ = true;
        lastClear_ = edge;
      } else if (duration < kMinActiveMs) {
        ++rejectedShort;
      } else if (haveClear_ && activeStart_ - lastClear_ < kMinGapMs) {
        ++mergedPulses;
        lastClear_ = edge;
      } else {
        ++crossings_;
        haveClear_ = true;
        lastClear_ = edge;
        counted = true;
      }
    }
  }
  if (stable_ && !stuck_ && now - activeStart_ >= kStuckMs) stuck_ = true;
  return counted;
}

}  // namespace door
