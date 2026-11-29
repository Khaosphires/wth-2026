#include "json_out.h"

namespace hub {

void LineWriter::put(char c) {
  if (len_ + 1 >= cap_) {  // keep room for the terminating NUL
    overflow_ = true;
    return;
  }
  buf_[len_++] = c;
}

void LineWriter::raw(const char* s) {
  while (*s) put(*s++);
}

void LineWriter::u32(uint32_t v) {
  char tmp[10];
  int n = 0;
  do {
    tmp[n++] = static_cast<char>('0' + v % 10);
    v /= 10;
  } while (v);
  while (n) put(tmp[--n]);
}

void LineWriter::i32(int32_t v) {
  if (v < 0) {
    put('-');
    u32(static_cast<uint32_t>(-(static_cast<int64_t>(v))));
  } else {
    u32(static_cast<uint32_t>(v));
  }
}

void LineWriter::tenths(uint32_t v) {
  u32(v / 10);
  put('.');
  put(static_cast<char>('0' + v % 10));
}

void LineWriter::centi(uint32_t v) {
  u32(v / 100);
  put('.');
  const uint32_t frac = v % 100;
  put(static_cast<char>('0' + frac / 10));
  if (frac % 10) put(static_cast<char>('0' + frac % 10));
}

size_t LineWriter::finish() {
  put('\n');
  if (overflow_ || cap_ == 0) return 0;
  buf_[len_] = '\0';
  return len_;
}

size_t formatScan(char* buf, size_t cap, uint32_t ms, const uint16_t* mm) {
  LineWriter w(buf, cap);
  w.raw("{\"t\":\"scan\",\"ms\":");
  w.u32(ms);
  w.raw(",\"mm\":[");
  for (int i = 0; i < kScanBins; ++i) {
    if (i) w.raw(",");
    w.u32(mm[i]);
  }
  w.raw("]}");
  return w.finish();
}

size_t formatRadar(char* buf, size_t cap, uint32_t ms, const RadarReading& r) {
  LineWriter w(buf, cap);
  w.raw("{\"t\":\"radar\",\"ms\":");
  w.u32(ms);
  w.raw(",\"node\":");
  w.u32(r.node);
  w.raw(",\"occ\":");
  w.raw(r.occ == Occupancy::Occupied ? "\"occupied\"" : r.occ == Occupancy::Vacant ? "\"vacant\"" : "\"unknown\"");
  // Reason code 0..3, always a number. A node that does not set state bits 6-7 reads as 0.
  w.raw(",\"why\":");
  w.u32(r.why & 0x3);
  w.raw(",\"heart\":");
  if (r.hasHeart) w.centi(r.heartCenti); else w.null();
  w.raw(",\"breath\":");
  if (r.hasBreath) w.centi(r.breathCenti); else w.null();
  w.raw(",\"dist_mm\":");
  if (r.hasDistance) w.u32(r.distanceMm); else w.null();
  w.raw(",\"tx_mm\":");
  if (r.hasTarget) w.i32(r.txMm); else w.null();
  w.raw(",\"ty_mm\":");
  if (r.hasTarget) w.i32(r.tyMm); else w.null();
  w.raw(",\"targets\":");
  w.u32(r.targets);
  w.raw(",\"motion\":");
  if (r.hasMotion) w.u32(r.motion); else w.null();
  w.raw(",\"frames\":");
  w.u32(r.frames);
  w.raw("}");
  return w.finish();
}

size_t formatDoor(char* buf, size_t cap, uint32_t ms, const DoorEvent& e) {
  LineWriter w(buf, cap);
  w.raw("{\"t\":\"door\",\"ms\":");
  w.u32(ms);
  w.raw(",\"door\":");
  w.u32(e.door);
  w.raw(",\"crossings\":");
  w.u32(e.crossings);
  w.raw("}");
  return w.finish();
}

size_t formatStatus(char* buf, size_t cap, const HubStatus& s) {
  LineWriter w(buf, cap);
  w.raw("{\"t\":\"status\",\"ms\":");
  w.u32(s.ms);
  w.raw(",\"lidar\":");
  w.boolean(s.lidar);
  w.raw(",\"lidar_hz\":");
  if (s.lidar && s.lidarTenthsHz) w.tenths(s.lidarTenthsHz); else w.null();
  w.raw(",\"lidar_baud\":");
  if (s.lidarBaud) w.u32(s.lidarBaud); else w.null();
  w.raw(",\"radar_paired\":");
  w.boolean(s.radarPaired);
  w.raw(",\"radar_age_ms\":");
  if (s.hasRadarAge) w.u32(s.radarAgeMs); else w.null();
  w.raw(",\"doors\":[");
  for (size_t i = 0; i < s.doorCount && s.doors; ++i) {
    const DoorInfo& d = s.doors[i];
    if (i) w.raw(",");
    w.raw("{\"id\":");
    w.u32(d.id);
    w.raw(",\"age_ms\":");
    w.u32(d.ageMs);
    w.raw(",\"blocked\":");
    if (d.hasBlocked) w.boolean(d.blocked); else w.null();
    w.raw("}");
  }
  w.raw("]");
  w.raw(",\"fw\":\"");
  w.raw(s.fw);
  w.raw("\"}");
  return w.finish();
}

}  // namespace hub
