// ESP-NOW pairing state machine and telemetry decoding. Node frames are hand-built from
// radar_protocol.h the way the radar node builds them.
#include <string.h>

#include "../../src/core/radar_link.h"
#include "test_helpers.h"
#include "wth_door_protocol.h"

using namespace hub;

namespace {

const uint8_t kNodeA[6] = {0x02, 0x00, 0x00, 0x00, 0x00, 0x0A};
const uint8_t kNodeB[6] = {0x02, 0x00, 0x00, 0x00, 0x00, 0x0B};

std::vector<uint8_t> nodeReply(uint8_t flags, uint8_t nodeId) {
  wp_discover_t m{};
  wp_header_init(&m.hdr, WP_MSG_DISCOVER_REPLY, 900);
  m.hdr.flags = flags;
  m.role = WP_ROLE_NODE;
  m.station_mode = WP_MODE_OFFICE;
  m.station_id = WP_STATION_OFFICE;
  m.node_id = nodeId;
  m.fw_major = 0;
  m.fw_minor = 12;
  m.max_nodes = 1;
  const uint8_t* p = reinterpret_cast<const uint8_t*>(&m);
  return std::vector<uint8_t>(p, p + sizeof m);
}
std::vector<uint8_t> probeReply(uint8_t nodeId) { return nodeReply(WP_FLAG_OFFICE_PROBE, nodeId); }
std::vector<uint8_t> joinReply(uint8_t nodeId) { return nodeReply(0, nodeId); }

wp_telemetry_t telemetryStruct(uint8_t nodeId) {
  wp_telemetry_t t{};
  wp_header_init(&t.hdr, WP_MSG_TELEMETRY, 1000);
  t.station_mode = WP_MODE_OFFICE;
  t.station_id = WP_STATION_OFFICE;
  t.node_id = nodeId;
  t.user_id = nodeId;
  t.state = WP_STATE_PRESENT | WP_STATE_OCCUPANCY_KNOWN | WP_STATE_SESSION | WP_STATE_VITALS_FRESH;
  t.heart_cbpm = 7140;
  t.breath_crpm = 1420;
  t.distance_mm = 820;
  t.target_x_mm = -40;
  t.target_y_mm = 815;
  t.target_count = 1;
  t.radar_frames = 4410;
  return t;
}
std::vector<uint8_t> bytesOf(const wp_telemetry_t& t) {
  const uint8_t* p = reinterpret_cast<const uint8_t*>(&t);
  return std::vector<uint8_t>(p, p + sizeof t);
}
std::vector<uint8_t> telemetry(uint8_t nodeId) { return bytesOf(telemetryStruct(nodeId)); }

RxResult rx(RadarLink& l, const uint8_t* mac, bool unicast, const std::vector<uint8_t>& f, uint32_t now,
            RadarReading* r = nullptr) {
  return l.onFrame(mac, unicast, f.data(), f.size(), now, r);
}

wp_discover_t asDiscover(const OutFrame& f) {
  wp_discover_t d;
  memcpy(&d, f.data, sizeof d);
  return d;
}

bool isBroadcastDiscover(const OutFrame& f, uint8_t flags) {
  const wp_discover_t d = asDiscover(f);
  return f.broadcast && f.len == sizeof(wp_discover_t) && d.hdr.flags == flags && d.node_id == 0;
}

bool isUnicastTo(const OutFrame& f, const uint8_t* mac, uint8_t flags, uint8_t nodeId) {
  const wp_discover_t d = asDiscover(f);
  return !f.broadcast && memcmp(f.dest, mac, 6) == 0 && d.hdr.flags == flags && d.node_id == nodeId;
}

// Fields every hub DISCOVER must carry for the node's stationMatches()/probe/assign checks.
bool hubFieldsOk(const OutFrame& f) {
  const wp_discover_t d = asDiscover(f);
  return wp_msg_validate(f.data, f.len) == WP_MSG_DISCOVER && d.role == WP_ROLE_DISPLAY &&
         d.station_mode == WP_MODE_OFFICE && d.station_id == WP_STATION_OFFICE;
}

void enrol(RadarLink& l, uint32_t& now) {
  OutFrame out[RadarLink::kMaxOut];
  l.tick(now, out);
  rx(l, kNodeA, false, probeReply(0), now += 20);
  l.tick(now, out);
  rx(l, kNodeA, true, joinReply(RadarLink::kAssignNodeId), now += 20);
}

}  // namespace

