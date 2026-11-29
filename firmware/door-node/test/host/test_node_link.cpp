// Door node pairing state machine, against hand-built hub frames from wth_door_protocol.h.
#include <set>
#include <string.h>

#include "../../src/core/node_link.h"
#include "test_helpers.h"

using namespace door;

namespace {

const uint8_t kHub[6] = {0x7C, 0xDF, 0xA1, 0x00, 0x00, 0x01};
const uint8_t kOtherHub[6] = {0x7C, 0xDF, 0xA1, 0x00, 0x00, 0x02};

struct FakeStore : BindingStore {
  std::vector<DoorBinding> saves;
  int clears = 0;
  bool failSave = false;
  bool failClear = false;
  bool save(const DoorBinding& b) override {
    if (failSave) return false;
    saves.push_back(b);
    return true;
  }
  bool clear() override {
    if (failClear) return false;
    ++clears;
    return true;
  }
};

std::vector<uint8_t> hubDiscover(uint8_t flags, uint8_t id, uint32_t seq = 5) {
  wd_discover_t d{};
  wd_header_init(&d.hdr, WD_MSG_DISCOVER, seq);
  d.hdr.flags = flags;
  d.role = WD_ROLE_HUB;
  d.node_id = id;
  d.max_nodes = WD_MAX_NODE_ID;
  const uint8_t* p = reinterpret_cast<const uint8_t*>(&d);
  return std::vector<uint8_t>(p, p + sizeof d);
}
std::vector<uint8_t> probe() { return hubDiscover(WD_FLAG_PROBE, 0); }
std::vector<uint8_t> plain() { return hubDiscover(0, 0); }
std::vector<uint8_t> assign(uint8_t id) { return hubDiscover(WD_FLAG_ASSIGN, id, 9); }

std::vector<uint8_t> ack(uint8_t id, uint32_t bootId, uint32_t seq) {
  wd_ack_t a{};
  wd_header_init(&a.hdr, WD_MSG_ACK, 50);
  a.node_id = id;
  a.boot_id = bootId;
  a.event_seq = seq;
  const uint8_t* p = reinterpret_cast<const uint8_t*>(&a);
  return std::vector<uint8_t>(p, p + sizeof a);
}

size_t rx(NodeLink& l, const uint8_t* src, bool unicast, uint8_t ch, const std::vector<uint8_t>& f, uint32_t now,
          NodeOut* out) {
  return l.onFrame(src, unicast, ch, f.data(), f.size(), now, out);
}

wd_discover_t asReply(const NodeOut& o) {
  wd_discover_t d;
  memcpy(&d, o.data, sizeof d);
  return d;
}

DoorBinding boundTo(const uint8_t* hub, uint8_t ch, uint8_t id) {
  DoorBinding b;
  b.bound = true;
  memcpy(b.master, hub, 6);
  b.channel = ch;
  b.nodeId = id;
  return b;
}

constexpr uint32_t kBoot = 0x1234ABCD;

void enrol(NodeLink& l, FakeStore& s, uint32_t& now) {
  (void)s;
  NodeOut out;
  l.begin(DoorBinding{}, now);
  rx(l, kHub, false, 1, probe(), now += 10, &out);
  rx(l, kHub, true, 1, assign(1), now += 10, &out);
}

}  // namespace

TEST(node_fresh_enrolment) {
  FakeStore s;
  NodeLink l(s, kBoot);
  l.begin(DoorBinding{}, 0);
  NodeOut out;
  CHECK(rx(l, kHub, false, 6, probe(), 100, &out) == 1);  // heard on channel 6
  wd_discover_t r = asReply(out);
  CHECK(out.broadcast && r.hdr.type == WD_MSG_DISCOVER_REPLY && r.hdr.flags == WD_FLAG_PROBE && r.node_id == 0);
  CHECK(r.role == WD_ROLE_NODE && out.data[0] == WD_PROTO_MAGIC);
  CHECK(l.channel() == 6 && !l.bound() && !l.paired());
  CHECK(rx(l, kHub, true, 6, assign(2), 500, &out) == 1);
  r = asReply(out);
  CHECK(!out.broadcast && memcmp(out.dest, kHub, 6) == 0 && r.hdr.flags == 0 && r.node_id == 2);
  CHECK(l.bound() && l.paired() && l.nodeId() == 2);
  CHECK(s.saves.size() == 1 && s.saves[0].nodeId == 2 && s.saves[0].channel == 6 &&
        memcmp(s.saves[0].master, kHub, 6) == 0);
  NodeOut outs[NodeLink::kMaxOut];
  const size_t n = l.tick(500, false, 0, outs);
  CHECK(n == 1 && wd_msg_validate(outs[0].data, outs[0].len) == WD_MSG_STATUS && !outs[0].broadcast);
  wd_status_t st;
  memcpy(&st, outs[0].data, sizeof st);
  CHECK(st.node_id == 2 && st.boot_id == kBoot && st.blocked == 0);
}

