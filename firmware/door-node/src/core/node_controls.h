// Unbind controls for the door node. Pure C++ (host-tested).
//   HoldDetector  fires once when the button has been held for kHoldMs. It is armed only
//                 after the button has been seen released since boot, so the press that
//                 put the chip into its bootloader, or a button held at power-up, can never
//                 unbind. Short taps do nothing (there are no tap identities).
//   UnbindParser  accepts exactly "UNBIND <id>" (CR/LF/CRLF ends a line); an overlong line
//                 can never turn into a command.
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace door {

class HoldDetector {
 public:
  static constexpr uint32_t kHoldMs = 6000;

  // pressed: true while the button is down. Returns true once per completed 6 s hold.
  bool update(bool pressed, uint32_t nowMs) {
    if (!pressed) {
      armed_ = true;
      holding_ = false;
      return false;
    }
    if (!armed_) return false;
    if (!holding_) {
      holding_ = true;
      since_ = nowMs;
    }
    if (nowMs - since_ >= kHoldMs) {
      armed_ = false;  // must be released before another hold can fire
      holding_ = false;
      return true;
    }
    return false;
  }
  bool holding() const { return holding_; }

 private:
  bool armed_ = false;
  bool holding_ = false;
  uint32_t since_ = 0;
};

class UnbindParser {
 public:
  // Feed one received character. Returns true when a complete line equals "UNBIND <id>".
  bool feed(char c, uint8_t nodeId) {
    if (c == '\r' || c == '\n') {
      const bool match = !overflow_ && len_ > 0 && matches(nodeId);
      len_ = 0;
      overflow_ = false;
      return match;
    }
    if (len_ + 1 < sizeof buf_) buf_[len_++] = c;
    else overflow_ = true;
    return false;
  }

 private:
  bool matches(uint8_t nodeId) const {
    char want[16] = "UNBIND ";
    size_t n = 7;
    if (nodeId >= 10) want[n++] = static_cast<char>('0' + nodeId / 10);
    want[n++] = static_cast<char>('0' + nodeId % 10);
    return len_ == n && memcmp(buf_, want, n) == 0;
  }
  char buf_[24] = {};
  size_t len_ = 0;
  bool overflow_ = false;
};

}  // namespace door
