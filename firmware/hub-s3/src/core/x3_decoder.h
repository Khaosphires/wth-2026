// YDLIDAR X3 packet decoder. Pure C++ (no Arduino), so it builds and runs in host tests.
//
// Wire format (YDLidar-SDK-Communication-Protocol.md, all 16-bit fields little-endian):
//   PH  2 bytes  0x55AA  (AA 55 on the wire)
//   CT  1 byte   bit0 = first packet of a new revolution; scan Hz = (CT >> 1) / 10
//   LSN 1 byte   number of 2-byte samples that follow the 10-byte header
//   FSA 2 bytes  start angle = (FSA >> 1) / 64 degrees
//   LSA 2 bytes  end angle   = (LSA >> 1) / 64 degrees
//   CS  2 bytes  XOR of the 16-bit words PH, CT|LSN<<8, FSA, every sample, LSA
//   LSN samples  distance mm = sample / 4 (the X3 sends no intensity)
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace hub {

constexpr uint8_t kX3MaxSamples = 40;    // "up to 40 samples per packet"
constexpr size_t kX3HeaderBytes = 10;
constexpr size_t kX3MaxPacketBytes = kX3HeaderBytes + 2 * kX3MaxSamples;

struct X3Packet {
  uint8_t ct = 0;
  uint8_t lsn = 0;
  uint16_t fsa = 0;
  uint16_t lsa = 0;
  uint16_t samples[kX3MaxSamples] = {};

  bool startOfScan() const { return (ct & 0x01) != 0; }
  // Scan frequency the LiDAR reports in a start packet, in tenths of a hertz (0 = not reported).
  uint16_t scanTenthsHz() const { return static_cast<uint16_t>(ct >> 1); }
};

// XOR checksum over a complete raw packet (header + 2*lsn sample bytes), CS field excluded.
uint16_t x3Checksum(const uint8_t* packet, uint8_t lsn);

// Distance in whole millimetres, rounded to nearest (raw / 4).
inline uint16_t x3DistanceMm(uint16_t raw) { return static_cast<uint16_t>((static_cast<uint32_t>(raw) + 2u) / 4u); }

// atan(21.8 * (155.3 - d) / (155.3 * d)) in degrees, d in mm; 0 when d == 0.
double x3AngleCorrectionDeg(double distanceMm);

// Corrected angle of sample i in [0, 360). Interpolates FSA..LSA (adding 360 when LSA < FSA).
double x3SampleAngleDeg(const X3Packet& packet, uint8_t index);

// Byte-stream decoder. Usage: for each byte, push(b); then while (next(&p)) handle(p).
// Rejected candidates are shifted by one byte and re-scanned, so a false header inside
// garbage or a corrupted packet never hides a real packet that follows it.
class X3Decoder {
 public:
  void push(uint8_t byte);
  bool next(X3Packet* out);
  void reset();

  uint32_t goodPackets = 0;
  uint32_t badChecksum = 0;   // complete candidate packet whose CS did not match
  uint32_t badLength = 0;     // LSN of 0 or above kX3MaxSamples
  uint32_t skippedBytes = 0;  // bytes discarded while looking for AA 55

 private:
  void shift(size_t count);
  uint8_t buf_[kX3MaxPacketBytes] = {};
  size_t len_ = 0;
};

}  // namespace hub
