// Door node: an IR obstacle sensor on an ESP32-S3, reporting doorway CROSSINGS (never in or
// out) to the hub over ESP-NOW (firmware/shared/wth_door_protocol.h).
// Decisions live in src/core (pure, host-tested); this file only moves bytes and pins.
#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_random.h>
#include <esp_wifi.h>
#include <stdarg.h>
#include <string.h>

#include "core/crossing_detector.h"
#include "core/node_controls.h"
#include "core/node_link.h"
#include "door_config.h"

namespace {

using namespace door;

// ---------- logging: native USB CDC and, when present, UART0 (bridge port) ----------
void logf(const char* fmt, ...) __attribute__((format(printf, 1, 2)));
void logf(const char* fmt, ...) {
  char line[192];
  va_list args;
  va_start(args, fmt);
  vsnprintf(line, sizeof line, fmt, args);
  va_end(args);
  Serial.println(line);
#if ARDUINO_USB_CDC_ON_BOOT
  Serial0.println(line);
#endif
}

// ---------- binding in NVS ----------
struct __attribute__((packed)) BindingRecord {
  uint32_t magic;
  uint8_t nodeId;
  uint8_t channel;
  uint8_t master[6];
};
static_assert(sizeof(BindingRecord) == 12, "binding record layout");
constexpr uint32_t kBindingMagic = 0x57444231;  // "WDB1"
constexpr const char* kNvsNamespace = "wthdoor";
constexpr const char* kNvsKey = "binding";

class NvsStore : public BindingStore {
 public:
  bool save(const DoorBinding& b) override {
    BindingRecord r{kBindingMagic, b.nodeId, b.channel, {}};
    memcpy(r.master, b.master, 6);
    Preferences p;
    if (!p.begin(kNvsNamespace, false)) return false;
    BindingRecord back{};
    const bool ok = p.putBytes(kNvsKey, &r, sizeof r) == sizeof r &&
                    p.getBytes(kNvsKey, &back, sizeof back) == sizeof back && memcmp(&r, &back, sizeof r) == 0;
    p.end();
    return ok;
  }
  bool clear() override {
    Preferences p;
    if (!p.begin(kNvsNamespace, false)) return false;
    if (p.isKey(kNvsKey)) p.remove(kNvsKey);
    const bool gone = !p.isKey(kNvsKey);
    p.end();
    return gone;
  }
  DoorBinding load() {
    DoorBinding b;
    Preferences p;
    if (!p.begin(kNvsNamespace, true)) return b;  // namespace not created yet: fresh
    BindingRecord r{};
    const size_t got = p.isKey(kNvsKey) ? p.getBytes(kNvsKey, &r, sizeof r) : 0;
    p.end();
    if (got != sizeof r || r.magic != kBindingMagic || !wd_valid_node_id(r.nodeId)) return b;
    b.bound = true;
    b.nodeId = r.nodeId;
    b.channel = r.channel;
    memcpy(b.master, r.master, 6);
    return b;
  }
};

NvsStore gStore;
NodeLink* gLink = nullptr;  // constructed in setup() once the boot id is known
CrossingDetector gDetector;
HoldDetector gHold;
UnbindParser gParser;
UnbindParser gParser0;

// ---------- radio ----------
struct RxSlot {
  uint8_t mac[6];
  bool unicast;
  uint8_t channel;
  uint16_t len;  // true length; only the first 32 bytes are kept (largest frame is 24)
  uint8_t data[32];
};
RxSlot gRx[doorcfg::kRadioQueueSlots];
unsigned gRxHead = 0, gRxTail = 0, gRxCount = 0;
uint32_t gRxOverflow = 0;
portMUX_TYPE gRxMux = portMUX_INITIALIZER_UNLOCKED;
bool gRadioReady = false;
uint32_t gLastRadioInit = 0;
uint8_t gRadioChannel = 0;
uint32_t gSendErrors = 0;

void onReceive(const esp_now_recv_info_t* info, const uint8_t* data, int len) {
  if (!info || !info->src_addr || !data || len <= 0) return;
  portENTER_CRITICAL(&gRxMux);
  if (gRxCount == doorcfg::kRadioQueueSlots) {
    ++gRxOverflow;
  } else {
    RxSlot& s = gRx[gRxTail];
    memcpy(s.mac, info->src_addr, 6);
    s.unicast = info->des_addr && !(info->des_addr[0] & 0x01);
    s.channel = info->rx_ctrl ? info->rx_ctrl->channel : 0;
    s.len = static_cast<uint16_t>(len);
    memcpy(s.data, data, static_cast<size_t>(len) < sizeof s.data ? static_cast<size_t>(len) : sizeof s.data);
    gRxTail = (gRxTail + 1) % doorcfg::kRadioQueueSlots;
    ++gRxCount;
  }
  portEXIT_CRITICAL(&gRxMux);
}

bool ensurePeer(const uint8_t* mac) {
  if (esp_now_is_peer_exist(mac)) return true;
  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, mac, 6);
  peer.channel = 0;  // follow the radio as it searches, then locks to the hub
  peer.ifidx = WIFI_IF_STA;
  peer.encrypt = false;
  return esp_now_add_peer(&peer) == ESP_OK;
}

