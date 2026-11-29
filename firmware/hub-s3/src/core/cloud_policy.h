// Cloud upload decisions (HUB_CLOUD builds). Pure C++: no Arduino, no heap, host-tested.
//
// CloudReplyDrain: reading the reply body of one POST with a size cap and one overall deadline,
// so a reply without Content-Length, a large reply or a stalled one can never hold the upload task.
// CloudHealth: which "# cloud:" line (at most one) each batch result should print.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace hub {

constexpr int kCloudHttpAccepted = 202;
constexpr int kCloudHttpRefused = 401;
constexpr size_t kCloudReplyMaxBytes = 256;     // contract: the 202 body is at most 256 bytes
constexpr uint32_t kCloudReplyDeadlineMs = 1500;  // whole body read, from the end of the headers

class CloudReplyDrain {
 public:
  enum class Step : uint8_t { More, Done, Abort };

  // declared = HTTPClient::getSize(): the Content-Length, or negative when the reply has none.
  void begin(int declared, uint32_t nowMs);
  // False when the body must not be read at all (unknown length, or over kCloudReplyMaxBytes):
  // the caller drops the connection instead.
  bool readable() const { return readable_; }
  // Bytes to read now, given what the socket has: never more than are still owed.
  size_t want(size_t available) const { return available < left_ ? available : left_; }
  void consumed(size_t n) { left_ = n < left_ ? left_ - n : 0; }
  // Done: the whole declared body was read (the connection can be reused). Abort: the deadline
  // passed or the connection closed with bytes still owed (the caller drops the connection).
  Step check(uint32_t nowMs, bool connected) const;
  size_t left() const { return left_; }

 private:
  bool readable_ = false;
  size_t left_ = 0;
  uint32_t startMs_ = 0;
};

enum class CloudEvent : uint8_t { None, FirstAccepted, Failing, Recovered, Refused };

// One result per POST: an HTTP status, or a negative transport error code.
//   202  first ever -> FirstAccepted; after a failure or refusal streak -> Recovered; else None.
//   401  -> Refused once per streak (only a 202 ends the streak).
//   else -> Failing once, until a 202.
class CloudHealth {
 public:
  CloudEvent onResult(int code);
  bool refused() const { return refused_; }

 private:
  bool everAccepted_ = false;
  bool failing_ = false;
  bool refused_ = false;
};

}  // namespace hub
