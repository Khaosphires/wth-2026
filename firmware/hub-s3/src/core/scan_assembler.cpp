#include "scan_assembler.h"

#include <math.h>
#include <string.h>

namespace hub {

bool ScanAssembler::add(const X3Packet& p, uint32_t nowMs) {
  bool finished = false;
  if (p.startOfScan()) {
    if (haveStart_) {
      memcpy(done_, current_, sizeof done_);
      completedAt_ = nowMs;
      uint16_t tenths = startCtTenths_ ? startCtTenths_ : p.scanTenthsHz();
      const uint32_t period = nowMs - startAt_;
      if (!tenths && period > 0) tenths = static_cast<uint16_t>((10000u + period / 2) / period);
      tenthsHz_ = tenths;
      ++revolutions_;
      finished = true;
    }
    memset(current_, 0, sizeof current_);
    haveStart_ = true;
    startAt_ = nowMs;
    startCtTenths_ = p.scanTenthsHz();
  }
  if (!haveStart_) return false;

  for (uint8_t i = 0; i < p.lsn; ++i) {
    const uint16_t mm = x3DistanceMm(p.samples[i]);
    if (mm == 0) continue;
    int bin = static_cast<int>(lround(x3SampleAngleDeg(p, i) * 2.0)) % kScanBins;
    if (bin < 0) bin += kScanBins;
    if (current_[bin] == 0 || mm < current_[bin]) current_[bin] = mm;
  }
  return finished;
}

void ScanAssembler::reset() {
  memset(current_, 0, sizeof current_);
  haveStart_ = false;
  startCtTenths_ = 0;
}

}  // namespace hub