TEST(node_assign_rules) {
  NodeOut out;
  {  // no probe heard first
    FakeStore s;
    NodeLink l(s, kBoot);
    l.begin(DoorBinding{}, 0);
    CHECK(rx(l, kHub, true, 1, assign(1), 10, &out) == 0 && !l.bound());
  }
  {  // window expired, broadcast assign, assign from another MAC, id out of range
    FakeStore s;
    NodeLink l(s, kBoot);
    l.begin(DoorBinding{}, 0);
    rx(l, kHub, false, 1, probe(), 10, &out);
    CHECK(rx(l, kHub, false, 1, assign(1), 20, &out) == 0);
    CHECK(rx(l, kOtherHub, true, 1, assign(1), 20, &out) == 0);
    CHECK(rx(l, kHub, true, 1, assign(9), 20, &out) == 0);
    CHECK(rx(l, kHub, true, 1, assign(0), 20, &out) == 0);
    CHECK(rx(l, kHub, true, 1, assign(1), 10 + WD_SURVEY_WINDOW_MS, &out) == 0);
    CHECK(!l.bound() && s.saves.empty());
    rx(l, kHub, false, 1, probe(), 20000, &out);  // a fresh probe reopens the window
    CHECK(rx(l, kHub, true, 1, assign(1), 20000 + WD_SURVEY_WINDOW_MS - 1, &out) == 1 && l.bound());
  }
}

TEST(node_retried_assign_and_other_id) {
  FakeStore s;
  NodeLink l(s, kBoot);
  uint32_t now = 0;
  enrol(l, s, now);
  NodeOut out;
  CHECK(rx(l, kHub, true, 1, assign(1), now + 300, &out) == 1 && asReply(out).node_id == 1);  // retry
  CHECK(s.saves.size() == 1);                                                                  // no rewrite
  CHECK(rx(l, kHub, true, 1, assign(4), now + 600, &out) == 0 && l.nodeId() == 1);             // other id
}

TEST(node_bound_ignores_every_other_hub) {
  FakeStore s;
  NodeLink l(s, kBoot);
  l.begin(boundTo(kHub, 1, 3), 0);
  NodeOut out;
  CHECK(rx(l, kOtherHub, false, 1, probe(), 10, &out) == 0);
  CHECK(rx(l, kOtherHub, false, 1, plain(), 20, &out) == 0);
  CHECK(rx(l, kOtherHub, true, 1, assign(3), 30, &out) == 0);
  CHECK(rx(l, kOtherHub, true, 1, ack(3, kBoot, 1), 40, &out) == 0);
  CHECK(l.ignoredOtherMaster == 4 && !l.paired() && l.nodeId() == 3 && s.saves.empty());
}

TEST(node_hub_reboot_repairs_on_plain_discover_and_keeps_id) {
  FakeStore s;
  NodeLink l(s, kBoot);
  l.begin(boundTo(kHub, 1, 3), 0);
  CHECK(l.channel() == 1 && !l.paired());
  NodeOut out;
  CHECK(rx(l, kHub, false, 1, plain(), 50, &out) == 1);  // the rebooted hub's broadcast heartbeat
  CHECK(l.paired() && l.nodeId() == 3 && !out.broadcast && asReply(out).node_id == 3 && asReply(out).hdr.flags == 0);
  CHECK(rx(l, kHub, false, 1, probe(), 60, &out) == 1 && out.broadcast && asReply(out).node_id == 3);
  CHECK(s.saves.empty());
}

