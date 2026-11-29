// Hub door link (up to 8 door nodes) and the door/status JSON lines. Node frames are
// hand-built from firmware/shared/wth_door_protocol.h.
#include <stdlib.h>
#include <string.h>

#include "../../src/core/door_link.h"
#include "../../src/core/json_out.h"
#include "test_helpers.h"

using namespace hub;

namespace {

const uint8_t* mac(uint8_t last) {
  static uint8_t macs[16][6];
  uint8_t* m = macs[last & 15];
  const uint8_t base[6] = {0x02, 0xD0, 0x00, 0x00, 0x00, last};
  memcpy(m, base, 6);
  return m;
}

template <class T>
std::vector<uint8_t> bytes(const T& v) {
  const uint8_t* p = reinterpret_cast<const uint8_t*>(&v);
  return std::vector<uint8_t>(p, p + sizeof v);
}

std::vector<uint8_t> nodeReply(uint8_t flags, uint8_t id) {
  wd_discover_t d{};
  wd_header_init(&d.hdr, WD_MSG_DISCOVER_REPLY, 77);
  d.hdr.flags = flags;
  d.role = WD_ROLE_NODE;
  d.node_id = id;
  d.max_nodes = 1;
  return bytes(d);
}
std::vector<uint8_t> offer(uint8_t id) { return nodeReply(WD_FLAG_PROBE, id); }
std::vector<uint8_t> joined(uint8_t id) { return nodeReply(0, id); }

std::vector<uint8_t> status(uint8_t id, bool blocked, uint32_t crossings = 0) {
  wd_status_t s{};
  wd_header_init(&s.hdr, WD_MSG_STATUS, 78);
  s.node_id = id;
  s.blocked = blocked ? 1 : 0;
  s.boot_id = 0xB007;
  s.crossings = crossings;
  return bytes(s);
}

std::vector<uint8_t> crossing(uint8_t id, uint32_t bootId, uint32_t seq, uint32_t count) {
  wd_crossing_t c{};
  wd_header_init(&c.hdr, WD_MSG_CROSSING, 1000 + seq);
  c.node_id = id;
  c.boot_id = bootId;
  c.event_seq = seq;
  c.crossings = count;
  return bytes(c);
}

DoorRx rx(DoorLink& l, const uint8_t* src, bool unicast, const std::vector<uint8_t>& f, uint32_t now,
          DoorEvent* ev = nullptr, DoorOut* ack = nullptr) {
  return l.onFrame(src, unicast, f.data(), f.size(), now, ev, ack);
}

wd_discover_t disc(const DoorOut& f) {
  wd_discover_t d;
  memcpy(&d, f.data, sizeof d);
  return d;
}

// Collects the ASSIGN frames a tick produces, as (dest last byte, id).
std::vector<std::pair<uint8_t, uint8_t>> assigns(DoorLink& l, uint32_t now) {
  DoorOut out[DoorLink::kMaxOut];
  const size_t n = l.tick(now, out);
  std::vector<std::pair<uint8_t, uint8_t>> a;
  for (size_t i = 0; i < n; ++i) {
    const wd_discover_t d = disc(out[i]);
    if (d.hdr.flags == WD_FLAG_ASSIGN && !out[i].broadcast) a.push_back({out[i].dest[5], d.node_id});
  }
  return a;
}

constexpr uint32_t kOpen = DoorLink::kRebuildHoldMs;  // first time fresh nodes are answered

}  // namespace

TEST(door_hub_broadcasts_probe_and_heartbeat) {
  DoorLink l;
  l.begin(0);
  DoorOut out[DoorLink::kMaxOut];
  size_t n = l.tick(0, out);
  CHECK(n == 2);
  CHECK(out[0].broadcast && disc(out[0]).hdr.flags == WD_FLAG_PROBE && disc(out[0]).role == WD_ROLE_HUB);
  CHECK(out[1].broadcast && disc(out[1]).hdr.flags == 0 && disc(out[1]).node_id == 0);
  CHECK(wd_msg_validate(out[0].data, out[0].len) == WD_MSG_DISCOVER);
  CHECK(out[0].data[0] == WD_PROTO_MAGIC && out[0].data[0] != 0xA7);
  int probes = 0, plains = 0;
  for (uint32_t t = 10; t <= 10000; t += 10) {
    n = l.tick(t, out);
    for (size_t i = 0; i < n; ++i) (disc(out[i]).hdr.flags == WD_FLAG_PROBE ? probes : plains)++;
  }
  CHECK(probes == 20 && plains == 10);  // every 500 ms and every 1000 ms
}

