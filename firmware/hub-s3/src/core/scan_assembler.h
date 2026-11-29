// Turns validated X3 packets into one 720-bin scan per revolution. Pure C++.
//
// Rules (stated here because docs/contract.md section A depends on them):
// - Bin i holds LiDAR angle i * 0.5 deg; a sample goes to the NEAREST bin centre
//   (round(angle * 2) mod 720), so bin 0 covers [359.75, 0.25) deg.
// - Several samples in one bin: keep the NEAREST non-zero distance (smallest mm),
//   because a close obstacle or person matters more than what is behind it.
// - 0 = no return in that bin. Samples with distance 0 are never written.
// - A revolution ends when the next start-of-scan packet (CT bit0) arrives. That
//   start packet's own samples belong to the new revolution.
// - Packets seen before the first start packet are ignored, so the first (partial)
//   revolution after boot or after a reset is never emitted.
#pragma once

#include <stdint.h>

#include "x3_decoder.h"

namespace hub {

constexpr int kScanBins = 720;

class ScanAssembler {
 public:
  // Returns true when a revolution was completed by this packet; it is then in completed().
  bool add(const X3Packet& packet, uint32_t nowMs);
  void reset();

  const uint16_t* completed() const { return done_; }
  uint32_t completedAtMs() const { return completedAt_; }
  // Scan rate of the completed revolution in tenths of Hz: the LiDAR's own CT report
  // when it is non-zero, otherwise measured from the time between start packets.
  uint16_t completedTenthsHz() const { return tenthsHz_; }
  uint32_t revolutions() const { return revolutions_; }

 private:
  uint16_t current_[kScanBins] = {};
  uint16_t done_[kScanBins] = {};
  bool haveStart_ = false;
  uint32_t startAt_ = 0;
  uint16_t startCtTenths_ = 0;
  uint32_t completedAt_ = 0;
  uint16_t tenthsHz_ = 0;
  uint32_t revolutions_ = 0;
};

}  // namespace hub
