// Radar node ESP-NOW wire protocol. Single source of truth shared by the C6 radar node
// and the hub. Plain C99, no dependencies.
//
// All multi-byte fields are little-endian (native on both ESP32 targets). Every message
// starts with wp_header_t. Values that can be unknown use WP_INVALID_U16 rather than
// being masked out, so each field carries its own validity.
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

// Included from C (ESP-IDF display) and C++ (Arduino node): keep it strictly language-neutral.
#ifdef __cplusplus
#define WP_STATIC_ASSERT(cond, msg) static_assert(cond, msg)
extern "C" {
#else
#define WP_STATIC_ASSERT(cond, msg) _Static_assert(cond, msg)
#endif

#define WP_PROTO_MAGIC    0xA7
#define WP_PROTO_VERSION  4
#define WP_ESPNOW_CHANNEL 1      // initial channel; slaves search the configured country range
#define WP_NAME_LEN       20
#define WP_NODE_COUNT     10
#define WP_PROFILE_COUNT  8
#define WP_IDENTIFY_SECONDS 5
#define WP_FLAG_ENROLL    (1u << 0) // explicit targeted DISCOVER enrollment, never ordinary discovery
// An office probe and its offer do not create a binding. New peers are enrolled
// by unicast only after someone confirms the detected physical node on screen.
#define WP_FLAG_OFFICE_PROBE (1u << 1)
// A bound office display can announce its intended AP channel in discover.reserved
// immediately before joining. Nodes recover by normal search if the hint fails.
#define WP_FLAG_OFFICE_CHANNEL (1u << 2)
// Unicast only. A fresh radar adopts this desk number when its surveyed MAC is confirmed.
#define WP_FLAG_ASSIGN_DESK (1u << 3)
// Rebooted booth reply carries its last durable display command in hdr.seq until a fresh END.
#define WP_FLAG_BOOTH_REBOOT (1u << 4)
// An empty booth display invites only a unit physically staged for that booth.
#define WP_FLAG_PHYSICAL_BOOTH (1u << 5)
// Touchscreen booth installation. Search offers echo a nonzero installation
// window in hdr.seq. Preview and assignment are addressed to a single MAC.
#define WP_FLAG_BOOTH_SEARCH (1u << 6)
#define WP_FLAG_ASSIGN_BOOTH (1u << 7)
#define WP_FLAG_BOOTH_PREVIEW (WP_FLAG_BOOTH_SEARCH | WP_FLAG_ASSIGN_BOOTH)
#define WP_INVALID_U16    0xFFFF
#define WP_INVALID_U8     0xFF
#define WP_ESPNOW_MAX_LEN 250

enum wp_msg_type {
    WP_MSG_DISCOVER       = 0x01,  // display -> broadcast
    WP_MSG_DISCOVER_REPLY = 0x02,  // node -> display (unicast)
    WP_MSG_SESSION_START  = 0x10,  // display -> node, retried until ACK
    WP_MSG_SESSION_END    = 0x11,  // display -> node, retried until ACK
    WP_MSG_ACK            = 0x12,  // node -> display
    WP_MSG_IDENTIFY       = 0x13,  // display -> paired node, identify LED for exactly five seconds
    WP_MSG_TELEMETRY      = 0x20,  // node -> display, fire-and-forget at 4-10 Hz
    // Firmware update, display -> node over ESP-NOW. Firmware that predates these types
    // drops them (wp_msg_size returns 0), so mixed fleets keep working.
    WP_MSG_OTA_OFFER      = 0x30,  // display -> node (unicast): signed release manifest
    WP_MSG_OTA_REQUEST    = 0x31,  // node -> display: send `count` chunks from `offset`
    WP_MSG_OTA_DATA       = 0x32,  // display -> node: one chunk
    WP_MSG_OTA_STATUS     = 0x33,  // node -> display: accepted/refused/progress/verified/failed
};

// The node pulls the image: it asks for a window of chunks and asks again for whatever
// did not arrive, so the display keeps no per-transfer state beyond the staged image.
#define WP_OTA_MANIFEST_LEN 128  // signed manifest, layout in shared/wp_release.h
#define WP_OTA_CHUNK_LEN    200  // image bytes per DATA frame; offsets are multiples of this
#define WP_OTA_WINDOW_MAX   8    // most chunks one REQUEST may ask for

enum wp_ota_state {
    WP_OTA_ACCEPTED = 1,  // manifest verified, transfer starting
    WP_OTA_REFUSED  = 2,  // nothing written; see reason
    WP_OTA_PROGRESS = 3,  // offset = contiguous bytes written so far
    WP_OTA_VERIFIED = 4,  // image hash matched; node restarts into it
    WP_OTA_FAILED   = 5,  // transfer abandoned; see reason
};

enum wp_ota_reason {
    WP_OTA_REASON_NONE         = 0,
    WP_OTA_REASON_BUSY         = 1,  // desk occupied or booth session active
    WP_OTA_REASON_SIGNATURE    = 2,
    WP_OTA_REASON_NOT_NEWER    = 3,
    WP_OTA_REASON_WRONG_TARGET = 4,
    WP_OTA_REASON_SIZE         = 5,
    WP_OTA_REASON_FLASH        = 6,  // erase or write failed
    WP_OTA_REASON_HASH         = 7,  // written image does not match the manifest
    WP_OTA_REASON_TIMEOUT      = 8,  // display stopped answering
};

enum wp_role { WP_ROLE_NODE = 1, WP_ROLE_DISPLAY = 2 };

// A station is either the eight-seat office gateway or one of the two single-node booths.
// The compact numeric station id is only used on ESP-NOW; the cloud gateway maps it to
// "office-master", "booth-1", or "booth-2" at compile time.
enum wp_station_mode { WP_MODE_OFFICE = 1, WP_MODE_BOOTH = 2 };
enum wp_station_id {
    WP_STATION_OFFICE  = 1,
    WP_STATION_BOOTH_1 = 2,
    WP_STATION_BOOTH_2 = 3,
};

static inline uint8_t wp_node_station_id(uint8_t node_id)
{
    if (node_id >= 1 && node_id <= 8) return WP_STATION_OFFICE;
    if (node_id == 9) return WP_STATION_BOOTH_1;
    if (node_id == 10) return WP_STATION_BOOTH_2;
    return 0;
}

static inline uint8_t wp_node_station_mode(uint8_t node_id)
{
    return node_id >= 1 && node_id <= 8 ? WP_MODE_OFFICE :
           node_id == 9 || node_id == 10 ? WP_MODE_BOOTH : 0;
}

enum wp_session_end_reason {
    WP_END_USER = 0,          // operator tapped End
    WP_END_VACANT_TIMEOUT = 1,
    WP_END_LINK_LOST = 2,
};

enum wp_ack_status { WP_ACK_OK = 0, WP_ACK_BUSY = 1, WP_ACK_REJECTED = 2 };

// wp_telemetry_t.state bits
#define WP_STATE_PRESENT      (1u << 0)  // presence gate open
#define WP_STATE_SESSION      (1u << 1)  // a session is active on the node
#define WP_STATE_VITALS_FRESH (1u << 2)  // heart AND breath fresh
#define WP_STATE_RANGE_OK     (1u << 3)  // distance within vitals window
#define WP_STATE_HOLDING      (1u << 4)  // gate dropped mid-session: values are last-good
#define WP_STATE_OCCUPANCY_KNOWN (1u << 5) // false PRESENT is confirmed vacancy, not missing evidence

typedef struct __attribute__((packed)) {
    uint8_t  magic;    // WP_PROTO_MAGIC
    uint8_t  version;  // WP_PROTO_VERSION
    uint8_t  type;     // enum wp_msg_type
    uint8_t  flags;    // WP_FLAG_*; zero unless specified by message type
    uint32_t seq;      // sender-side monotonic
} wp_header_t;

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint8_t role;      // enum wp_role (sender)
    uint8_t station_mode; // enum wp_station_mode
    uint8_t station_id;   // enum wp_station_id
    uint8_t node_id;      // global node: 1..10; display discovery: 0, or targeted enrollment ID
    uint8_t fw_major;
    uint8_t fw_minor;
    uint8_t max_nodes;    // display capacity; node replies with 1
    uint8_t reserved;
} wp_discover_t;       // used for both DISCOVER and DISCOVER_REPLY

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint8_t  user_id;                  // profile slot 1..8; 0 is "no user"
    char     display_name[WP_NAME_LEN];// NUL-padded, not necessarily NUL-terminated
    uint32_t started_at_ms;            // display uptime at selection
    uint32_t assignment_revision;      // nonzero roster assignment revision selected by booth
} wp_session_start_t;

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint8_t user_id;
    uint8_t reason;    // enum wp_session_end_reason
} wp_session_end_t;

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint32_t acked_seq;
    uint8_t  status;   // enum wp_ack_status
    uint8_t  user_id;  // node's current session user, 0 = none
    uint8_t  node_id;  // physical global node ID 1..10
    uint32_t nonce;    // IDENTIFY nonce echoed; zero for session commands
} wp_ack_t;

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint8_t node_id;    // exact physical node expected to identify
    uint8_t duration_s; // must equal WP_IDENTIFY_SECONDS
    uint32_t nonce;     // nonzero challenge echoed with hdr.seq in ACK
} wp_identify_t;

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint8_t  station_mode; // enum wp_station_mode
    uint8_t  station_id;   // enum wp_station_id
    uint8_t  node_id;      // physical global source, 1..10
    uint8_t  user_id;       // 0 when no session
    uint8_t  state;         // WP_STATE_* bits
    uint16_t heart_cbpm;    // centi-bpm, WP_INVALID_U16 if unknown
    uint16_t breath_crpm;   // centi-rpm, WP_INVALID_U16 if unknown
    uint16_t distance_mm;   // WP_INVALID_U16 if unknown
    int16_t  target_x_mm;   // tracked target; only meaningful if target_count > 0
    int16_t  target_y_mm;
    uint16_t motion_cms;    // cm/s
    uint8_t  target_count;
    uint8_t  cloud_count;
    uint32_t uptime_ms;
    uint32_t radar_frames;
    uint32_t occupancy_s;   // continuous confirmed occupancy for this node
    uint8_t  stress;        // 0..100 stress index, WP_INVALID_U8 if unknown (provisional model, see node)
    uint32_t assignment_revision; // booth selected revision; zero when no booth selection/office
} wp_telemetry_t;