TEST(radar_searching_broadcasts_probe_and_plain_discover) {
  RadarLink l;
  OutFrame out[RadarLink::kMaxOut];
  size_t n = l.tick(0, out);
  CHECK(n == 2);
  CHECK(isBroadcastDiscover(out[0], WP_FLAG_OFFICE_PROBE) && hubFieldsOk(out[0]));
  CHECK(isBroadcastDiscover(out[1], 0) && hubFieldsOk(out[1]));
  CHECK(memcmp(out[0].dest, "\xFF\xFF\xFF\xFF\xFF\xFF", 6) == 0);
  CHECK(l.tick(RadarLink::kProbeEveryMs - 1, out) == 0);
  CHECK(l.tick(RadarLink::kProbeEveryMs, out) == 2);  // faster than the node's 1.5 s dwell
  CHECK(!l.paired());
}

TEST(radar_fresh_node_enrolment) {
  RadarLink l;
  OutFrame out[RadarLink::kMaxOut];
  l.tick(0, out);
  CHECK(rx(l, kNodeA, false, probeReply(0), 100) == RxResult::Control);  // broadcast offer
  CHECK(l.state() == RadarLink::State::Joining);
  size_t n = l.tick(100, out);
  bool sawAssign = false;
  for (size_t i = 0; i < n; ++i)
    sawAssign |= isUnicastTo(out[i], kNodeA, WP_FLAG_ASSIGN_DESK, RadarLink::kAssignNodeId) && hubFieldsOk(out[i]);
  CHECK(sawAssign);
  CHECK(rx(l, kNodeA, true, joinReply(RadarLink::kAssignNodeId), 130) == RxResult::Control);
  CHECK(l.paired() && l.nodeId() == RadarLink::kAssignNodeId && memcmp(l.nodeMac(), kNodeA, 6) == 0);
  n = l.tick(130, out);
  CHECK(n == 1 && isUnicastTo(out[0], kNodeA, 0, 0) && hubFieldsOk(out[0]));  // first heartbeat
  RadarReading r;
  CHECK(rx(l, kNodeA, true, telemetry(1), 380, &r) == RxResult::Telemetry);
  CHECK(r.node == 1 && r.occ == Occupancy::Occupied && r.heartCenti == 7140);
  CHECK(l.pairings == 1 && l.telemetryFrames == 1);
}

TEST(radar_lost_assign_reply_is_retried_identically) {
  RadarLink l;
  OutFrame out[RadarLink::kMaxOut];
  l.tick(0, out);
  rx(l, kNodeA, false, probeReply(0), 10);
  std::vector<std::vector<uint8_t>> assigns;
  for (uint32_t t = 10; t <= 2010; t += 50) {
    const size_t n = l.tick(t, out);
    for (size_t i = 0; i < n; ++i)
      if (isUnicastTo(out[i], kNodeA, WP_FLAG_ASSIGN_DESK, 1)) assigns.emplace_back(out[i].data, out[i].data + out[i].len);
  }
  CHECK(assigns.size() == 5);  // t = 10, 510, 1010, 1510, 2010
  bool identical = true;
  for (const auto& a : assigns) identical &= a == assigns[0];
  CHECK(identical);
  CHECK(l.state() == RadarLink::State::Joining);
  rx(l, kNodeA, true, joinReply(1), 2050);  // the node accepted the retry
  CHECK(l.paired());
}

TEST(radar_join_gives_up_after_timeout) {
  RadarLink l;
  OutFrame out[RadarLink::kMaxOut];
  l.tick(0, out);
  rx(l, kNodeA, false, probeReply(0), 0);
  l.tick(RadarLink::kJoinTimeoutMs - 1, out);
  CHECK(l.state() == RadarLink::State::Joining);
  const size_t n = l.tick(RadarLink::kJoinTimeoutMs, out);
  CHECK(l.state() == RadarLink::State::Searching && l.joinTimeouts == 1);
  for (size_t i = 0; i < n; ++i) CHECK(out[i].broadcast);
}

