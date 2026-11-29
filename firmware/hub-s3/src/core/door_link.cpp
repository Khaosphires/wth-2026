#include "door_link.h"

#include <string.h>

namespace hub {

namespace {
const uint8_t kBroadcast[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
}  // namespace

void DoorLink::begin(uint32_t nowMs) {
  begun_ = nowMs;
  probeDue_ = true;
  heartbeatDue_ = true;
}

DoorLink::Entry* DoorLink::byId(uint8_t id) {
  for (Entry& e : table_)
    if (e.used && e.id == id) return &e;
  return nullptr;
}

DoorLink::Entry* DoorLink::byMac(const uint8_t mac[6]) {
  for (Entry& e : table_)
    if (e.used && memcmp(e.mac, mac, 6) == 0) return &e;
  return nullptr;
}

DoorLink::Join* DoorLink::joinByMac(const uint8_t mac[6]) {
  for (Join& j : joins_)
    if (j.used && memcmp(j.mac, mac, 6) == 0) return &j;
  return nullptr;
}

DoorLink::Join* DoorLink::joinById(uint8_t id) {
  for (Join& j : joins_)
    if (j.used && j.id == id) return &j;
  return nullptr;
}

uint8_t DoorLink::freeId() const {
  for (uint8_t id = 1; id <= WD_MAX_NODE_ID; ++id) {
    bool taken = false;
    for (const Entry& e : table_) taken |= e.used && e.id == id;
    for (const Join& j : joins_) taken |= j.used && j.id == id;
    if (!taken) return id;
  }
  return 0;
}

void DoorLink::cancelJoin(Join* j, bool release) {
  if (!j) return;
  if (release && !byMac(j->mac) && releasedCount_ < kMaxDoors) memcpy(released_[releasedCount_++], j->mac, 6);
  j->used = false;
}

bool DoorLink::takeReleasedMac(uint8_t mac[6]) {
  if (!releasedCount_) return false;
  memcpy(mac, released_[--releasedCount_], 6);
  return true;
}

DoorLink::Entry* DoorLink::adopt(const uint8_t mac[6], uint8_t id, uint32_t nowMs) {
  if (!wd_valid_node_id(id)) return nullptr;
  Entry* e = byId(id);
  if (e && memcmp(e->mac, mac, 6) != 0) {  // the node already holding this id keeps it
    ++idConflicts;
    return nullptr;
  }
  if (!e) {
    e = byMac(mac);
    if (e) {  // same node now reports another id: its saved id is authoritative
      e->id = id;
      e->haveEvent = false;
    } else {
      for (Entry& slot : table_) {
        if (!slot.used) {
          e = &slot;
          break;
        }
      }
      if (!e) {
        ++tableFull;
        return nullptr;
      }
      *e = Entry{};
      e->used = true;
      memcpy(e->mac, mac, 6);
      e->id = id;
    }
  }
  e->lastHeard = nowMs;
  cancelJoin(joinByMac(mac), false);   // it is bound now
  Join* other = joinById(id);           // a bound claim beats a join still in progress
  if (other) cancelJoin(other, true);
  return e;
}

void DoorLink::offerFresh(const uint8_t mac[6], uint32_t nowMs) {
  if (nowMs - begun_ < kRebuildHoldMs) {
    ++heldFresh;
    return;
  }
  if (joinByMac(mac)) return;  // already being assigned
  const Entry* known = byMac(mac);
  const uint8_t id = known ? known->id : freeId();
  if (!id) {
    ++tableFull;
    return;
  }
  for (Join& j : joins_) {
    if (j.used) continue;
    j = Join{};
    j.used = true;
    memcpy(j.mac, mac, 6);
    j.id = id;
    j.started = nowMs;
    j.seq = ++seq_;
    j.due = true;
    return;
  }
  ++tableFull;
}

DoorRx DoorLink::onFrame(const uint8_t src[6], bool unicast, const uint8_t* data, size_t len, uint32_t nowMs,
                         DoorEvent* event, DoorOut* reply) {
  if (reply) reply->len = 0;
  if (data == nullptr || src == nullptr) {
    ++droppedInvalid;
    return DoorRx::Dropped;
  }
  if (wd_msg_version_mismatch(data, len)) {
    ++versionMismatch;
    return DoorRx::Dropped;
  }
  const int type = wd_msg_validate(data, len);
  if (type < 0) {
    ++droppedInvalid;
    return DoorRx::Dropped;
  }

  if (type == WD_MSG_DISCOVER_REPLY) {
    wd_discover_t d;
    memcpy(&d, data, sizeof d);
    if (d.role != WD_ROLE_NODE) return DoorRx::Ignored;
    if (d.hdr.flags == WD_FLAG_PROBE) {
      if (d.node_id == 0) {
        offerFresh(src, nowMs);
        return DoorRx::Control;
      }
      return adopt(src, d.node_id, nowMs) ? DoorRx::Control : DoorRx::Ignored;
    }
    if (d.hdr.flags == 0 && unicast) return adopt(src, d.node_id, nowMs) ? DoorRx::Control : DoorRx::Ignored;
    return DoorRx::Ignored;
  }

  if (type == WD_MSG_STATUS) {
    if (!unicast) return DoorRx::Ignored;
    wd_status_t s;
    memcpy(&s, data, sizeof s);
    Entry* e = adopt(src, s.node_id, nowMs);
    if (!e) return DoorRx::Ignored;
    e->hasBlocked = true;
    e->blocked = s.blocked != 0;
    return DoorRx::Status;
  }

  if (type == WD_MSG_CROSSING) {
    if (!unicast) return DoorRx::Ignored;
    wd_crossing_t c;
    memcpy(&c, data, sizeof c);
    Entry* e = adopt(src, c.node_id, nowMs);
    if (!e) return DoorRx::Ignored;
    if (reply) {  // ACK every copy, so a node whose ACK was lost stops retrying
      wd_ack_t a{};
      wd_header_init(&a.hdr, WD_MSG_ACK, ++seq_);
      a.node_id = c.node_id;
      a.boot_id = c.boot_id;
      a.event_seq = c.event_seq;
      memcpy(reply->data, &a, sizeof a);
      reply->len = sizeof a;
      reply->broadcast = false;
      memcpy(reply->dest, src, 6);
    }
    const bool fresh = !e->haveEvent || e->bootId != c.boot_id ||
                       static_cast<int32_t>(c.event_seq - e->eventSeq) > 0;
    if (!fresh) {
      ++crossingsDuplicate;
      return DoorRx::Duplicate;
    }
    e->haveEvent = true;
    e->bootId = c.boot_id;
    e->eventSeq = c.event_seq;
    ++crossingsNew;
    if (event) {
      event->door = e->id;
      event->crossings = c.crossings;
    }
    return DoorRx::Crossing;
  }
  return DoorRx::Ignored;  // DISCOVER from another hub, ACK: not for a hub
}

void DoorLink::fillDiscover(DoorOut* f, uint8_t flags, uint8_t nodeId, uint32_t seq, const uint8_t* dest) const {
  wd_discover_t d{};
  wd_header_init(&d.hdr, WD_MSG_DISCOVER, seq);
  d.hdr.flags = flags;
  d.role = WD_ROLE_HUB;
  d.node_id = nodeId;
  d.fw_major = kFwMajor;
  d.fw_minor = kFwMinor;
  d.max_nodes = WD_MAX_NODE_ID;
  memcpy(f->data, &d, sizeof d);
  f->len = sizeof d;
  f->broadcast = dest == nullptr;
  memcpy(f->dest, dest ? dest : kBroadcast, 6);
}

size_t DoorLink::tick(uint32_t nowMs, DoorOut* out) {
  for (Join& j : joins_) {
    if (j.used && nowMs - j.started >= kJoinTimeoutMs) {
      ++joinTimeouts;
      cancelJoin(&j, true);
    }
  }
  size_t n = 0;
  if (probeDue_ || nowMs - lastProbe_ >= kProbeEveryMs) {
    fillDiscover(&out[n++], WD_FLAG_PROBE, 0, ++seq_, nullptr);
    lastProbe_ = nowMs;
    probeDue_ = false;
  }
  if (heartbeatDue_ || nowMs - lastHeartbeat_ >= kHeartbeatMs) {
    fillDiscover(&out[n++], 0, 0, ++seq_, nullptr);
    lastHeartbeat_ = nowMs;
    heartbeatDue_ = false;
  }
  for (Join& j : joins_) {
    if (!j.used || !(j.due || nowMs - j.lastSend >= kJoinRetryMs)) continue;
    fillDiscover(&out[n++], WD_FLAG_ASSIGN, j.id, j.seq, j.mac);  // identical frame on every retry
    j.lastSend = nowMs;
    j.due = false;
  }
  return n;
}

size_t DoorLink::list(uint32_t nowMs, DoorInfo* out) const {
  size_t n = 0;
  for (uint8_t id = 1; id <= WD_MAX_NODE_ID; ++id) {
    for (const Entry& e : table_) {
      // Listed once its first STATUS arrived: `blocked` is then a real reading (the contract
      // and parseHubLine require a boolean; null would make the server drop the whole line).
      if (!e.used || e.id != id || !e.hasBlocked) continue;
      DoorInfo& d = out[n++];
      d.id = e.id;
      d.ageMs = nowMs - e.lastHeard;
      d.hasBlocked = e.hasBlocked;
      d.blocked = e.blocked;
    }
  }
  return n;
}

}  // namespace hub
