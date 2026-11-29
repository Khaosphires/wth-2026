#include "x3_decoder.h"

#include <math.h>
#include <string.h>

namespace hub {

namespace {
constexpr uint8_t kHeaderLow = 0xAA;   // PH 0x55AA, little-endian on the wire
constexpr uint8_t kHeaderHigh = 0x55;
constexpr double kPi = 3.14159265358979323846;

inline uint16_t le16(const uint8_t* p) { return static_cast<uint16_t>(p[0] | (p[1] << 8)); }
}  // namespace

uint16_t x3Checksum(const uint8_t* packet, uint8_t lsn) {
  uint16_t cs = le16(packet + 0);  // PH
  cs ^= le16(packet + 2);          // CT | LSN << 8
  cs ^= le16(packet + 4);          // FSA
  for (uint8_t i = 0; i < lsn; ++i) cs ^= le16(packet + kX3HeaderBytes + 2 * i);
  cs ^= le16(packet + 6);          // LSA
  return cs;
}

double x3AngleCorrectionDeg(double d) {
  if (d <= 0.0) return 0.0;
  return atan(21.8 * (155.3 - d) / (155.3 * d)) * 180.0 / kPi;
}

double x3SampleAngleDeg(const X3Packet& p, uint8_t index) {
  const double start = (p.fsa >> 1) / 64.0;
  const double end = (p.lsa >> 1) / 64.0;
  double step = 0.0;
  if (p.lsn > 1) {
    double span = end - start;
    if (span < 0.0) span += 360.0;
    step = span / (p.lsn - 1);
  }
  const double distance = p.samples[index] / 4.0;
  double angle = start + step * index + x3AngleCorrectionDeg(distance);
  angle = fmod(angle, 360.0);
  if (angle < 0.0) angle += 360.0;
  return angle;
}

void X3Decoder::push(uint8_t byte) {
  if (len_ == sizeof buf_) {  // only if the caller skipped next(); keep the newest bytes
    shift(1);
    ++skippedBytes;
  }
  buf_[len_++] = byte;
}

void X3Decoder::shift(size_t count) {
  if (count >= len_) {
    len_ = 0;
    return;
  }
  memmove(buf_, buf_ + count, len_ - count);
  len_ -= count;
}

bool X3Decoder::next(X3Packet* out) {
  while (len_ > 0) {
    if (buf_[0] != kHeaderLow) { shift(1); ++skippedBytes; continue; }
    if (len_ < 2) return false;
    if (buf_[1] != kHeaderHigh) { shift(1); ++skippedBytes; continue; }
    if (len_ < 4) return false;
    const uint8_t lsn = buf_[3];
    if (lsn == 0 || lsn > kX3MaxSamples) { shift(1); ++badLength; continue; }
    const size_t total = kX3HeaderBytes + 2u * lsn;
    if (len_ < total) return false;
    if (x3Checksum(buf_, lsn) != le16(buf_ + 8)) { shift(1); ++badChecksum; continue; }

    out->ct = buf_[2];
    out->lsn = lsn;
    out->fsa = le16(buf_ + 4);
    out->lsa = le16(buf_ + 6);
    for (uint8_t i = 0; i < lsn; ++i) out->samples[i] = le16(buf_ + kX3HeaderBytes + 2 * i);
    shift(total);
    ++goodPackets;
    return true;
  }
  return false;
}

void X3Decoder::reset() { len_ = 0; }

}  // namespace hub