// REQUEST, DATA and STATUS carry image_tag (see wp_ota_image_tag) so frames left over
// from another release or an earlier attempt are never mixed into a transfer.
typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint8_t manifest[WP_OTA_MANIFEST_LEN];
} wp_ota_offer_t;

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint32_t image_tag;
    uint32_t offset;    // first byte wanted; a multiple of WP_OTA_CHUNK_LEN
    uint8_t  count;     // chunks wanted, 1..WP_OTA_WINDOW_MAX
} wp_ota_request_t;

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint32_t image_tag;
    uint32_t offset;
    uint8_t  len;       // valid bytes in data: WP_OTA_CHUNK_LEN except for the last chunk
    uint8_t  data[WP_OTA_CHUNK_LEN];  // zero-padded past len
} wp_ota_data_t;

typedef struct __attribute__((packed)) {
    wp_header_t hdr;
    uint32_t image_tag;
    uint32_t offset;    // contiguous bytes written
    uint8_t  state;     // enum wp_ota_state
    uint8_t  reason;    // enum wp_ota_reason
    uint8_t  node_id;   // physical global node ID 1..10
} wp_ota_status_t;

WP_STATIC_ASSERT(sizeof(wp_header_t) == 8, "header size");
WP_STATIC_ASSERT(sizeof(wp_discover_t) == 16, "discover size");
WP_STATIC_ASSERT(sizeof(wp_session_start_t) == 37, "session_start size");
WP_STATIC_ASSERT(sizeof(wp_session_end_t) == 10, "session_end size");
WP_STATIC_ASSERT(sizeof(wp_ack_t) == 19, "ack size");
WP_STATIC_ASSERT(sizeof(wp_identify_t) == 14, "identify size");
WP_STATIC_ASSERT(sizeof(wp_telemetry_t) == 44, "telemetry size");
WP_STATIC_ASSERT(sizeof(wp_session_start_t) <= WP_ESPNOW_MAX_LEN, "fits ESP-NOW frame");
WP_STATIC_ASSERT(sizeof(wp_ota_offer_t) == 136, "ota offer size");
WP_STATIC_ASSERT(sizeof(wp_ota_request_t) == 17, "ota request size");
WP_STATIC_ASSERT(sizeof(wp_ota_data_t) == 217, "ota data size");
WP_STATIC_ASSERT(sizeof(wp_ota_status_t) == 19, "ota status size");
WP_STATIC_ASSERT(sizeof(wp_ota_data_t) <= WP_ESPNOW_MAX_LEN, "ota data fits ESP-NOW frame");
WP_STATIC_ASSERT(WP_OTA_CHUNK_LEN <= 255, "chunk length fits wp_ota_data_t.len");