void send(const NodeOut& o) {
  if (!o.broadcast && !ensurePeer(o.dest)) {
    ++gSendErrors;
    return;
  }
  if (esp_now_send(o.dest, o.data, o.len) != ESP_OK) ++gSendErrors;
}

bool initRadio(uint8_t channel) {
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_ps(WIFI_PS_NONE);
  wifi_country_t country{};  // channels 1..13 (SG)
  memcpy(country.cc, "SG", 2);
  country.schan = WD_FIRST_CHANNEL;
  country.nchan = WD_LAST_CHANNEL;
  country.policy = WIFI_COUNTRY_POLICY_MANUAL;
  if (esp_wifi_set_country(&country) != ESP_OK) return false;
  if (esp_wifi_set_channel(channel, WIFI_SECOND_CHAN_NONE) != ESP_OK) return false;
  if (esp_now_init() != ESP_OK) return false;
  if (esp_now_register_recv_cb(onReceive) != ESP_OK) {
    esp_now_deinit();
    return false;
  }
  static const uint8_t broadcast[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
  if (!ensurePeer(broadcast)) {
    esp_now_deinit();
    return false;
  }
  gRadioChannel = channel;
  return true;
}

void pumpRadio(uint32_t now) {
  for (unsigned i = 0; i < doorcfg::kRadioQueueSlots; ++i) {
    RxSlot s;
    portENTER_CRITICAL(&gRxMux);
    const bool available = gRxCount != 0;
    if (available) {
      s = gRx[gRxHead];
      gRxHead = (gRxHead + 1) % doorcfg::kRadioQueueSlots;
      --gRxCount;
    }
    portEXIT_CRITICAL(&gRxMux);
    if (!available) break;
    NodeOut out;
    if (gLink->onFrame(s.mac, s.unicast, s.channel, s.data, s.len, now, &out)) send(out);
  }
}

// ---------- state reporting ----------
bool gWasPaired = false;
bool gWasBound = false;

void macText(const uint8_t* m, char* out) {
  snprintf(out, 18, "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
}

void reportChanges() {
  char mac[18];
  if (gLink->bound() != gWasBound) {
    gWasBound = gLink->bound();
    macText(gLink->masterMac(), mac);
    if (gWasBound) logf("door: ASSIGNED id %u by hub %s on channel %u (saved)", gLink->nodeId(), mac, gLink->channel());
    else logf("door: binding cleared; fresh, waiting for a hub probe");
  }
  if (gLink->paired() != gWasPaired) {
    gWasPaired = gLink->paired();
    macText(gLink->masterMac(), mac);
    if (gWasPaired) logf("door: paired id %u hub %s channel %u", gLink->nodeId(), mac, gLink->channel());
    else logf("door: hub silent %u ms, searching channels %u..%u", WD_MASTER_TIMEOUT_MS, WD_FIRST_CHANNEL, WD_LAST_CHANNEL);
  }
}

void doUnbind(const char* how) {
  if (gLink->unbind()) logf("door: UNBOUND by %s", how);
  else logf("door: unbind by %s NOT confirmed (flash); try again", how);
}

void pollControls(uint32_t now) {
  if (doorcfg::kBootPin >= 0 && gHold.update(digitalRead(doorcfg::kBootPin) == LOW, now)) doUnbind("6 s BOOT hold");
  for (int i = 0; i < 64 && Serial.available(); ++i)
    if (gParser.feed(static_cast<char>(Serial.read()), gLink->nodeId())) doUnbind("serial UNBIND");
#if ARDUINO_USB_CDC_ON_BOOT
  for (int i = 0; i < 64 && Serial0.available(); ++i)
    if (gParser0.feed(static_cast<char>(Serial0.read()), gLink->nodeId())) doUnbind("serial UNBIND");
#endif
}

void updateLed(uint32_t now) {
  if (doorcfg::kLedPin < 0) return;
  const bool on = gDetector.blocked() || (!gLink->paired() && (now / 500) % 2 == 0);
  digitalWrite(doorcfg::kLedPin, on ? HIGH : LOW);
}

uint32_t gLastDiag = 0;

}  // namespace

void setup() {
  Serial.begin(doorcfg::kSerialBaud);
#if ARDUINO_USB_CDC_ON_BOOT && ARDUINO_USB_MODE
  Serial.setTxTimeoutMs(0);  // never stall the sensor loop on a host that is not reading
#endif
#if ARDUINO_USB_CDC_ON_BOOT
  Serial0.begin(doorcfg::kSerialBaud);
#endif
  delay(200);
  pinMode(doorcfg::kSensorPin, INPUT_PULLUP);
  if (doorcfg::kBootPin >= 0) pinMode(doorcfg::kBootPin, INPUT_PULLUP);
  if (doorcfg::kLedPin >= 0) pinMode(doorcfg::kLedPin, OUTPUT);

  static NodeLink link(gStore, esp_random());
  gLink = &link;
  const DoorBinding loaded = gStore.load();
  gLink->begin(loaded, millis());
  gWasBound = gLink->bound();

  gLastRadioInit = millis();
  gRadioReady = initRadio(gLink->channel());
  char mac[18];
  macText(gLink->masterMac(), mac);
  logf("door-node fw %s env %s protocol v%u magic 0x%02X boot_id %08lX", DOOR_FW_VERSION, DOOR_BUILD_ENV,
       WD_PROTO_VERSION, WD_PROTO_MAGIC, static_cast<unsigned long>(gLink->bootId()));
  logf("door: MAC %s id %u binding %s hub %s channel %u radio %s", WiFi.macAddress().c_str(), gLink->nodeId(),
       gLink->bound() ? "saved" : "none (fresh)", gLink->bound() ? mac : "-", gLink->channel(),
       gRadioReady ? "ready" : "INIT FAILED (retrying)");
  logf("door: sensor GPIO%d active-%s, unbind %s, LED %d", doorcfg::kSensorPin,
       doorcfg::kSensorActiveLow ? "low" : "high",
       doorcfg::kBootPin >= 0 ? "hold BOOT 6 s or UNBIND <id>" : "UNBIND <id> only", doorcfg::kLedPin);
}

void loop() {
  const uint32_t now = millis();
  const bool level = digitalRead(doorcfg::kSensorPin) == HIGH;
  const bool active = doorcfg::kSensorActiveLow ? !level : level;
  if (gDetector.update(active, now)) {
    gLink->onCrossing(gDetector.crossings(), now);
    logf("door: CROSSING n=%lu seq=%lu paired=%d", static_cast<unsigned long>(gDetector.crossings()),
         static_cast<unsigned long>(gLink->eventSeq()), gLink->paired() ? 1 : 0);
  }

  if (!gRadioReady && now - gLastRadioInit >= doorcfg::kRadioRetryMs) {
    gLastRadioInit = now;
    esp_now_deinit();
    gRadioReady = initRadio(gLink->channel());
  }
  if (gRadioReady) {
    pumpRadio(now);
    NodeOut outs[NodeLink::kMaxOut];
    const size_t n = gLink->tick(now, gDetector.blocked(), gDetector.crossings(), outs);
    for (size_t i = 0; i < n; ++i) send(outs[i]);
    if (gLink->channel() != gRadioChannel &&
        esp_wifi_set_channel(gLink->channel(), WIFI_SECOND_CHAN_NONE) == ESP_OK)
      gRadioChannel = gLink->channel();
  }
  pollControls(now);
  reportChanges();
  updateLed(now);
  if (now - gLastDiag >= 10000) {
    gLastDiag = now;
    logf("door: diag blocked=%d stuck=%d crossings=%lu short=%lu merged=%lu stuck_eps=%lu pending=%d acks=%lu "
         "invalid=%lu other_hub=%lu store_fail=%lu rx_overflow=%lu send_err=%lu ch=%u",
         gDetector.blocked() ? 1 : 0, gDetector.stuck() ? 1 : 0, static_cast<unsigned long>(gDetector.crossings()),
         static_cast<unsigned long>(gDetector.rejectedShort), static_cast<unsigned long>(gDetector.mergedPulses),
         static_cast<unsigned long>(gDetector.stuckEpisodes), gLink->eventPending() ? 1 : 0,
         static_cast<unsigned long>(gLink->acks), static_cast<unsigned long>(gLink->droppedInvalid),
         static_cast<unsigned long>(gLink->ignoredOtherMaster), static_cast<unsigned long>(gLink->storeFailures),
         static_cast<unsigned long>(gRxOverflow), static_cast<unsigned long>(gSendErrors), gLink->channel());
  }
  delay(1);
}
