#include "radar_link.h"

#include <string.h>

namespace hub {

namespace {
const uint8_t kBroadcast[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
constexpr uint8_t kHubFwMajor = 0;
constexpr uint8_t kHubFwMinor = 1;

bool officeDesk(uint8_t id) { return id >= 1 && id <= 8; }
}  // namespace

RadarReading decodeTelemetry(const wp_telemetry_t& t) {
  RadarReading r;
  r.node = t.node_id;
  const bool present = (t.state & WP_STATE_PRESENT) != 0;
  const bool known = (t.state & WP_STATE_OCCUPANCY_KNOWN) != 0;
  r.occ = present && known ? Occupancy::Occupied : known ? Occupancy::Vacant : Occupancy::Unknown;
  r.hasHeart = t.heart_cbpm != WP_INVALID_U16;
  r.heartCenti = r.hasHeart ? t.heart_cbpm : 0;
  r.hasBreath = t.breath_crpm != WP_INVALID_U16;
  r.breathCenti = r.hasBreath ? t.breath_crpm : 0;
  r.hasDistance = t.distance_mm != WP_INVALID_U16;
  r.distanceMm = r.hasDistance ? t.distance_mm : 0;
  r.targets = t.target_count;
  r.hasTarget = t.target_count > 0;
  r.txMm = r.hasTarget ? t.target_x_mm : 0;
  r.tyMm = r.hasTarget ? t.target_y_mm : 0;
  r.hasMotion = t.motion_cms != WP_INVALID_U16;
  r.motion = r.hasMotion ? t.motion_cms : 0;
  // Reason code: bits 6-7 of the state byte. A radar node that does not set them sends 0,
  // which reads here as code 0 (the same as "occupied on a fresh in-zone report"); the code is
  // only meaningful with a node that sets the bits, and is only a diagnostic for bench captures.
  r.why = static_cast<uint8_t>((t.state >> 6) & 0x3);
  r.frames = t.radar_frames;
  return r;
}

bool RadarLink::isNode(const uint8_t mac[6]) const { return memcmp(mac, mac_, 6) == 0; }

void RadarLink::startJoin(const uint8_t mac[6], uint8_t nodeId, bool assign, uint32_t nowMs) {
  memcpy(mac_, mac, 6);
  nodeId_ = nodeId;
  assign_ = assign;
  state_ = State::Joining;
  joinSeq_ = ++seq_;
  joinStart_ = nowMs;
  joinDue_ = true;
  lastFromNode_ = nowMs;
}

void RadarLink::becomePaired(const uint8_t mac[6], uint8_t nodeId, uint32_t nowMs) {
  memcpy(mac_, mac, 6);
  nodeId_ = nodeId;
  state_ = State::Paired;
  lastFromNode_ = nowMs;
  heartbeatDue_ = true;  // refresh the node's 30 s master timer straight away
  ++pairings;
}

RxResult RadarLink::onFrame(const uint8_t src[6], bool unicast, const uint8_t* data, size_t len, uint32_t nowMs,
                            RadarReading* reading) {
  if (data == nullptr || src == nullptr) {
    ++droppedInvalid;
    return RxResult::Dropped;
  }
  if (wp_msg_version_mismatch(data, len)) {
    ++versionMismatch;
    return RxResult::Dropped;
  }
  const int type = wp_msg_validate(data, len);
  if (type < 0) {
    ++droppedInvalid;
    return RxResult::Dropped;
  }

  if (type == WP_MSG_DISCOVER_REPLY) {
    wp_discover_t m;
    memcpy(&m, data, sizeof m);
    if (m.role != WP_ROLE_NODE || m.station_mode != WP_MODE_OFFICE || m.station_id != WP_STATION_OFFICE) {
      ++ignoredOther;
      return RxResult::Ignored;
    }
    const bool probeReply = m.hdr.flags == WP_FLAG_OFFICE_PROBE;
    const bool joinReply = m.hdr.flags == 0 && unicast && officeDesk(m.node_id);
    switch (state_) {
      case State::Searching:
        if (probeReply && m.node_id == 0) {
          startJoin(src, kAssignNodeId, true, nowMs);
        } else if (probeReply && officeDesk(m.node_id)) {
          startJoin(src, m.node_id, false, nowMs);  // already bound to this hub
        } else if (joinReply) {
          becomePaired(src, m.node_id, nowMs);     // answered our broadcast plain DISCOVER
        } else {
          return RxResult::Ignored;
        }
        return RxResult::Control;
      case State::Joining:
        if (!isNode(src)) {
          ++ignoredOther;
          return RxResult::Ignored;
        }
        lastFromNode_ = nowMs;
        if (joinReply && m.node_id == nodeId_) becomePaired(src, m.node_id, nowMs);
        return RxResult::Control;
      case State::Paired:
        if (!isNode(src)) {
          ++ignoredOther;
          return RxResult::Ignored;
        }
        lastFromNode_ = nowMs;
        return RxResult::Control;
    }
    return RxResult::Ignored;
  }

  if (type == WP_MSG_TELEMETRY) {
    wp_telemetry_t t;
    memcpy(&t, data, sizeof t);
    if (!unicast || t.station_mode != WP_MODE_OFFICE || !officeDesk(t.node_id)) {
      ++ignoredOther;
      return RxResult::Ignored;
    }
    if (state_ == State::Searching) {
      becomePaired(src, t.node_id, nowMs);
    } else if (!isNode(src) || (state_ == State::Paired && t.node_id != nodeId_)) {
      ++ignoredOther;
      return RxResult::Ignored;
    } else if (state_ == State::Joining) {
      becomePaired(src, t.node_id, nowMs);
    }
    lastFromNode_ = nowMs;
    ++telemetryFrames;
    if (reading) *reading = decodeTelemetry(t);
    return RxResult::Telemetry;
  }
  return RxResult::Ignored;  // valid radar frame that a hub does not consume
}

void RadarLink::fillDiscover(OutFrame* f, uint8_t flags, uint8_t nodeId, uint32_t seq, const uint8_t* dest) const {
  wp_discover_t d{};
  wp_header_init(&d.hdr, WP_MSG_DISCOVER, seq);
  d.hdr.flags = flags;
  d.role = WP_ROLE_DISPLAY;
  d.station_mode = WP_MODE_OFFICE;
  d.station_id = WP_STATION_OFFICE;
  d.node_id = nodeId;
  d.fw_major = kHubFwMajor;
  d.fw_minor = kHubFwMinor;
  d.max_nodes = 1;
  memcpy(f->data, &d, sizeof d);
  f->len = sizeof d;
  memcpy(f->dest, dest ? dest : kBroadcast, 6);
  f->broadcast = dest == nullptr;
}

size_t RadarLink::tick(uint32_t nowMs, OutFrame* out) {
  size_t n = 0;
  if (state_ == State::Paired && nowMs - lastFromNode_ > kNodeSilentMs) {
    ++silentTimeouts;
    state_ = State::Searching;
    probeDue_ = true;
  }
  if (state_ == State::Joining && nowMs - joinStart_ >= kJoinTimeoutMs) {
    ++joinTimeouts;
    state_ = State::Searching;
  }

  if (state_ == State::Paired) {
    if (heartbeatDue_ || nowMs - lastHeartbeat_ >= kHeartbeatMs) {
      fillDiscover(&out[n++], 0, 0, ++seq_, mac_);
      lastHeartbeat_ = nowMs;
      heartbeatDue_ = false;
    }
    return n;
  }

  if (probeDue_ || nowMs - lastProbe_ >= kProbeEveryMs) {
    fillDiscover(&out[n++], WP_FLAG_OFFICE_PROBE, 0, ++seq_, nullptr);
    fillDiscover(&out[n++], 0, 0, ++seq_, nullptr);
    lastProbe_ = nowMs;
    probeDue_ = false;
  }
  if (state_ == State::Joining && (joinDue_ || nowMs - lastJoinSend_ >= kJoinRetryMs)) {
    if (assign_) fillDiscover(&out[n++], WP_FLAG_ASSIGN_DESK, nodeId_, joinSeq_, mac_);
    else fillDiscover(&out[n++], 0, 0, joinSeq_, mac_);
    lastJoinSend_ = nowMs;
    joinDue_ = false;
  }
  return n;
}

}  // namespace hub