TEST(door_hub_fresh_enrolment) {
  DoorLink l;
  l.begin(0);
  CHECK(rx(l, mac(1), false, offer(0), 100) == DoorRx::Control);
  CHECK(l.heldFresh == 1 && assigns(l, 100).empty());  // rebuild hold after hub start
  rx(l, mac(1), false, offer(0), kOpen);
  auto a = assigns(l, kOpen);
  CHECK(a.size() == 1 && a[0].first == 1 && a[0].second == 1);
  DoorInfo info[8];
  CHECK(l.list(kOpen, info) == 0);  // not paired until the node confirms
  CHECK(rx(l, mac(1), true, joined(1), kOpen + 20) == DoorRx::Control);
  CHECK(l.list(kOpen + 20, info) == 0);  // paired, but listed only after its first STATUS
  CHECK(assigns(l, kOpen + 600).empty());  // join finished: no more ASSIGN
  CHECK(rx(l, mac(1), true, status(1, true), kOpen + 1000) == DoorRx::Status);
  CHECK(l.list(kOpen + 1400, info) == 1 && info[0].hasBlocked && info[0].blocked && info[0].ageMs == 400);
}

TEST(door_hub_two_nodes_enrolling_together_get_different_ids) {
  DoorLink l;
  l.begin(0);
  rx(l, mac(1), false, offer(0), kOpen);
  rx(l, mac(2), false, offer(0), kOpen + 5);
  auto a = assigns(l, kOpen + 5);
  CHECK(a.size() == 2);
  if (a.size() == 2) CHECK(a[0].second != a[1].second && (a[0].second == 1 || a[0].second == 2) &&
                           (a[1].second == 1 || a[1].second == 2));
  rx(l, mac(2), true, joined(a[0].first == 2 ? a[0].second : a[1].second), kOpen + 30);
  rx(l, mac(1), true, joined(a[0].first == 1 ? a[0].second : a[1].second), kOpen + 31);
  rx(l, mac(1), true, status(a[0].first == 1 ? a[0].second : a[1].second, false), kOpen + 32);
  rx(l, mac(2), true, status(a[0].first == 2 ? a[0].second : a[1].second, false), kOpen + 33);
  DoorInfo info[8];
  CHECK(l.list(kOpen + 40, info) == 2 && info[0].id == 1 && info[1].id == 2);
  rx(l, mac(1), false, offer(0), kOpen + 50);  // offers again: same pending/assigned id, no new id
  rx(l, mac(3), false, offer(0), kOpen + 60);
  a = assigns(l, kOpen + 60);
  bool third = false;
  for (auto& x : a) third |= x.first == 3 && x.second == 3;
  CHECK(third);
}

TEST(door_hub_lost_assign_reply_retried_identically) {
  DoorLink l;
  l.begin(0);
  rx(l, mac(1), false, offer(0), kOpen);
  std::vector<std::vector<uint8_t>> frames;
  DoorOut out[DoorLink::kMaxOut];
  for (uint32_t t = kOpen; t <= kOpen + 2000; t += 50) {
    const size_t n = l.tick(t, out);
    for (size_t i = 0; i < n; ++i)
      if (disc(out[i]).hdr.flags == WD_FLAG_ASSIGN) frames.emplace_back(out[i].data, out[i].data + out[i].len);
  }
  CHECK(frames.size() == 5);
  bool identical = true;
  for (auto& f : frames) identical &= f == frames[0];
  CHECK(identical);
  // The reply was lost but the node is bound: its first STATUS completes the pairing.
  CHECK(rx(l, mac(1), true, status(1, false), kOpen + 2100) == DoorRx::Status);
  CHECK(assigns(l, kOpen + 2700).empty());
}

TEST(door_hub_join_timeout_frees_id_and_peer) {
  DoorLink l;
  l.begin(0);
  rx(l, mac(1), false, offer(0), kOpen);
  assigns(l, kOpen);
  assigns(l, kOpen + DoorLink::kJoinTimeoutMs);
  CHECK(l.joinTimeouts == 1);
  uint8_t released[6];
  CHECK(l.takeReleasedMac(released) && memcmp(released, mac(1), 6) == 0);
  CHECK(!l.takeReleasedMac(released));
  rx(l, mac(2), false, offer(0), kOpen + DoorLink::kJoinTimeoutMs + 1);
  auto a = assigns(l, kOpen + DoorLink::kJoinTimeoutMs + 1);
  CHECK(a.size() == 1 && a[0].second == 1);  // id 1 is free again
}

