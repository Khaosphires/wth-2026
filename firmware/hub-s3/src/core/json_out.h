// Contract section A lines (docs/contract.md), built into caller-owned fixed buffers.
// No heap, no printf. Missing values are written as null, never 0.
// Each function returns the line length including the trailing '\n', or 0 if it did not fit.
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "door_link.h"
#include "radar_link.h"
#include "scan_assembler.h"

namespace hub {

// Worst case scan line: 720 * "16384," + header ~ 4.4 kB.
constexpr size_t kScanLineMax = 4608;
constexpr size_t kSmallLineMax = 256;
// Worst case status line: ~190 chars + 8 doors * '{"id":8,"age_ms":4294967295,"blocked":false}' ~ 600.
constexpr size_t kStatusLineMax = 768;

struct HubStatus {
  uint32_t ms = 0;
  bool lidar = false;
  uint16_t lidarTenthsHz = 0;  // written only when lidar is true and this is non-zero
  uint32_t lidarBaud = 0;      // 0 = null (not locked)
  bool radarPaired = false;
  bool hasRadarAge = false;
  uint32_t radarAgeMs = 0;
  const DoorInfo* doors = nullptr;  // every door node paired with this hub, sorted by id
  size_t doorCount = 0;
  const char* fw = "0.2.1";
};

size_t formatScan(char* buf, size_t cap, uint32_t ms, const uint16_t* mm /* kScanBins */);
size_t formatRadar(char* buf, size_t cap, uint32_t ms, const RadarReading& r);
size_t formatDoor(char* buf, size_t cap, uint32_t ms, const DoorEvent& e);
size_t formatStatus(char* buf, size_t cap, const HubStatus& s);

// Small append-only writer, exposed for tests.
class LineWriter {
 public:
  LineWriter(char* buf, size_t cap) : buf_(buf), cap_(cap) {}
  void raw(const char* s);
  void u32(uint32_t v);
  void i32(int32_t v);
  void tenths(uint32_t v);  // 61 -> "6.1"
  void centi(uint32_t v);   // 7140 -> "71.4", 7100 -> "71.0", 7145 -> "71.45"
  void boolean(bool v) { raw(v ? "true" : "false"); }
  void null() { raw("null"); }
  size_t finish();          // appends '\n'; returns length or 0 on overflow
 private:
  void put(char c);
  char* buf_;
  size_t cap_;
  size_t len_ = 0;
  bool overflow_ = false;
};

}  // namespace hub
