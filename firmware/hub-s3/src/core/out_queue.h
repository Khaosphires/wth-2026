// Byte ring for outgoing serial lines. Pure C++, single producer and consumer (loop()).
// push() is all-or-nothing, so a line that does not fit is dropped whole (and counted)
// instead of being cut; the serial writer drains it with non-blocking chunks.
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace hub {

template <size_t N>
class OutQueue {
 public:
  bool push(const char* data, size_t len) {
    if (len == 0) return true;
    if (len > N - used_) {
      ++droppedLines;
      return false;
    }
    const size_t first = len < N - tail_ ? len : N - tail_;
    memcpy(buf_ + tail_, data, first);
    memcpy(buf_, data + first, len - first);
    tail_ = (tail_ + len) % N;
    used_ += len;
    return true;
  }
  // Contiguous bytes ready at *out (may be fewer than size() when the data wraps).
  size_t peek(const uint8_t** out) const {
    *out = reinterpret_cast<const uint8_t*>(buf_ + head_);
    const size_t toEnd = N - head_;
    return used_ < toEnd ? used_ : toEnd;
  }
  void consume(size_t n) {
    if (n > used_) n = used_;
    head_ = (head_ + n) % N;
    used_ -= n;
  }
  size_t size() const { return used_; }
  size_t capacity() const { return N; }

  uint32_t droppedLines = 0;

 private:
  char buf_[N] = {};
  size_t head_ = 0;
  size_t tail_ = 0;
  size_t used_ = 0;
};

}  // namespace hub