static inline void wp_header_init(wp_header_t *h, uint8_t type, uint32_t seq)
{
    h->magic = WP_PROTO_MAGIC;
    h->version = WP_PROTO_VERSION;
    h->type = type;
    h->flags = 0;
    h->seq = seq;
}

// Expected on-wire size for a message type, or 0 if unknown.
static inline size_t wp_msg_size(uint8_t type)
{
    switch (type) {
    case WP_MSG_DISCOVER:
    case WP_MSG_DISCOVER_REPLY: return sizeof(wp_discover_t);
    case WP_MSG_SESSION_START:  return sizeof(wp_session_start_t);
    case WP_MSG_SESSION_END:    return sizeof(wp_session_end_t);
    case WP_MSG_ACK:            return sizeof(wp_ack_t);
    case WP_MSG_IDENTIFY:       return sizeof(wp_identify_t);
    case WP_MSG_TELEMETRY:      return sizeof(wp_telemetry_t);
    case WP_MSG_OTA_OFFER:      return sizeof(wp_ota_offer_t);
    case WP_MSG_OTA_REQUEST:    return sizeof(wp_ota_request_t);
    case WP_MSG_OTA_DATA:       return sizeof(wp_ota_data_t);
    case WP_MSG_OTA_STATUS:     return sizeof(wp_ota_status_t);
    default:                    return 0;
    }
}

