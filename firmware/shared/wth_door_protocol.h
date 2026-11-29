// WTH door-sensor ESP-NOW wire protocol. Shared by the door node (firmware/door-node) and
// the hub (firmware/hub-s3). Plain C99, no dependencies; same style as
// firmware/shared/radar_protocol.h, which this header neither modifies nor includes.
//
// All multi-byte fields are little-endian (native on every ESP32). Every frame starts with
// wd_header_t and must have exactly the size of its type, or it is dropped.
//
// ---- Assignment: mirrors the radar node's office survey ----
//  1. The hub broadcasts DISCOVER flags=WD_FLAG_PROBE, node_id=0, at least every 1.5 s.
//  2. A fresh node (id 0) answers by BROADCAST DISCOVER_REPLY flags=WD_FLAG_PROBE, node_id=0.
//     A node bound to this hub answers the probe with its own id. A node bound to another
//     hub ignores the probe (and every other frame from that hub).
//  3. Within WD_SURVEY_WINDOW_MS of the last probe it heard, the hub UNICASTS DISCOVER
//     flags=WD_FLAG_ASSIGN, node_id=1..8. The fresh node persists (hub MAC, channel, id),
//     pairs and answers by unicast DISCOVER_REPLY flags=0 with its new id.
//  4. A re-sent identical ASSIGN from the bound hub with the node's own id is a retry: it
//     re-pairs and is answered again. An ASSIGN with any other id to a bound node is ignored.
//  5. The hub sends a plain DISCOVER (flags=0, node_id=0) at least every
//     WD_MASTER_TIMEOUT_MS; a bound node accepts it only from its saved hub MAC, re-pairs
//     and answers by unicast. Without one for WD_MASTER_TIMEOUT_MS the node unpairs and
//     sweeps channels WD_FIRST_CHANNEL..WD_LAST_CHANNEL with WD_CHANNEL_DWELL_MS per
//     channel, returning to its saved channel every third hop. After a hub reboot (same
//     MAC) a bound node re-pairs on the plain DISCOVER and keeps its id.
//
// ---- Beyond pairing ----
//  STATUS   node -> hub, unicast, every WD_STATUS_EVERY_MS while paired.
//  CROSSING node -> hub, unicast. Sent at once, then repeated every WD_EVENT_RETRY_MS until
//           an ACK for the same (boot_id, event_seq) arrives or a newer crossing replaces it.
//  ACK      hub -> node, unicast, for every CROSSING received (duplicates included).
//  A door node reports CROSSINGS ONLY. Nothing in these frames says in or out.
//
// ---- Deliberate differences from the radar protocol, and why ----
//  - Own magic WD_PROTO_MAGIC (0xD7, not 0xA7): radar nodes and door nodes drop each other's
//    frames in their validate step, so both systems can share channel 1 and one hub.
//  - No booth mode, no short-tap identities, no PHYSICAL_BOOTH / BOOTH_SEARCH / PREVIEW
//    flags: one kind of door node, ids 1..8 only. Short BOOT taps do nothing.
//  - No sessions, users, IDENTIFY or OTA messages: a door sensor has no personal data and
//    its firmware is flashed by cable.
//  - No OFFICE_CHANNEL hint: the hub is fixed on WD_ESPNOW_CHANNEL.
//  - Crossing events carry a random per-boot boot_id plus event_seq, so the hub can tell a
//    retry (drop) from a new crossing after the node rebooted (count).
//  - No "station" fields: the hub is the only master role.
#ifndef WTH_DOOR_PROTOCOL_H
#define WTH_DOOR_PROTOCOL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
#define WD_STATIC_ASSERT(cond, msg) static_assert(cond, msg)
extern "C" {
#else
#define WD_STATIC_ASSERT(cond, msg) _Static_assert(cond, msg)
#endif

#define WD_PROTO_MAGIC        0xD7
#define WD_PROTO_VERSION      1
#define WD_ESPNOW_CHANNEL     1      // hub channel; nodes search WD_FIRST..WD_LAST_CHANNEL
#define WD_FIRST_CHANNEL      1
#define WD_LAST_CHANNEL       13
#define WD_CHANNEL_DWELL_MS   1500   // node search dwell per channel (as the radar node)
#define WD_MASTER_TIMEOUT_MS  30000  // node unpairs without a DISCOVER from its hub
#define WD_SURVEY_WINDOW_MS   15000  // fresh node accepts ASSIGN this long after a probe
#define WD_STATUS_EVERY_MS    1000
#define WD_EVENT_RETRY_MS     250
#define WD_MAX_NODE_ID        8      // door ids are 1..8; 0 = unassigned
#define WD_ESPNOW_MAX_LEN     250

#define WD_FLAG_PROBE   (1u << 1)  // broadcast survey; never creates a binding
#define WD_FLAG_ASSIGN  (1u << 3)  // unicast only: give a fresh node its id

enum wd_msg_type {
    WD_MSG_DISCOVER       = 0x01,  // hub -> broadcast (probe, plain) or unicast (assign)
    WD_MSG_DISCOVER_REPLY = 0x02,  // node -> hub (broadcast for a probe, else unicast)
    WD_MSG_STATUS         = 0x20,  // node -> hub
    WD_MSG_CROSSING       = 0x21,  // node -> hub
    WD_MSG_ACK            = 0x22,  // hub -> node
};

enum wd_role { WD_ROLE_NODE = 1, WD_ROLE_HUB = 2 };

typedef struct __attribute__((packed)) {
    uint8_t  magic;    // WD_PROTO_MAGIC
    uint8_t  version;  // WD_PROTO_VERSION
    uint8_t  type;     // enum wd_msg_type
    uint8_t  flags;    // WD_FLAG_*; zero unless specified by the message type
    uint32_t seq;      // sender-side monotonic (an ASSIGN retry repeats its seq)
} wd_header_t;

typedef struct __attribute__((packed)) {
    wd_header_t hdr;
    uint8_t role;      // enum wd_role (sender)
    uint8_t node_id;   // probe/plain: 0; assign: 1..8; reply: node's id (0 if fresh)
    uint8_t fw_major;
    uint8_t fw_minor;
    uint8_t max_nodes; // hub: WD_MAX_NODE_ID; node: 1
    uint8_t reserved[3];
} wd_discover_t;       // DISCOVER and DISCOVER_REPLY

typedef struct __attribute__((packed)) {
    wd_header_t hdr;
    uint8_t  node_id;
    uint8_t  blocked;   // 1 while something is in front of the sensor (debounced)
    uint8_t  fw_major;
    uint8_t  fw_minor;
    uint32_t boot_id;   // random per node boot
    uint32_t uptime_ms;
    uint32_t crossings; // since this node booted
} wd_status_t;

typedef struct __attribute__((packed)) {
    wd_header_t hdr;
    uint8_t  node_id;
    uint8_t  reserved[3];
    uint32_t boot_id;
    uint32_t event_seq; // 1, 2, 3 ... per boot; a retry repeats it
    uint32_t crossings; // running count including this crossing
} wd_crossing_t;

typedef struct __attribute__((packed)) {
    wd_header_t hdr;
    uint8_t  node_id;
    uint8_t  reserved[3];
    uint32_t boot_id;   // echoed from the CROSSING
    uint32_t event_seq; // echoed from the CROSSING
} wd_ack_t;

WD_STATIC_ASSERT(sizeof(wd_header_t) == 8, "header size");
WD_STATIC_ASSERT(sizeof(wd_discover_t) == 16, "discover size");
WD_STATIC_ASSERT(sizeof(wd_status_t) == 24, "status size");
WD_STATIC_ASSERT(sizeof(wd_crossing_t) == 24, "crossing size");
WD_STATIC_ASSERT(sizeof(wd_ack_t) == 20, "ack size");
WD_STATIC_ASSERT(sizeof(wd_status_t) <= WD_ESPNOW_MAX_LEN, "fits ESP-NOW frame");

#define WD_MAX_FRAME_LEN 24  // largest frame above

static inline void wd_header_init(wd_header_t *h, uint8_t type, uint32_t seq)
{
    h->magic = WD_PROTO_MAGIC;
    h->version = WD_PROTO_VERSION;
    h->type = type;
    h->flags = 0;
    h->seq = seq;
}

// Expected on-wire size for a message type, or 0 if unknown.
static inline size_t wd_msg_size(uint8_t type)
{
    switch (type) {
    case WD_MSG_DISCOVER:
    case WD_MSG_DISCOVER_REPLY: return sizeof(wd_discover_t);
    case WD_MSG_STATUS:         return sizeof(wd_status_t);
    case WD_MSG_CROSSING:       return sizeof(wd_crossing_t);
    case WD_MSG_ACK:            return sizeof(wd_ack_t);
    default:                    return 0;
    }
}

// Diagnostic only: right magic, other version.
static inline bool wd_msg_version_mismatch(const void *buf, size_t len)
{
    if (buf == NULL || len < sizeof(wd_header_t)) return false;
    const wd_header_t *h = (const wd_header_t *)buf;
    return h->magic == WD_PROTO_MAGIC && h->version != WD_PROTO_VERSION;
}

// Validate a received frame. Returns the message type, or -1 if it must be dropped.
static inline int wd_msg_validate(const void *buf, size_t len)
{
    if (buf == NULL || len < sizeof(wd_header_t)) return -1;
    const wd_header_t *h = (const wd_header_t *)buf;
    if (h->magic != WD_PROTO_MAGIC || h->version != WD_PROTO_VERSION) return -1;
    size_t want = wd_msg_size(h->type);
    if (want == 0 || len != want) return -1;
    return h->type;
}

static inline bool wd_valid_node_id(uint8_t id) { return id >= 1 && id <= WD_MAX_NODE_ID; }

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // WTH_DOOR_PROTOCOL_H