TEST(radar_hub_reboot_node_already_bound_answers_plain_discover) {
  RadarLink l;  // fresh hub state, same MAC as before the reboot
  OutFrame out[RadarLink::kMaxOut];
  l.tick(0, out);
  CHECK(rx(l, kNodeA, true, joinReply(3), 40) == RxResult::Control);  // unicast reply to broadcast plain
  CHECK(l.paired() && l.nodeId() == 3);
  const size_t n = l.tick(40, out);
  CHECK(n == 1 && isUnicastTo(out[0], kNodeA, 0, 0));
}

TEST(radar_hub_reboot_node_already_bound_answers_probe) {
  RadarLink l;
  OutFrame out[RadarLink::kMaxOut];
  l.tick(0, out);
  rx(l, kNodeA, false, probeReply(3), 40);  // bound node offers with its id
  CHECK(l.state() == RadarLink::State::Joining && l.nodeId() == 3);
  const size_t n = l.tick(40, out);
  bool plainUnicast = false, anyAssign = false;
  for (size_t i = 0; i < n; ++i) {
    plainUnicast |= isUnicastTo(out[i], kNodeA, 0, 0);
    anyAssign |= asDiscover(out[i]).hdr.flags == WP_FLAG_ASSIGN_DESK;
  }
  CHECK(plainUnicast && !anyAssign);  // never re-assign a bound node to another desk id
  rx(l, kNodeA, true, joinReply(3), 60);
  CHECK(l.paired() && l.nodeId() == 3);
}

TEST(radar_hub_reboot_node_still_streaming_telemetry) {
  RadarLink l;
  RadarReading r;
  CHECK(rx(l, kNodeA, true, telemetry(2), 5, &r) == RxResult::Telemetry);
  CHECK(l.paired() && l.nodeId() == 2 && r.node == 2);
  OutFrame out[RadarLink::kMaxOut];
  CHECK(l.tick(5, out) == 1 && isUnicastTo(out[0], kNodeA, 0, 0));  // refresh its timer now
}

TEST(radar_heartbeat_every_second_while_paired) {
  RadarLink l;
  uint32_t now = 0;
  enrol(l, now);
  OutFrame out[RadarLink::kMaxOut];
  int heartbeats = 0;
  const uint32_t from = now;
  for (uint32_t t = from; t <= from + 10000; t += 10) {
    if (t % 250 == 0) rx(l, kNodeA, true, telemetry(1), t);  // node publishes every 250 ms
    const size_t n = l.tick(t, out);
    for (size_t i = 0; i < n; ++i) {
      CHECK(isUnicastTo(out[i], kNodeA, 0, 0));
      ++heartbeats;
    }
  }
  CHECK(heartbeats >= 10 && heartbeats <= 12);
  CHECK(l.paired());
}

TEST(radar_node_silent_over_30s_returns_to_probing_and_can_come_back) {
  RadarLink l;
  uint32_t now = 0;
  enrol(l, now);
  OutFrame out[RadarLink::kMaxOut];
  const uint32_t last = now;
  for (uint32_t t = last; t <= last + RadarLink::kNodeSilentMs; t += 100) l.tick(t, out);
  CHECK(l.paired());  // exactly 30 s: still paired
  size_t n = l.tick(last + RadarLink::kNodeSilentMs + 1, out);
  CHECK(!l.paired() && l.state() == RadarLink::State::Searching && l.silentTimeouts == 1);
  CHECK(n == 2 && isBroadcastDiscover(out[0], WP_FLAG_OFFICE_PROBE) && isBroadcastDiscover(out[1], 0));
  // Keeps heartbeating (broadcast plain DISCOVER) so the bound node can return.
  n = l.tick(last + RadarLink::kNodeSilentMs + 1 + RadarLink::kProbeEveryMs, out);
  CHECK(n == 2 && isBroadcastDiscover(out[1], 0));
  rx(l, kNodeA, true, joinReply(1), last + 40000);
  CHECK(l.paired() && l.pairings == 2);
}

