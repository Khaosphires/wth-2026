// Hub side of the WTH door protocol (firmware/shared/wth_door_protocol.h): ESP-NOW master
// for up to 8 door nodes, as a pure state machine (no radio calls). Runs beside the
// single-radar RadarLink; main.cpp dispatches each received frame by its magic byte.
//
// Timing: one broadcast PROBE every kProbeEveryMs (under the node's 1.5 s dwell) and one
// broadcast plain DISCOVER every kHeartbeatMs (the bound nodes' 30 s timer), plus unicast
// ASSIGN retries and ACKs. That is 3 frames/s of 16 bytes at rest: negligible airtime, and
// esp_now_send only queues, so neither the radar link nor the LiDAR loop waits on it.
//
// Id rules
//   - A fresh node (offers id 0) gets the LOWEST id 1..8 that is neither in the table nor
//     reserved by another join in progress. A MAC already in the table gets its old id back.
//   - Fresh offers are not answered for kRebuildHoldMs after the hub starts, so nodes bound
//     before a hub reboot can report their ids first (they hear the plain DISCOVER within
//     ~1 s if still paired, or within one 4.5 s return to the saved channel).
//   - A bound node (offer with id k, STATUS, CROSSING or a unicast reply) is adopted with
//     the id it reports: its saved id is authoritative.
//   - Two MACs claiming one id: the one already in the table keeps it; the newcomer is
//     ignored and counted (idConflicts). The fix is a 6 s BOOT hold on the newcomer, which
//     makes it fresh so it receives a free id. A bound claim beats a join still in progress
//     (that join is cancelled and the fresh node is offered another id next time).
//   - Ids are NEVER freed automatically while the hub runs, however long a node is silent.
//     The table is not saved: after a hub reboot it is rebuilt from what nodes report.
//   - status.doors lists every node in the table that has sent at least one STATUS (so its
//     `blocked` is known; a node sends STATUS the moment it pairs), with age_ms since it was
//     last heard. A silent node stays listed, its age_ms growing.
//
// Crossing events: every CROSSING is ACKed (retries too). A crossing is NEW when its
// (boot_id, event_seq) differs from the last one taken from that node with a higher seq
// or a different boot_id; only new ones produce a `door` line.
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "wth_door_protocol.h"

namespace hub {

struct DoorOut {
  uint8_t dest[6] = {};
  bool broadcast = true;
  uint8_t len = 0;
  uint8_t data[WD_MAX_FRAME_LEN] = {};
};

struct DoorEvent {
  uint8_t door = 0;
  uint32_t crossings = 0;
};

struct DoorInfo {
  uint8_t id = 0;
  uint32_t ageMs = 0;
  bool hasBlocked = false;  // false until the node's first STATUS: written as null
  bool blocked = false;
};

enum class DoorRx : uint8_t { Dropped, Ignored, Control, Status, Crossing, Duplicate };

class DoorLink {
 public:
  static constexpr unsigned kMaxDoors = WD_MAX_NODE_ID;
  static constexpr uint32_t kProbeEveryMs = 500;
  static constexpr uint32_t kHeartbeatMs = 1000;
  static constexpr uint32_t kJoinRetryMs = 500;
  static constexpr uint32_t kJoinTimeoutMs = 10000;  // inside the node's 15 s survey window
  static constexpr uint32_t kRebuildHoldMs = 10000;
  static constexpr size_t kMaxOut = 2 + kMaxDoors;
  static constexpr uint8_t kFwMajor = 0;
  static constexpr uint8_t kFwMinor = 2;

  void begin(uint32_t nowMs);
  // data holds min(len, 64) bytes; len is the true length. *reply gets an ACK when the
  // return value says so (reply->len > 0); *event is filled for DoorRx::Crossing.
  DoorRx onFrame(const uint8_t src[6], bool unicast, const uint8_t* data, size_t len, uint32_t nowMs,
                 DoorEvent* event, DoorOut* reply);
  size_t tick(uint32_t nowMs, DoorOut* out);  // out must hold kMaxOut
  // Paired door nodes that have reported STATUS, sorted by id; returns how many (<= kMaxDoors).
  size_t list(uint32_t nowMs, DoorInfo* out) const;
  // A MAC whose join timed out without ever binding: the caller may delete its ESP-NOW peer.
  bool takeReleasedMac(uint8_t mac[6]);

  uint32_t droppedInvalid = 0;
  uint32_t versionMismatch = 0;
  uint32_t idConflicts = 0;
  uint32_t tableFull = 0;
  uint32_t heldFresh = 0;
  uint32_t joinTimeouts = 0;
  uint32_t crossingsNew = 0;
  uint32_t crossingsDuplicate = 0;

 private:
  struct Entry {
    bool used = false;
    uint8_t mac[6] = {};
    uint8_t id = 0;
    uint32_t lastHeard = 0;
    bool hasBlocked = false;
    bool blocked = false;
    bool haveEvent = false;
    uint32_t bootId = 0;
    uint32_t eventSeq = 0;
  };
  struct Join {
    bool used = false;
    uint8_t mac[6] = {};
    uint8_t id = 0;
    uint32_t started = 0;
    uint32_t seq = 0;
    uint32_t lastSend = 0;
    bool due = false;
  };

  Entry* byId(uint8_t id);
  Entry* byMac(const uint8_t mac[6]);
  Join* joinByMac(const uint8_t mac[6]);
  Join* joinById(uint8_t id);
  Entry* adopt(const uint8_t mac[6], uint8_t id, uint32_t nowMs);
  void cancelJoin(Join* j, bool release);
  uint8_t freeId() const;
  void offerFresh(const uint8_t mac[6], uint32_t nowMs);
  void fillDiscover(DoorOut* f, uint8_t flags, uint8_t nodeId, uint32_t seq, const uint8_t* dest) const;

  Entry table_[kMaxDoors];
  Join joins_[kMaxDoors];
  uint8_t released_[kMaxDoors][6] = {};
  unsigned releasedCount_ = 0;
  uint32_t begun_ = 0;
  uint32_t seq_ = 0;
  uint32_t lastProbe_ = 0;
  uint32_t lastHeartbeat_ = 0;
  bool probeDue_ = true;
  bool heartbeatDue_ = true;
};

}  // namespace hub