// A diagnostic only: reject mismatched versions without interpreting their body.
static inline bool wp_msg_version_mismatch(const void *buf, size_t len)
{
    if (buf == NULL || len < sizeof(wp_header_t)) return false;
    const wp_header_t *h = (const wp_header_t *)buf;
    return h->magic == WP_PROTO_MAGIC && h->version != WP_PROTO_VERSION;
}

// Validate a received frame. Returns the message type, or -1 if it should be dropped.
static inline int wp_msg_validate(const void *buf, size_t len)
{
    if (buf == NULL || len < sizeof(wp_header_t)) return -1;
    const wp_header_t *h = (const wp_header_t *)buf;
    if (h->magic != WP_PROTO_MAGIC || h->version != WP_PROTO_VERSION) return -1;
    size_t want = wp_msg_size(h->type);
    if (want == 0 || len != want) return -1;
    return h->type;
}

// Identifies one release image on the wire: the first four bytes of its SHA-256.
static inline uint32_t wp_ota_image_tag(const uint8_t sha256[32])
{
    return (uint32_t)sha256[0] | ((uint32_t)sha256[1] << 8) |
           ((uint32_t)sha256[2] << 16) | ((uint32_t)sha256[3] << 24);
}

static inline uint32_t wp_ota_chunk_count(uint32_t image_size)
{
    return image_size / WP_OTA_CHUNK_LEN + (image_size % WP_OTA_CHUNK_LEN ? 1u : 0u);
}

// Image bytes carried by the chunk at `offset`, or 0 if no chunk starts there.
static inline uint8_t wp_ota_chunk_len(uint32_t image_size, uint32_t offset)
{
    if (offset >= image_size || offset % WP_OTA_CHUNK_LEN != 0) return 0;
    uint32_t left = image_size - offset;
    return (uint8_t)(left < WP_OTA_CHUNK_LEN ? left : WP_OTA_CHUNK_LEN);
}

// Fixed-point helpers. Out-of-range or non-finite values encode as invalid.
static inline uint16_t wp_encode_u16(float value, float scale)
{
    if (!(value == value) || value < 0.0f) return WP_INVALID_U16;  // NaN or negative
    float scaled = value * scale + 0.5f;
    if (scaled >= (float)WP_INVALID_U16) return WP_INVALID_U16;
    return (uint16_t)scaled;
}

static inline bool wp_decode_u16(uint16_t raw, float scale, float *out)
{
    if (raw == WP_INVALID_U16) return false;
    *out = (float)raw / scale;
    return true;
}

#define WP_SCALE_CENTI 100.0f  // bpm/rpm <-> centi units
#define WP_SCALE_MM    1000.0f // metres <-> mm

#ifdef __cplusplus
}  // extern "C"
#endif
