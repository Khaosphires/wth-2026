// Contract section A line formatting and the non-blocking output queue.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <string>

#include "../../src/core/json_out.h"
#include "../../src/core/out_queue.h"
#include "test_helpers.h"

using namespace hub;

namespace {
// Lines written here are re-checked by a real JSON parser in the Makefile (python3).
void emitForJsonCheck(const char* line) {
  const char* path = getenv("HUB_JSON_SAMPLES");
  if (!path) return;
  FILE* f = fopen(path, "a");
  if (!f) return;
  fputs(line, f);
  fclose(f);
}
}  // namespace

TEST(json_status_all_known) {
  char buf[kSmallLineMax];
  HubStatus s;
  s.ms = 12000;
  s.lidar = true;
  s.lidarTenthsHz = 61;
  s.lidarBaud = 115200;
  s.radarPaired = true;
  s.hasRadarAge = true;
  s.radarAgeMs = 180;
  const size_t n = formatStatus(buf, sizeof buf, s);
  const char* want =
      "{\"t\":\"status\",\"ms\":12000,\"lidar\":true,\"lidar_hz\":6.1,\"lidar_baud\":115200,"
      "\"radar_paired\":true,\"radar_age_ms\":180,\"doors\":[],\"fw\":\"0.2.1\"}\n";
  CHECK(n == strlen(want) && strcmp(buf, want) == 0);
  emitForJsonCheck(buf);
}

TEST(json_status_missing_values_are_null) {
  char buf[kSmallLineMax];
  HubStatus s;
  s.ms = 5;
  s.lidarTenthsHz = 61;  // lidar false: hz must still be null
  formatStatus(buf, sizeof buf, s);
  CHECK(strcmp(buf,
               "{\"t\":\"status\",\"ms\":5,\"lidar\":false,\"lidar_hz\":null,\"lidar_baud\":null,"
               "\"radar_paired\":false,\"radar_age_ms\":null,\"doors\":[],\"fw\":\"0.2.1\"}\n") == 0);
  emitForJsonCheck(buf);
}

TEST(json_radar_full_and_null) {
  char buf[kSmallLineMax];
  RadarReading r;
  r.node = 1;
  r.occ = Occupancy::Occupied;
  r.hasHeart = true;
  r.heartCenti = 7140;
  r.hasBreath = true;
  r.breathCenti = 1420;
  r.hasDistance = true;
  r.distanceMm = 820;
  r.hasTarget = true;
  r.txMm = -40;
  r.tyMm = 815;
  r.targets = 1;
  r.hasMotion = true;
  r.motion = 3;
  r.frames = 4410;
  formatRadar(buf, sizeof buf, 12010, r);
  CHECK(strcmp(buf,
               "{\"t\":\"radar\",\"ms\":12010,\"node\":1,\"occ\":\"occupied\",\"why\":0,\"heart\":71.4,\"breath\":14.2,"
               "\"dist_mm\":820,\"tx_mm\":-40,\"ty_mm\":815,\"targets\":1,\"motion\":3,\"frames\":4410}\n") == 0);
  emitForJsonCheck(buf);

  RadarReading empty;
  empty.node = 1;
  formatRadar(buf, sizeof buf, 7, empty);
  CHECK(strcmp(buf,
               "{\"t\":\"radar\",\"ms\":7,\"node\":1,\"occ\":\"unknown\",\"why\":0,\"heart\":null,\"breath\":null,"
               "\"dist_mm\":null,\"tx_mm\":null,\"ty_mm\":null,\"targets\":0,\"motion\":null,\"frames\":0}\n") == 0);
  emitForJsonCheck(buf);
  empty.occ = Occupancy::Vacant;
  formatRadar(buf, sizeof buf, 7, empty);
  CHECK(strstr(buf, "\"occ\":\"vacant\"") != nullptr);
}

TEST(json_radar_why_is_always_a_number_after_occ) {
  char buf[kSmallLineMax];
  RadarReading r;
  r.node = 1;
  r.occ = Occupancy::Vacant;
  for (uint8_t code = 0; code < 4; ++code) {
    r.why = code;
    formatRadar(buf, sizeof buf, 9, r);
    char want[32];
    snprintf(want, sizeof want, "\"occ\":\"vacant\",\"why\":%u,\"heart\":", static_cast<unsigned>(code));
    CHECK(strstr(buf, want) != nullptr);
    emitForJsonCheck(buf);
  }
}

TEST(json_number_formats) {
  char buf[64];
  LineWriter w(buf, sizeof buf);
  w.centi(7100);
  w.raw(" ");
  w.centi(7145);
  w.raw(" ");
  w.centi(5);
  w.raw(" ");
  w.tenths(0);
  w.raw(" ");
  w.i32(-32768);
  w.raw(" ");
  w.u32(4294967295u);
  w.finish();
  CHECK(strcmp(buf, "71.0 71.45 0.05 0.0 -32768 4294967295\n") == 0);
}

TEST(json_scan_line_shape_and_worst_case_size) {
  static char buf[kScanLineMax];
  uint16_t mm[kScanBins] = {};
  mm[2] = 1520;
  mm[3] = 1518;
  size_t n = formatScan(buf, sizeof buf, 12050, mm);
  CHECK(n > 0 && strncmp(buf, "{\"t\":\"scan\",\"ms\":12050,\"mm\":[0,0,1520,1518,0,", 44) == 0);
  CHECK(strcmp(buf + n - 5, ",0]}\n") == 0);
  int commas = 0;
  for (size_t i = 0; i < n; ++i) commas += buf[i] == ',';
  CHECK(commas == 2 + 719);  // "t","ms","mm" separators + 719 between 720 values
  emitForJsonCheck(buf);
  for (int i = 0; i < kScanBins; ++i) mm[i] = 16384;  // largest value raw/4 can give
  n = formatScan(buf, sizeof buf, 4294967295u, mm);
  CHECK(n > 0 && n < kScanLineMax);
  emitForJsonCheck(buf);
  char tiny[100];
  CHECK(formatScan(tiny, sizeof tiny, 1, mm) == 0);  // overflow reported, never truncated
}

TEST(out_queue_all_or_nothing_and_wrap) {
  OutQueue<16> q;
  CHECK(q.push("abcdefghij", 10));
  CHECK(!q.push("0123456789", 10) && q.droppedLines == 1 && q.size() == 10);
  const uint8_t* p = nullptr;
  size_t n = q.peek(&p);
  CHECK(n == 10 && memcmp(p, "abcdefghij", 10) == 0);
  q.consume(8);
  CHECK(q.push("0123456789", 10));  // wraps around the end of the ring
  std::string drained;
  while (q.size()) {
    n = q.peek(&p);
    drained.append(reinterpret_cast<const char*>(p), n);
    q.consume(n);
  }
  CHECK(drained == "ij0123456789");
  CHECK(q.push("", 0) && q.size() == 0);
}

TEST(out_queue_partial_writes) {
  OutQueue<8192> q;
  static char line[kScanLineMax];
  uint16_t mm[kScanBins] = {};
  const size_t len = formatScan(line, sizeof line, 1, mm);
  CHECK(q.push(line, len));
  std::string got;
  const uint8_t* p = nullptr;
  while (q.size()) {  // a writer that accepts at most 64 bytes per loop iteration
    size_t n = q.peek(&p);
    if (n > 64) n = 64;
    got.append(reinterpret_cast<const char*>(p), n);
    q.consume(n);
  }
  CHECK(got == std::string(line, len));
}
