// Picks the X3's UART baud from evidence. Pure C++.
//
// The YDLidar SDK table and the LDS library say 115200; the EAI datasheet says 153600.
// Rule: listen at one baud for kWindowMs. Lock it as soon as kAcceptGood packets have
// passed header + length + checksum with at most one bad checksum per kGoodPerBad good
// ones. Otherwise move to the next baud and listen again. Once locked, kLostMs without a
// valid packet drops the lock and probing restarts at the same baud (it worked before).
#pragma once

#include <stdint.h>

namespace hub {

class BaudProbe {
 public:
  static constexpr uint32_t kBauds[] = {115200, 153600};
  static constexpr unsigned kBaudCount = 2;
  static constexpr uint32_t kWindowMs = 1500;
  static constexpr uint32_t kAcceptGood = 30;  // ~0.4 s of packets at ~80 packets/s
  static constexpr uint32_t kGoodPerBad = 10;
  static constexpr uint32_t kLostMs = 3000;

  void begin(uint32_t nowMs);
  void onGoodPacket(uint32_t nowMs);
  void onBadPacket();
  // Returns true when the caller must re-open the UART at baud() and reset its decoder.
  bool tick(uint32_t nowMs);

  uint32_t baud() const { return kBauds[index_]; }
  bool locked() const { return locked_; }
  uint32_t switches() const { return switches_; }

 private:
  void startWindow(uint32_t nowMs);
  unsigned index_ = 0;
  bool locked_ = false;
  uint32_t windowStart_ = 0;
  uint32_t good_ = 0;
  uint32_t bad_ = 0;
  uint32_t lastGood_ = 0;
  uint32_t switches_ = 0;
};

}  // namespace hub