TEST(radar_wrong_size_or_version_dropped_and_counted) {
  RadarLink l;
  uint32_t now = 0;
  enrol(l, now);
  RadarReading r;
  auto shortFrame = telemetry(1);
  shortFrame.pop_back();  // 43 bytes
  CHECK(rx(l, kNodeA, true, shortFrame, now, &r) == RxResult::Dropped);
  auto longFrame = telemetry(1);
  longFrame.push_back(0);  // 45 bytes
  CHECK(rx(l, kNodeA, true, longFrame, now, &r) == RxResult::Dropped);
  CHECK(l.droppedInvalid == 2);
  wp_telemetry_t t = telemetryStruct(1);
  t.hdr.version = WP_PROTO_VERSION - 1;
  CHECK(rx(l, kNodeA, true, bytesOf(t), now, &r) == RxResult::Dropped);
  CHECK(l.versionMismatch == 1);
  t = telemetryStruct(1);
  t.hdr.magic = 0x00;
  CHECK(rx(l, kNodeA, true, bytesOf(t), now, &r) == RxResult::Dropped);
  CHECK(l.droppedInvalid == 3);
  const std::vector<uint8_t> tiny = {WP_PROTO_MAGIC, WP_PROTO_VERSION};
  CHECK(rx(l, kNodeA, true, tiny, now, &r) == RxResult::Dropped);
  CHECK(l.telemetryFrames == 0 && l.paired());
}

TEST(radar_second_unknown_node_is_ignored) {
  RadarLink l;
  OutFrame out[RadarLink::kMaxOut];
  l.tick(0, out);
  rx(l, kNodeA, false, probeReply(0), 10);  // first come
  CHECK(rx(l, kNodeB, false, probeReply(0), 11) == RxResult::Ignored);
  CHECK(memcmp(l.nodeMac(), kNodeA, 6) == 0 && l.ignoredOther == 1);
  const size_t n = l.tick(20, out);
  for (size_t i = 0; i < n; ++i) CHECK(out[i].broadcast || memcmp(out[i].dest, kNodeA, 6) == 0);
  rx(l, kNodeA, true, joinReply(1), 30);
  CHECK(l.paired());
  CHECK(rx(l, kNodeB, true, telemetry(2), 40) == RxResult::Ignored);
  CHECK(rx(l, kNodeB, true, joinReply(2), 41) == RxResult::Ignored);
  CHECK(memcmp(l.nodeMac(), kNodeA, 6) == 0 && l.ignoredOther == 3);
}

TEST(radar_telemetry_before_pairing_complete) {
  RadarLink l;
  OutFrame out[RadarLink::kMaxOut];
  l.tick(0, out);
  // Broadcast telemetry proves nothing (the node only unicasts telemetry to its master).
  CHECK(rx(l, kNodeA, false, telemetry(1), 5) == RxResult::Ignored);
  CHECK(!l.hasNode());
  rx(l, kNodeA, false, probeReply(0), 10);
  l.tick(10, out);  // ASSIGN_DESK sent; its unicast reply is lost
  RadarReading r;
  CHECK(rx(l, kNodeA, true, telemetry(1), 260, &r) == RxResult::Telemetry);
  CHECK(l.paired() && l.nodeId() == 1 && r.frames == 4410);
  // Telemetry from a different desk id on the same MAC after pairing is not ours.
  CHECK(rx(l, kNodeA, true, telemetry(5), 270, &r) == RxResult::Ignored);
}

