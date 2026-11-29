// Door node side of the WTH door protocol (firmware/shared/wth_door_protocol.h), as a
// pure state machine. Inputs: received frames (+ the channel they arrived on), the clock,
// crossings. Outputs: frames to send, the radio channel to use, binding writes through a
// BindingStore. It mirrors the radar node's pairing behaviour:
//   probe reply           linger, broadcast offer, own id
//   assign / assign retry unicast, fresh, 15 s survey window, same MAC
//   plain DISCOVER        accepted only from the bound master
//   master timeout        30 s    channel sweep: 1.5 s per channel, saved channel preferred
// Differences: no booth/session/identify/OTA paths; a failed binding write simply leaves
// the node fresh (there is no recovery path for a persistent-storage outage).
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "wth_door_protocol.h"

namespace door {

struct DoorBinding {
  bool bound = false;
  uint8_t master[6] = {};
  uint8_t channel = 0;  // 1..13, 0 = none saved
  uint8_t nodeId = 0;   // 1..8 when bound
};

class BindingStore {
 public:
  virtual ~BindingStore() = default;
  virtual bool save(const DoorBinding& binding) = 0;  // true only when durable
  virtual bool clear() = 0;
};

struct NodeOut {
  uint8_t dest[6] = {};
  bool broadcast = false;
  uint8_t len = 0;
  uint8_t data[WD_MAX_FRAME_LEN] = {};
};

class NodeLink {
 public:
  static constexpr uint8_t kFwMajor = 0;
  static constexpr uint8_t kFwMinor = 1;
  static constexpr size_t kMaxOut = 2;

  NodeLink(BindingStore& store, uint32_t bootId) : store_(store), bootId_(bootId) {}

  // Call once after reading the binding from flash.
  void begin(const DoorBinding& loaded, uint32_t nowMs);
  // A received frame; writes at most one reply into *out and returns 0 or 1.
  size_t onFrame(const uint8_t src[6], bool unicast, uint8_t channel, const uint8_t* data, size_t len,
                 uint32_t nowMs, NodeOut* out);
  // A new crossing from the detector. It replaces any crossing not yet acknowledged.
  void onCrossing(uint32_t crossings, uint32_t nowMs);
  // Periodic work: master timeout, channel sweep, STATUS and CROSSING (re)sends.
  size_t tick(uint32_t nowMs, bool blocked, uint32_t crossings, NodeOut* out);
  // Explicit unbind (6 s BOOT hold or "UNBIND <id>"). False if the flash erase failed.
  bool unbind();

  bool bound() const { return binding_.bound; }
  bool paired() const { return paired_; }
  uint8_t nodeId() const { return binding_.bound ? binding_.nodeId : 0; }
  uint8_t channel() const { return channel_; }
  const uint8_t* masterMac() const { return binding_.master; }
  bool eventPending() const { return pending_; }
  uint32_t eventSeq() const { return eventSeq_; }
  uint32_t bootId() const { return bootId_; }

  uint32_t droppedInvalid = 0;
  uint32_t ignoredOtherMaster = 0;
  uint32_t storeFailures = 0;
  uint32_t acks = 0;

 private:
  void pair(const uint8_t src[6], uint8_t channel, uint32_t nowMs);
  void reply(NodeOut* out, const uint8_t* dest, uint8_t flags);
  bool fromMaster(const uint8_t src[6]) const;

  BindingStore& store_;
  uint32_t bootId_;
  DoorBinding binding_;
  bool paired_ = false;
  uint8_t channel_ = WD_FIRST_CHANNEL;
  uint8_t searchCursor_ = WD_FIRST_CHANNEL;
  uint8_t awayHops_ = 0;
  uint32_t lastChannelChange_ = 0;
  uint32_t lastMasterSeen_ = 0;
  uint32_t lastChannelSave_ = 0;
  bool surveySeen_ = false;
  uint8_t surveyMaster_[6] = {};
  uint32_t surveyAt_ = 0;
  uint32_t seq_ = 0;
  uint32_t lastStatus_ = 0;
  bool statusDue_ = true;
  bool pending_ = false;
  uint32_t eventSeq_ = 0;
  uint32_t eventCrossings_ = 0;
  uint32_t lastEventSend_ = 0;
  bool eventDue_ = false;
};

}  // namespace door
