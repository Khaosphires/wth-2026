#include "node_link.h"

#include <string.h>

namespace door {

namespace {
const uint8_t kBroadcast[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
bool channelOk(uint8_t ch) { return ch >= WD_FIRST_CHANNEL && ch <= WD_LAST_CHANNEL; }
}  // namespace

void NodeLink::begin(const DoorBinding& loaded, uint32_t nowMs) {
  binding_ = DoorBinding{};
  if (loaded.bound && wd_valid_node_id(loaded.nodeId)) {
    binding_ = loaded;
    if (!channelOk(binding_.channel)) binding_.channel = 0;
  }
  channel_ = binding_.channel ? binding_.channel : WD_FIRST_CHANNEL;
  searchCursor_ = channel_;
  awayHops_ = 0;
  lastChannelChange_ = nowMs;
  paired_ = false;
}

bool NodeLink::fromMaster(const uint8_t src[6]) const {
  return binding_.bound && memcmp(src, binding_.master, 6) == 0;
}

void NodeLink::reply(NodeOut* out, const uint8_t* dest, uint8_t flags) {
  wd_discover_t r{};
  wd_header_init(&r.hdr, WD_MSG_DISCOVER_REPLY, ++seq_);
  r.hdr.flags = flags;
  r.role = WD_ROLE_NODE;
  r.node_id = nodeId();
  r.fw_major = kFwMajor;
  r.fw_minor = kFwMinor;
  r.max_nodes = 1;
  memcpy(out->data, &r, sizeof r);
  out->len = sizeof r;
  out->broadcast = dest == nullptr;
  memcpy(out->dest, dest ? dest : kBroadcast, 6);
}

void NodeLink::pair(const uint8_t src[6], uint8_t channel, uint32_t nowMs) {
  channel_ = channel;
  // Remember a new hub channel, at most once per 30 s.
  if (binding_.channel != channel && (lastChannelSave_ == 0 || nowMs - lastChannelSave_ >= 30000u)) {
    lastChannelSave_ = nowMs;
    DoorBinding b = binding_;
    b.channel = channel;
    if (store_.save(b)) binding_.channel = channel;
    else ++storeFailures;
  }
  (void)src;
  if (!paired_) {
    statusDue_ = true;
    eventDue_ = pending_;
  }
  paired_ = true;
  lastMasterSeen_ = nowMs;
}

size_t NodeLink::onFrame(const uint8_t src[6], bool unicast, uint8_t channel, const uint8_t* data, size_t len,
                         uint32_t nowMs, NodeOut* out) {
  const int type = wd_msg_validate(data, len);
  if (type < 0 || src == nullptr) {
    ++droppedInvalid;
    return 0;
  }
  if (binding_.bound && !fromMaster(src)) {  // a bound node ignores every other hub
    ++ignoredOtherMaster;
    return 0;
  }

  if (type == WD_MSG_DISCOVER) {
    wd_discover_t d;
    memcpy(&d, data, sizeof d);
    if (d.role != WD_ROLE_HUB) return 0;
    const uint8_t flags = d.hdr.flags;

    if (flags == WD_FLAG_PROBE) {
      if (d.node_id != 0) return 0;
      if (!paired_ && channelOk(channel)) {  // linger on the hub's channel while it asks
        channel_ = channel;
        lastChannelChange_ = nowMs;
      }
      memcpy(surveyMaster_, src, 6);
      surveySeen_ = true;
      surveyAt_ = nowMs;
      reply(out, nullptr, WD_FLAG_PROBE);  // broadcast offer with our id (0 if fresh)
      return 1;
    }

    if (flags == WD_FLAG_ASSIGN) {
      if (!unicast || !wd_valid_node_id(d.node_id) || !channelOk(channel)) return 0;
      if (binding_.bound) {
        if (d.node_id != binding_.nodeId) return 0;  // only an exact retry is accepted
        pair(src, channel, nowMs);
        reply(out, src, 0);
        return 1;
      }
      if (!surveySeen_ || nowMs - surveyAt_ >= WD_SURVEY_WINDOW_MS || memcmp(src, surveyMaster_, 6) != 0) return 0;
      DoorBinding b;
      b.bound = true;
      memcpy(b.master, src, 6);
      b.channel = channel;
      b.nodeId = d.node_id;
      if (!store_.save(b)) {  // never pair on a binding that is not durable
        ++storeFailures;
        return 0;
      }
      binding_ = b;
      lastChannelSave_ = nowMs;
      pair(src, channel, nowMs);
      reply(out, src, 0);
      return 1;
    }

    if (flags == 0) {
      if (!binding_.bound || d.node_id != 0 || !channelOk(channel)) return 0;
      pair(src, channel, nowMs);
      reply(out, src, 0);
      return 1;
    }
    return 0;
  }

  if (type == WD_MSG_ACK) {
    if (!binding_.bound || !unicast) return 0;
    wd_ack_t a;
    memcpy(&a, data, sizeof a);
    if (paired_) lastMasterSeen_ = nowMs;
    if (pending_ && a.node_id == binding_.nodeId && a.boot_id == bootId_ && a.event_seq == eventSeq_) {
      pending_ = false;
      ++acks;
    }
    return 0;
  }
  return 0;  // STATUS / CROSSING / REPLY from someone else: not for a node
}

void NodeLink::onCrossing(uint32_t crossings, uint32_t nowMs) {
  (void)nowMs;
  ++eventSeq_;
  eventCrossings_ = crossings;
  pending_ = true;
  eventDue_ = true;
}

size_t NodeLink::tick(uint32_t nowMs, bool blocked, uint32_t crossings, NodeOut* out) {
  if (paired_ && nowMs - lastMasterSeen_ >= WD_MASTER_TIMEOUT_MS) paired_ = false;

  if (!paired_) {
    // Channel sweep over the allowed channels, dwelling on each, with the saved channel preferred.
    if (nowMs - lastChannelChange_ < WD_CHANNEL_DWELL_MS) return 0;
    uint8_t next = channel_ >= WD_LAST_CHANNEL ? WD_FIRST_CHANNEL : channel_ + 1;
    const bool preferSaved = binding_.bound && binding_.channel;
    if (preferSaved) {
      next = searchCursor_ % WD_LAST_CHANNEL + 1;
      if (next == binding_.channel) next = next % WD_LAST_CHANNEL + 1;
      if (awayHops_ >= 2) next = binding_.channel;
    }
    channel_ = next;
    if (preferSaved) {
      if (next == binding_.channel) {
        awayHops_ = 0;
      } else {
        searchCursor_ = next;
        ++awayHops_;
      }
    }
    lastChannelChange_ = nowMs;
    return 0;
  }

  size_t n = 0;
  if (pending_ && (eventDue_ || nowMs - lastEventSend_ >= WD_EVENT_RETRY_MS)) {
    wd_crossing_t c{};
    wd_header_init(&c.hdr, WD_MSG_CROSSING, ++seq_);
    c.node_id = binding_.nodeId;
    c.boot_id = bootId_;
    c.event_seq = eventSeq_;
    c.crossings = eventCrossings_;
    NodeOut& o = out[n++];
    memcpy(o.data, &c, sizeof c);
    o.len = sizeof c;
    o.broadcast = false;
    memcpy(o.dest, binding_.master, 6);
    lastEventSend_ = nowMs;
    eventDue_ = false;
  }
  if (statusDue_ || nowMs - lastStatus_ >= WD_STATUS_EVERY_MS) {
    wd_status_t s{};
    wd_header_init(&s.hdr, WD_MSG_STATUS, ++seq_);
    s.node_id = binding_.nodeId;
    s.blocked = blocked ? 1 : 0;
    s.fw_major = kFwMajor;
    s.fw_minor = kFwMinor;
    s.boot_id = bootId_;
    s.uptime_ms = nowMs;
    s.crossings = crossings;
    NodeOut& o = out[n++];
    memcpy(o.data, &s, sizeof s);
    o.len = sizeof s;
    o.broadcast = false;
    memcpy(o.dest, binding_.master, 6);
    lastStatus_ = nowMs;
    statusDue_ = false;
  }
  return n;
}

bool NodeLink::unbind() {
  if (!store_.clear()) {
    ++storeFailures;
    paired_ = false;  // binding kept; the hub's next DISCOVER re-pairs it. Retry the unbind.
    return false;
  }
  binding_ = DoorBinding{};
  paired_ = false;
  surveySeen_ = false;
  pending_ = false;
  return true;
}

}  // namespace door