TEST(node_master_timeout_sweep_and_return) {
  FakeStore s;
  NodeLink l(s, kBoot);
  l.begin(boundTo(kHub, 1, 3), 0);
  NodeOut out;
  NodeOut outs[NodeLink::kMaxOut];
  rx(l, kHub, false, 1, plain(), 0, &out);
  CHECK(l.paired());
  l.tick(WD_MASTER_TIMEOUT_MS - 1, false, 0, outs);
  CHECK(l.paired());
  CHECK(l.tick(WD_MASTER_TIMEOUT_MS, false, 0, outs) == 0 && !l.paired());
  std::set<unsigned> visited;
  int sinceSaved = 0, worstGap = 0;
  uint32_t t = WD_MASTER_TIMEOUT_MS;
  for (int hop = 0; hop < 40; ++hop) {
    t += WD_CHANNEL_DWELL_MS;
    CHECK(l.tick(t, false, 0, outs) == 0);  // no STATUS while unpaired
    visited.insert(l.channel());
    if (l.channel() == 1) sinceSaved = 0;
    else if (++sinceSaved > worstGap) worstGap = sinceSaved;
  }
  CHECK(visited.size() == 13);
  CHECK(worstGap <= 2);  // back on the saved channel every third hop
  // While unpaired a probe from its hub makes it linger.
  rx(l, kHub, false, 1, probe(), t + 1, &out);
  const uint8_t ch = l.channel();
  l.tick(t + 1 + WD_CHANNEL_DWELL_MS - 1, false, 0, outs);
  CHECK(l.channel() == ch && ch == 1);
  CHECK(rx(l, kHub, false, 1, plain(), t + 2000, &out) == 1 && l.paired() && l.nodeId() == 3);
}

TEST(node_fresh_sweeps_all_channels) {
  FakeStore s;
  NodeLink l(s, kBoot);
  l.begin(DoorBinding{}, 0);
  NodeOut outs[NodeLink::kMaxOut];
  std::set<unsigned> visited{l.channel()};
  for (int hop = 1; hop <= 13; ++hop) {
    l.tick(hop * WD_CHANNEL_DWELL_MS, false, 0, outs);
    visited.insert(l.channel());
  }
  CHECK(visited.size() == 13);
}

TEST(node_binding_write_failure_stays_fresh) {
  FakeStore s;
  s.failSave = true;
  NodeLink l(s, kBoot);
  l.begin(DoorBinding{}, 0);
  NodeOut out;
  rx(l, kHub, false, 1, probe(), 10, &out);
  CHECK(rx(l, kHub, true, 1, assign(1), 20, &out) == 0);
  CHECK(!l.bound() && !l.paired() && l.storeFailures == 1);
  s.failSave = false;
  CHECK(rx(l, kHub, true, 1, assign(1), 520, &out) == 1 && l.bound());  // the hub's retry succeeds
}

namespace {
// Crossing frames a tick produces.
std::vector<wd_crossing_t> crossingsSent(NodeLink& l, uint32_t now) {
  NodeOut outs[NodeLink::kMaxOut];
  const size_t n = l.tick(now, false, 0, outs);
  std::vector<wd_crossing_t> c;
  for (size_t i = 0; i < n; ++i) {
    if (wd_msg_validate(outs[i].data, outs[i].len) != WD_MSG_CROSSING) continue;
    wd_crossing_t x;
    memcpy(&x, outs[i].data, sizeof x);
    c.push_back(x);
  }
  return c;
}
}  // namespace

TEST(node_crossing_repeated_until_acked) {
  FakeStore s;
  NodeLink l(s, kBoot);
  uint32_t now = 0;
  enrol(l, s, now);
  l.onCrossing(1, now);
  auto c = crossingsSent(l, now);  // sent at once
  CHECK(c.size() == 1 && c[0].event_seq == 1 && c[0].crossings == 1 && c[0].boot_id == kBoot && c[0].node_id == 1);
  CHECK(crossingsSent(l, now + WD_EVENT_RETRY_MS - 1).empty());
  c = crossingsSent(l, now + WD_EVENT_RETRY_MS);  // retry, same event
  CHECK(c.size() == 1 && c[0].event_seq == 1);
  NodeOut out;
  rx(l, kHub, true, 1, ack(1, kBoot + 1, 1), now + 300, &out);  // wrong boot id
  rx(l, kHub, true, 1, ack(1, kBoot, 7), now + 300, &out);      // wrong seq
  rx(l, kHub, false, 1, ack(1, kBoot, 1), now + 300, &out);     // broadcast
  CHECK(l.eventPending());
  rx(l, kHub, true, 1, ack(1, kBoot, 1), now + 310, &out);
  CHECK(!l.eventPending() && l.acks == 1);
  CHECK(crossingsSent(l, now + 1000).empty());
}

