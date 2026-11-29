// Loopback: the real door-node state machine (firmware/door-node/src/core/node_link.cpp)
// against the real hub DoorLink over a simulated channel-1 air, with frame loss.
#include <string.h>

#include "../../../door-node/src/core/node_link.h"
#include "../../src/core/door_link.h"
#include "test_helpers.h"

namespace {

const uint8_t kHubMac[6] = {0x7C, 0xDF, 0xA1, 0x00, 0x00, 0x01};

struct MemStore : door::BindingStore {
  door::DoorBinding saved;
  bool save(const door::DoorBinding& b) override {
    saved = b;
    return true;
  }
  bool clear() override {
    saved = door::DoorBinding{};
    return true;
  }
};

struct SimNode {
  uint8_t mac[6];
  MemStore store;
  door::NodeLink link;
  SimNode(uint8_t last, uint32_t bootId) : mac{0x02, 0xD0, 0, 0, 0, last}, link(store, bootId) {}
};

struct Air {
  hub::DoorLink hub;
  std::vector<SimNode*> nodes;
  std::vector<hub::DoorEvent> lines;
  bool dropAcks = false;
  bool dropNodeToHub = false;

  void toHub(const SimNode& n, const door::NodeOut& o, uint32_t now) {
    if (dropNodeToHub) return;
    if (!o.broadcast && memcmp(o.dest, kHubMac, 6) != 0) return;
    hub::DoorEvent ev;
    hub::DoorOut ack;
    if (hub.onFrame(n.mac, !o.broadcast, o.data, o.len, now, &ev, &ack) == hub::DoorRx::Crossing) lines.push_back(ev);
    if (ack.len && !dropAcks) toNodes(ack, now);
  }
  void toNodes(const hub::DoorOut& f, uint32_t now) {
    for (SimNode* n : nodes) {
      if (!f.broadcast && memcmp(f.dest, n->mac, 6) != 0) continue;
      if (n->link.channel() != WD_ESPNOW_CHANNEL) continue;  // a node on another channel hears nothing
      door::NodeOut reply;
      if (n->link.onFrame(kHubMac, !f.broadcast, WD_ESPNOW_CHANNEL, f.data, f.len, now, &reply)) toHub(*n, reply, now);
    }
  }
  void step(uint32_t now) {
    hub::DoorOut out[hub::DoorLink::kMaxOut];
    const size_t n = hub.tick(now, out);
    for (size_t i = 0; i < n; ++i) toNodes(out[i], now);
    for (SimNode* node : nodes) {
      door::NodeOut outs[door::NodeLink::kMaxOut];
      const size_t k = node->link.tick(now, false, node->link.eventSeq(), outs);
      for (size_t i = 0; i < k; ++i) toHub(*node, outs[i], now);
    }
  }
  void run(uint32_t from, uint32_t to) {
    for (uint32_t t = from; t <= to; t += 10) step(t);
  }
};

}  // namespace

TEST(door_e2e_enrol_two_nodes_cross_and_survive_hub_reboot) {
  SimNode a(0x0A, 111), b(0x0B, 222);
  a.link.begin(door::DoorBinding{}, 0);  // both fresh, starting their channel sweep at 1
  b.link.begin(door::DoorBinding{}, 0);
  Air air;
  air.nodes = {&a, &b};
  air.hub.begin(0);
  air.run(0, 40000);  // includes the 10 s rebuild hold and the nodes' channel sweeps
  CHECK(a.link.bound() && b.link.bound() && a.link.paired() && b.link.paired());
  CHECK(a.link.nodeId() != b.link.nodeId());
  CHECK((a.link.nodeId() == 1 || a.link.nodeId() == 2) && (b.link.nodeId() == 1 || b.link.nodeId() == 2));
  hub::DoorInfo info[8];
  CHECK(air.hub.list(40000, info) == 2 && info[0].hasBlocked);

  // A crossing whose first ACKs are lost: exactly one `door` line.
  a.link.onCrossing(1, 40000);
  air.dropAcks = true;
  air.run(40010, 41000);
  CHECK(a.link.eventPending() && air.lines.size() == 1);
  air.dropAcks = false;
  air.run(41010, 42000);
  CHECK(!a.link.eventPending() && air.lines.size() == 1 && air.hub.crossingsDuplicate >= 2);
  if (!air.lines.empty()) CHECK(air.lines[0].door == a.link.nodeId() && air.lines[0].crossings == 1);

  // Hub reboot: fresh table, same MAC. Both nodes keep their ids and re-pair.
  const uint8_t idA = a.link.nodeId(), idB = b.link.nodeId();
  Air rebooted;
  rebooted.nodes = {&a, &b};
  rebooted.hub.begin(50000);
  rebooted.run(50000, 53000);
  CHECK(rebooted.hub.list(53000, info) == 2);
  CHECK(a.link.nodeId() == idA && b.link.nodeId() == idB && a.store.saved.nodeId == idA);

  // Node A silent to the hub for > 30 s (everything it sends is lost): the hub keeps its id,
  // and when A is heard again it is the same entry. (The node-side "hub silent" sweep is
  // covered in firmware/door-node/test/host.)
  rebooted.dropNodeToHub = true;
  rebooted.run(53010, 53000 + 31000);
  rebooted.dropNodeToHub = false;
  rebooted.run(84010, 120000);
  CHECK(a.link.paired() && a.link.nodeId() == idA && rebooted.hub.list(120000, info) == 2);
  CHECK(rebooted.hub.idConflicts == 0);
}