TEST(door_hub_reboot_rebuilds_table_from_bound_nodes) {
  DoorLink l;  // fresh hub state after a reboot, same MAC
  l.begin(0);
  CHECK(rx(l, mac(3), false, offer(3), 200) == DoorRx::Control);   // bound node answers a probe
  CHECK(rx(l, mac(1), true, status(1, false), 300) == DoorRx::Status);  // still paired: STATUS
  CHECK(rx(l, mac(2), true, joined(2), 400) == DoorRx::Control);   // answers the plain DISCOVER
  rx(l, mac(2), true, status(2, false), 450);
  rx(l, mac(3), true, status(3, false), 460);
  DoorInfo info[8];
  CHECK(l.list(500, info) == 3 && info[0].id == 1 && info[1].id == 2 && info[2].id == 3);
  CHECK(l.heldFresh == 0);
  rx(l, mac(9), false, offer(0), kOpen + 1);  // a fresh node after the hold gets the lowest free id
  auto a = assigns(l, kOpen + 1);
  CHECK(a.size() == 1 && a[0].second == 4);
}

TEST(door_hub_silent_node_keeps_its_id) {
  DoorLink l;
  l.begin(0);
  rx(l, mac(1), true, status(1, false), 100);
  rx(l, mac(2), true, status(2, false), 100);
  DoorInfo info[8];
  CHECK(l.list(40100, info) == 2 && info[0].ageMs == 40000);  // silent 40 s: still listed
  rx(l, mac(9), false, offer(0), 40100);
  auto a = assigns(l, 40100);
  CHECK(a.size() == 1 && a[0].second == 3);  // ids 1 and 2 are never reused automatically
  CHECK(rx(l, mac(1), true, status(1, true), 40200) == DoorRx::Status);
  CHECK(l.list(40200, info) == 2 && info[0].id == 1 && info[0].ageMs == 0 && info[0].blocked);
  // The same MAC, unbound with a BOOT hold, offers id 0 again: it gets its old id back.
  rx(l, mac(2), false, offer(0), 40300);
  bool sameId = false;
  for (auto& x : assigns(l, 40300)) sameId |= x.first == 2 && x.second == 2;
  CHECK(sameId);
}

TEST(door_hub_id_conflict_first_holder_keeps_id) {
  DoorLink l;
  l.begin(0);
  rx(l, mac(1), true, status(1, false), 100);
  CHECK(rx(l, mac(5), true, status(1, true), 200) == DoorRx::Ignored);
  CHECK(rx(l, mac(5), true, crossing(1, 9, 1, 1), 210) == DoorRx::Ignored);
  CHECK(l.idConflicts == 2);
  DoorInfo info[8];
  CHECK(l.list(300, info) == 1 && !info[0].blocked);
}

TEST(door_hub_bound_claim_beats_join_in_progress) {
  DoorLink l;
  l.begin(0);
  rx(l, mac(1), false, offer(0), kOpen);  // fresh node: join for id 1
  CHECK(assigns(l, kOpen).size() == 1);
  rx(l, mac(4), true, status(1, false), kOpen + 10);  // a node bound with id 1 reports in
  CHECK(assigns(l, kOpen + 600).empty());             // the join for id 1 is cancelled
  rx(l, mac(1), false, offer(0), kOpen + 700);
  auto a = assigns(l, kOpen + 700);
  CHECK(a.size() == 1 && a[0].first == 1 && a[0].second == 2);
}

TEST(door_hub_table_full) {
  DoorLink l;
  l.begin(0);
  for (uint8_t id = 1; id <= 8; ++id) rx(l, mac(id), true, status(id, false), 100);
  rx(l, mac(9), false, offer(0), kOpen);
  CHECK(assigns(l, kOpen).empty() && l.tableFull == 1);
  DoorInfo info[8];
  CHECK(l.list(kOpen, info) == 8);
}

TEST(door_hub_crossing_ack_and_dedup) {
  DoorLink l;
  l.begin(0);
  DoorEvent ev;
  DoorOut ack;
  CHECK(rx(l, mac(1), true, crossing(1, 0xAAAA, 1, 1), 100, &ev, &ack) == DoorRx::Crossing);
  CHECK(ev.door == 1 && ev.crossings == 1);
  wd_ack_t a;
  CHECK(ack.len == sizeof a && !ack.broadcast && memcmp(ack.dest, mac(1), 6) == 0);
  memcpy(&a, ack.data, sizeof a);
  CHECK(wd_msg_validate(ack.data, ack.len) == WD_MSG_ACK && a.boot_id == 0xAAAA && a.event_seq == 1 && a.node_id == 1);
  // The ACK was lost; the node retries the same event: ACK again, no new line.
  CHECK(rx(l, mac(1), true, crossing(1, 0xAAAA, 1, 1), 350, &ev, &ack) == DoorRx::Duplicate);
  CHECK(ack.len == sizeof(wd_ack_t));
  CHECK(rx(l, mac(1), true, crossing(1, 0xAAAA, 2, 2), 600, &ev, &ack) == DoorRx::Crossing && ev.crossings == 2);
  CHECK(rx(l, mac(1), true, crossing(1, 0xAAAA, 1, 1), 610, &ev, &ack) == DoorRx::Duplicate);  // stale
  // Node rebooted: new boot id, counting from 1 again, is new.
  CHECK(rx(l, mac(1), true, crossing(1, 0xBBBB, 1, 1), 900, &ev, &ack) == DoorRx::Crossing && ev.crossings == 1);
  CHECK(l.crossingsNew == 3 && l.crossingsDuplicate == 2);
  // A broadcast crossing proves nothing and gets no ACK.
  CHECK(rx(l, mac(1), false, crossing(1, 0xBBBB, 2, 2), 950, &ev, &ack) == DoorRx::Ignored && ack.len == 0);
}