TEST(node_newer_crossing_replaces_unacked_one) {
  FakeStore s;
  NodeLink l(s, kBoot);
  uint32_t now = 0;
  enrol(l, s, now);
  l.onCrossing(1, now);
  crossingsSent(l, now);
  l.onCrossing(2, now + 100);
  auto c = crossingsSent(l, now + 100);
  CHECK(c.size() == 1 && c[0].event_seq == 2 && c[0].crossings == 2);
  NodeOut out;
  rx(l, kHub, true, 1, ack(1, kBoot, 1), now + 120, &out);  // ACK for the replaced event
  CHECK(l.eventPending());
  rx(l, kHub, true, 1, ack(1, kBoot, 2), now + 130, &out);
  CHECK(!l.eventPending());
}

TEST(node_crossing_while_unpaired_is_held_then_sent) {
  FakeStore s;
  NodeLink l(s, kBoot);
  l.begin(boundTo(kHub, 1, 5), 0);
  l.onCrossing(1, 10);
  CHECK(crossingsSent(l, 10).empty() && l.eventPending());
  NodeOut out;
  rx(l, kHub, false, 1, plain(), 900, &out);
  auto c = crossingsSent(l, 900);
  CHECK(c.size() == 1 && c[0].node_id == 5 && c[0].event_seq == 1);
}

TEST(node_status_every_second) {
  FakeStore s;
  NodeLink l(s, kBoot);
  uint32_t now = 0;
  enrol(l, s, now);
  int statuses = 0;
  NodeOut out;
  NodeOut outs[NodeLink::kMaxOut];
  for (uint32_t t = now; t <= now + 10000; t += 10) {
    if (t % 1000 == 0) rx(l, kHub, false, 1, plain(), t, &out);  // hub heartbeat keeps it paired
    const size_t n = l.tick(t, true, 3, outs);
    for (size_t i = 0; i < n; ++i) {
      if (wd_msg_validate(outs[i].data, outs[i].len) != WD_MSG_STATUS) continue;
      wd_status_t st;
      memcpy(&st, outs[i].data, sizeof st);
      CHECK(st.blocked == 1 && st.crossings == 3);
      ++statuses;
    }
  }
  CHECK(statuses >= 10 && statuses <= 11);
}

TEST(node_unbind) {
  FakeStore s;
  NodeLink l(s, kBoot);
  uint32_t now = 0;
  enrol(l, s, now);
  s.failClear = true;
  CHECK(!l.unbind() && l.bound() && l.nodeId() == 1);  // flash erase failed: still bound
  s.failClear = false;
  CHECK(l.unbind() && !l.bound() && !l.paired() && l.nodeId() == 0 && s.clears == 1);
  NodeOut out;
  CHECK(rx(l, kHub, false, 1, plain(), now + 100, &out) == 0);  // fresh: plain DISCOVER ignored
  CHECK(rx(l, kOtherHub, false, 1, probe(), now + 200, &out) == 1 && asReply(out).node_id == 0);  // any hub may enrol it
}

TEST(node_drops_bad_and_radar_frames) {
  FakeStore s;
  NodeLink l(s, kBoot);
  l.begin(DoorBinding{}, 0);
  NodeOut out;
  auto shortProbe = probe();
  shortProbe.pop_back();
  CHECK(rx(l, kHub, false, 1, shortProbe, 1, &out) == 0);
  auto wrongVersion = probe();
  wrongVersion[1] = WD_PROTO_VERSION + 1;
  CHECK(rx(l, kHub, false, 1, wrongVersion, 1, &out) == 0);
  auto wrongMagic = probe();
  wrongMagic[0] = 0xA7;  // a radar frame of the same size
  CHECK(rx(l, kHub, false, 1, wrongMagic, 1, &out) == 0);
  CHECK(l.droppedInvalid == 3 && !l.bound());
  // A probe from a node (role NODE) is not a hub.
  wd_discover_t d{};
  wd_header_init(&d.hdr, WD_MSG_DISCOVER, 1);
  d.hdr.flags = WD_FLAG_PROBE;
  d.role = WD_ROLE_NODE;
  const uint8_t* p = reinterpret_cast<const uint8_t*>(&d);
  CHECK(l.onFrame(kHub, false, 1, p, sizeof d, 2, &out) == 0);
}