TEST(radar_decode_telemetry_fields) {
  wp_telemetry_t t = telemetryStruct(1);
  RadarReading r = decodeTelemetry(t);
  CHECK(r.occ == Occupancy::Occupied);
  CHECK(r.hasHeart && r.heartCenti == 7140 && r.hasBreath && r.breathCenti == 1420);
  CHECK(r.hasDistance && r.distanceMm == 820);
  CHECK(r.hasTarget && r.txMm == -40 && r.tyMm == 815 && r.targets == 1 && r.frames == 4410);

  t.state = WP_STATE_OCCUPANCY_KNOWN;  // known, not present
  CHECK(decodeTelemetry(t).occ == Occupancy::Vacant);
  t.state = 0;
  CHECK(decodeTelemetry(t).occ == Occupancy::Unknown);
  t.state = WP_STATE_PRESENT;  // present without "known": the rule says unknown
  CHECK(decodeTelemetry(t).occ == Occupancy::Unknown);

  t.heart_cbpm = WP_INVALID_U16;
  t.breath_crpm = WP_INVALID_U16;
  t.distance_mm = WP_INVALID_U16;
  t.target_count = 0;
  t.target_x_mm = 0;
  t.target_y_mm = 0;
  r = decodeTelemetry(t);
  CHECK(!r.hasHeart && !r.hasBreath && !r.hasDistance && !r.hasTarget && r.targets == 0);
  t.heart_cbpm = 0;  // a real zero reading is still a reading
  CHECK(decodeTelemetry(t).hasHeart);
}

TEST(radar_decode_motion_passthrough) {
  wp_telemetry_t t = telemetryStruct(1);
  t.motion_cms = 37;  // passed through unchanged: no rescale (units not verified)
  RadarReading r = decodeTelemetry(t);
  CHECK(r.hasMotion && r.motion == 37);
  t.motion_cms = 0;
  CHECK(decodeTelemetry(t).hasMotion && decodeTelemetry(t).motion == 0);
  t.motion_cms = 65534;
  CHECK(decodeTelemetry(t).motion == 65534);
  t.motion_cms = WP_INVALID_U16;
  CHECK(!decodeTelemetry(t).hasMotion);
}

TEST(radar_decode_why_code_from_state_bits_6_and_7) {
  wp_telemetry_t t = telemetryStruct(1);
  // The code is (state >> 6) & 3, independent of the other state bits.
  const uint8_t others[] = {0, WP_STATE_PRESENT, WP_STATE_PRESENT | WP_STATE_OCCUPANCY_KNOWN,
                            WP_STATE_HOLDING | WP_STATE_VITALS_FRESH | WP_STATE_RANGE_OK};
  for (uint8_t base : others) {
    for (uint8_t code = 0; code < 4; ++code) {
      t.state = static_cast<uint8_t>(base | (code << 6));
      CHECK(decodeTelemetry(t).why == code);
    }
  }
  // A node that does not set the bits sends 0, which reads as code 0.
  t.state = WP_STATE_PRESENT | WP_STATE_OCCUPANCY_KNOWN;
  CHECK(decodeTelemetry(t).why == 0);
  // The code does not change the occupancy decision.
  t.state = static_cast<uint8_t>(WP_STATE_PRESENT | WP_STATE_OCCUPANCY_KNOWN | (3 << 6));
  CHECK(decodeTelemetry(t).occ == Occupancy::Occupied);
  t.state = static_cast<uint8_t>(WP_STATE_OCCUPANCY_KNOWN | (2 << 6));
  CHECK(decodeTelemetry(t).occ == Occupancy::Vacant);
}

TEST(radar_link_ignores_door_frames) {
  RadarLink l;
  uint32_t now = 0;
  enrol(l, now);
  const uint32_t invalidBefore = l.droppedInvalid;
  wd_status_t s{};
  wd_header_init(&s.hdr, WD_MSG_STATUS, 5);
  s.node_id = 1;
  const uint8_t* p = reinterpret_cast<const uint8_t*>(&s);
  RadarReading r;
  CHECK(l.onFrame(kNodeA, true, p, sizeof s, now, &r) == RxResult::Dropped);
  wd_discover_t d{};
  wd_header_init(&d.hdr, WD_MSG_DISCOVER_REPLY, 6);  // same size as a radar DISCOVER_REPLY
  d.role = WD_ROLE_NODE;
  p = reinterpret_cast<const uint8_t*>(&d);
  CHECK(l.onFrame(kNodeB, false, p, sizeof d, now, &r) == RxResult::Dropped);
  CHECK(l.droppedInvalid == invalidBefore + 2 && l.versionMismatch == 0);
  CHECK(l.paired() && memcmp(l.nodeMac(), kNodeA, 6) == 0 && l.telemetryFrames == 0);
}
