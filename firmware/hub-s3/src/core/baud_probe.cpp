#include "baud_probe.h"

namespace hub {

void BaudProbe::begin(uint32_t nowMs) {
  index_ = 0;
  locked_ = false;
  switches_ = 0;
  startWindow(nowMs);
}

void BaudProbe::startWindow(uint32_t nowMs) {
  windowStart_ = nowMs;
  good_ = 0;
  bad_ = 0;
}

void BaudProbe::onGoodPacket(uint32_t nowMs) {
  lastGood_ = nowMs;
  if (locked_) return;
  ++good_;
  if (good_ >= kAcceptGood && bad_ * kGoodPerBad <= good_) locked_ = true;
}

void BaudProbe::onBadPacket() {
  if (!locked_) ++bad_;
}

bool BaudProbe::tick(uint32_t nowMs) {
  if (locked_) {
    if (nowMs - lastGood_ <= kLostMs) return false;
    locked_ = false;  // retry the baud that worked, without switching
    startWindow(nowMs);
    return false;
  }
  if (nowMs - windowStart_ < kWindowMs) return false;
  index_ = (index_ + 1) % kBaudCount;
  ++switches_;
  startWindow(nowMs);
  return true;
}

}  // namespace hub