TEST(door_hub_drops_bad_frames_and_radar_frames) {
  DoorLink l;
  l.begin(0);
  auto shortStatus = status(1, false);
  shortStatus.pop_back();
  CHECK(rx(l, mac(1), true, shortStatus, 10) == DoorRx::Dropped);
  auto longStatus = status(1, false);
  longStatus.push_back(0);
  CHECK(rx(l, mac(1), true, longStatus, 10) == DoorRx::Dropped);
  auto oldVersion = status(1, false);
  oldVersion[1] = WD_PROTO_VERSION + 1;
  CHECK(rx(l, mac(1), true, oldVersion, 10) == DoorRx::Dropped && l.versionMismatch == 1);
  auto wrongMagic = status(1, false);
  wrongMagic[0] = 0x00;
  CHECK(rx(l, mac(1), true, wrongMagic, 10) == DoorRx::Dropped);
  // A radar frame (magic 0xA7) of a size a door frame also has (16 bytes).
  std::vector<uint8_t> radarDiscoverReply = {0xA7, 4, 0x02, 0x02, 1, 0, 0, 0, 1, 1, 1, 0, 0, 12, 1, 0};
  CHECK(rx(l, mac(1), false, radarDiscoverReply, 10) == DoorRx::Dropped);
  CHECK(l.droppedInvalid == 4);
  DoorInfo info[8];
  CHECK(l.list(10, info) == 0);
}

TEST(json_door_line_and_status_doors) {
  char buf[kStatusLineMax];
  DoorEvent e;
  e.door = 1;
  e.crossings = 7;
  formatDoor(buf, sizeof buf, 12400, e);
  CHECK(strcmp(buf, "{\"t\":\"door\",\"ms\":12400,\"door\":1,\"crossings\":7}\n") == 0);
  if (const char* p = getenv("HUB_JSON_SAMPLES")) {
    if (FILE* f = fopen(p, "a")) { fputs(buf, f); fclose(f); }
  }
  DoorInfo doors[2];
  doors[0].id = 1;
  doors[0].ageMs = 420;
  doors[0].hasBlocked = true;
  doors[0].blocked = false;
  doors[1].id = 3;
  doors[1].ageMs = 5000;
  doors[1].hasBlocked = true;
  doors[1].blocked = true;
  HubStatus s;
  s.ms = 12000;
  s.lidar = true;
  s.lidarTenthsHz = 61;
  s.lidarBaud = 115200;
  s.radarPaired = true;
  s.hasRadarAge = true;
  s.radarAgeMs = 180;
  s.doors = doors;
  s.doorCount = 2;
  formatStatus(buf, sizeof buf, s);
  CHECK(strcmp(buf,
               "{\"t\":\"status\",\"ms\":12000,\"lidar\":true,\"lidar_hz\":6.1,\"lidar_baud\":115200,"
               "\"radar_paired\":true,\"radar_age_ms\":180,\"doors\":[{\"id\":1,\"age_ms\":420,\"blocked\":false},"
               "{\"id\":3,\"age_ms\":5000,\"blocked\":true}],\"fw\":\"0.2.1\"}\n") == 0);
  if (const char* p = getenv("HUB_JSON_SAMPLES")) {
    if (FILE* f = fopen(p, "a")) { fputs(buf, f); fclose(f); }
  }
  DoorInfo eight[8];
  for (uint8_t i = 0; i < 8; ++i) {
    eight[i].id = static_cast<uint8_t>(i + 1);
    eight[i].ageMs = 4294967295u;
    eight[i].hasBlocked = true;
    eight[i].blocked = false;
  }
  s.ms = 4294967295u;
  s.radarAgeMs = 4294967295u;
  s.doors = eight;
  s.doorCount = 8;
  const size_t n = formatStatus(buf, sizeof buf, s);
  CHECK(n > 0 && n < kStatusLineMax);  // worst case fits
  if (const char* p = getenv("HUB_JSON_SAMPLES")) {
    if (FILE* f = fopen(p, "a")) { fputs(buf, f); fclose(f); }
  }
  char small[kSmallLineMax];
  CHECK(formatStatus(small, sizeof small, s) == 0);  // too long for a small buffer: reported, not cut
}
