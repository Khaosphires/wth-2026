// ESP-NOW master for ONE radar node, as a pure state machine (no radio calls).
// Inputs: received frames + the clock. Outputs: frames for the caller to send.
// Wire format: radar_protocol.h from firmware/shared (included by build flag,
// never copied). Node behaviour it relies on: see the hub README.
//
// States
//   Searching  no node. Every kProbeEveryMs broadcast an OFFICE_PROBE (enrols a fresh node)
//              and a plain DISCOVER (re-pairs a node already bound to this hub's MAC).
//   Joining    one node answered. Unicast the join frame every kJoinRetryMs (identical
//              frame, same seq): ASSIGN_DESK node_id=kAssignNodeId for a fresh node, or
//              plain DISCOVER for a node that already has an id. Probes continue so the
//              node's 15 s survey window stays open. Gives up after kJoinTimeoutMs.
//   Paired     unicast plain DISCOVER every kHeartbeatMs (the node unpairs after 30 s
//              without one). No frame from the node for kNodeSilentMs -> Searching.
//
// One-node rule: first come. The first node that answers (probe reply, unicast reply to
// a plain DISCOVER, or unicast telemetry) is the only one followed until it has been
// silent for kNodeSilentMs; frames from any other MAC are counted and ignored.
// Telemetry before pairing completes: accepted ONLY by unicast (the node unicasts
// telemetry solely to the master it is bound and paired to), and it completes pairing.
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "radar_protocol.h"

namespace hub {

constexpr size_t kMaxRadioFrameBytes = 64;  // callers keep at least min(len, 64) bytes

enum class Occupancy : uint8_t { Unknown, Occupied, Vacant };

struct RadarReading {
  uint8_t node = 0;
  Occupancy occ = Occupancy::Unknown;
  bool hasHeart = false;
  uint16_t heartCenti = 0;   // bpm * 100
  bool hasBreath = false;
  uint16_t breathCenti = 0;  // breaths/min * 100
  bool hasDistance = false;
  uint16_t distanceMm = 0;
  bool hasTarget = false;
  int16_t txMm = 0;
  int16_t tyMm = 0;
  uint8_t targets = 0;
  bool hasMotion = false;
  uint16_t motion = 0;  // telemetry motion_cms passed through unchanged (units not confirmed)
  // Why the node does or does not accept a person: bits 6-7 of the telemetry state byte.
  //   0 occupied on a fresh in-zone report; 1 occupied through the hold; 2 not occupied because
  //   breathing is missing; 3 not occupied for another reason (position, confirmation still running).
  // A node that does not set the bits sends 0, which reads as code 0. Always 0..3, never null.
  uint8_t why = 0;
  uint32_t frames = 0;
};

// Maps one telemetry frame onto the contract fields (missing -> has* = false).
RadarReading decodeTelemetry(const wp_telemetry_t& t);

struct OutFrame {
  uint8_t dest[6] = {};
  bool broadcast = true;
  uint8_t len = 0;
  uint8_t data[sizeof(wp_discover_t)] = {};
};

enum class RxResult : uint8_t { Dropped, Ignored, Control, Telemetry };

class RadarLink {
 public:
  enum class State : uint8_t { Searching, Joining, Paired };

  static constexpr uint32_t kProbeEveryMs = 500;    // node channel dwell is 1500 ms
  static constexpr uint32_t kJoinRetryMs = 500;
  static constexpr uint32_t kJoinTimeoutMs = 10000;  // inside the node's 15 s survey window
  static constexpr uint32_t kHeartbeatMs = 1000;     // node unpairs after 30000 ms
  static constexpr uint32_t kNodeSilentMs = 30000;
  static constexpr uint8_t kAssignNodeId = 1;        // office desk ids are 1..8
  static constexpr size_t kMaxOut = 3;

  // src: sender MAC. unicast: frame was addressed to this hub (not broadcast).
  // data holds min(len, kMaxRadioFrameBytes) bytes; len is the true frame length.
  RxResult onFrame(const uint8_t src[6], bool unicast, const uint8_t* data, size_t len, uint32_t nowMs,
                   RadarReading* reading);
  // Writes the frames due now into out[0..kMaxOut); returns how many.
  size_t tick(uint32_t nowMs, OutFrame* out);

  State state() const { return state_; }
  bool paired() const { return state_ == State::Paired; }
  bool hasNode() const { return state_ != State::Searching; }
  const uint8_t* nodeMac() const { return mac_; }
  uint8_t nodeId() const { return nodeId_; }

  uint32_t droppedInvalid = 0;   // bad magic, unknown type or wrong size
  uint32_t versionMismatch = 0;  // right magic, other protocol version
  uint32_t ignoredOther = 0;     // valid frames from a node that is not ours
  uint32_t telemetryFrames = 0;
  uint32_t pairings = 0;
  uint32_t silentTimeouts = 0;
  uint32_t joinTimeouts = 0;

 private:
  void startJoin(const uint8_t mac[6], uint8_t nodeId, bool assign, uint32_t nowMs);
  void becomePaired(const uint8_t mac[6], uint8_t nodeId, uint32_t nowMs);
  bool isNode(const uint8_t mac[6]) const;
  void fillDiscover(OutFrame* f, uint8_t flags, uint8_t nodeId, uint32_t seq, const uint8_t* dest) const;

  State state_ = State::Searching;
  uint8_t mac_[6] = {};
  uint8_t nodeId_ = 0;
  bool assign_ = false;
  uint32_t seq_ = 0;
  uint32_t joinSeq_ = 0;
  uint32_t joinStart_ = 0;
  uint32_t lastProbe_ = 0;
  uint32_t lastJoinSend_ = 0;
  uint32_t lastHeartbeat_ = 0;
  uint32_t lastFromNode_ = 0;
  bool probeDue_ = true;
  bool joinDue_ = false;
  bool heartbeatDue_ = false;
};

}  // namespace hub
