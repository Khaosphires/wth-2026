// ESP32-S3 hub: YDLIDAR X3 on UART1 + ESP-NOW master of one radar node,
// JSON lines to the laptop (docs/contract.md section A). Lines starting with '#' are
// human-readable diagnostics that the server ignores.
//
// All decisions live in src/core (pure C++, host-tested). This file only moves bytes:
// UART -> decoder, radio callback -> queue -> state machine -> esp_now_send,
// formatted lines -> output queue -> Serial, never blocking the LiDAR UART.
#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <stdarg.h>
#include <string.h>

#include "core/baud_probe.h"
#include "core/door_link.h"
#include "core/json_out.h"
#include "core/out_queue.h"
#include "core/radar_link.h"
#include "core/scan_assembler.h"
#include "core/x3_decoder.h"
#include "hub_config.h"
#if HUB_LIDAR_USB
#include "usb_lidar.h"
#endif
#if HUB_CLOUD
#include "cloud_upload.h"
#endif
#if HUB_NET
#if !__has_include("secrets.h")
#error "HUB_NET build: src/secrets.h is missing. Copy src/secrets.example.h to src/secrets.h and type the hotspot name and password into it (README, 'Wireless link to the laptop')."
#else
#include "secrets.h"
#endif
#if !defined(HUB_WIFI_SSID) || !defined(HUB_WIFI_PASS)
#error "src/secrets.h must define HUB_WIFI_SSID and HUB_WIFI_PASS (see src/secrets.example.h)"
#endif
// PlatformIO's default library finder (lib_ldf_mode = chain) does not evaluate #if, so plain
// includes of these two would link ESPmDNS and Preferences into every other build as well. The
// wifi env lists them in lib_deps instead; the finder does not see computed includes.
#define HUB_NET_MDNS_HEADER <ESPmDNS.h>
#define HUB_NET_PREFS_HEADER <Preferences.h>
#include HUB_NET_MDNS_HEADER
#include HUB_NET_PREFS_HEADER
#include <errno.h>
#include <fcntl.h>
#include <lwip/sockets.h>

#include <atomic>

#include "core/net_link.h"
#endif

namespace {

using namespace hub;

// ---------- output ----------
OutQueue<16384> gOut;           // ~4.5 scan lines of slack
char gScanLine[kScanLineMax];   // fixed buffers: no heap churn per line
char gSmallLine[kSmallLineMax];

#if HUB_NET
// Second copy of every line for the one TCP client. Filled only while a client is connected;
// emptied when a new client connects so it starts on a line boundary.
OutQueue<32768> gNetOut;
int gNetClient = -1;
#endif

void emit(const char* line, size_t len) {
  if (len) gOut.push(line, len);
#if HUB_NET
  if (len && gNetClient >= 0) gNetOut.push(line, len);  // copies: the format buffers are reused
#endif
#if HUB_CLOUD
  if (len) cloudTeeLine(line, len);  // copies status/radar/door lines; skips '#' and scan lines
#endif
}

void emitf(const char* fmt, ...) __attribute__((format(printf, 1, 2)));
void emitf(const char* fmt, ...) {
  va_list args;
  va_start(args, fmt);
  const int n = vsnprintf(gSmallLine, sizeof gSmallLine - 1, fmt, args);
  va_end(args);
  if (n <= 0) return;
  size_t len = static_cast<size_t>(n) < sizeof gSmallLine - 2 ? static_cast<size_t>(n) : sizeof gSmallLine - 2;
  gSmallLine[len++] = '\n';
  emit(gSmallLine, len);
}

// Writes only what the serial driver can take right now, so loop() never waits on the host.
void drainOutput() {
  for (int guard = 0; guard < 4 && gOut.size(); ++guard) {
    const int room = Serial.availableForWrite();
    if (room <= 0) return;
    const uint8_t* p = nullptr;
    size_t n = gOut.peek(&p);
    if (n > static_cast<size_t>(room)) n = static_cast<size_t>(room);
    const size_t written = Serial.write(p, n);
    gOut.consume(written);
    if (written < n) return;
  }
}

// ---------- LiDAR ----------
// One byte source, two transports: UART1 from a wired LiDAR, or the USB adapter (CP210x)
// with the S3 as USB host. Everything after these functions is identical for both.
#if HUB_LIDAR_USB
void lidarBegin(uint32_t baud) { usbLidarBegin(baud, HUB_LIDAR_USB_DTR != 0); }
int lidarAvailable() { return static_cast<int>(usbLidarAvailable()); }
size_t lidarRead(uint8_t* buf, size_t n) { return usbLidarRead(buf, n); }
void lidarSetBaud(uint32_t baud) {
  usbLidarSetBaud(baud);
  usbLidarFlush();
}
#else
HardwareSerial gLidar(kLidarUart);
void lidarBegin(uint32_t baud) {
  gLidar.setRxBufferSize(kLidarRxBufferBytes);  // must precede begin()
  gLidar.begin(baud, SERIAL_8N1, kLidarRxPin, -1);
}
int lidarAvailable() { return gLidar.available(); }
size_t lidarRead(uint8_t* buf, size_t n) { return gLidar.read(buf, n); }
void lidarSetBaud(uint32_t baud) {
  gLidar.updateBaudRate(baud);
  while (gLidar.available()) gLidar.read();  // bytes received at the old baud are noise
}
#endif
X3Decoder gDecoder;
ScanAssembler gScans;
BaudProbe gProbe;
uint32_t gLastScanMs = 0;
bool gHaveScan = false;
uint16_t gLidarTenthsHz = 0;
bool gWasLocked = false;

void lidarRestart(uint32_t baud) {
  lidarSetBaud(baud);
  gDecoder.reset();
  gScans.reset();
}

void pumpLidar(uint32_t now) {
  uint8_t chunk[kLidarReadChunk];
  uint32_t budget = kLidarMaxBytesPerLoop;
  while (budget) {
    const int avail = lidarAvailable();
    if (avail <= 0) break;
    size_t want = static_cast<size_t>(avail);
    if (want > sizeof chunk) want = sizeof chunk;
    if (want > budget) want = budget;
    const size_t got = lidarRead(chunk, want);
    if (!got) break;
    budget -= got;
    for (size_t i = 0; i < got; ++i) {
      const uint32_t badBefore = gDecoder.badChecksum + gDecoder.badLength;
      gDecoder.push(chunk[i]);
      X3Packet packet;
      while (gDecoder.next(&packet)) {
        gProbe.onGoodPacket(now);
        if (!gProbe.locked()) continue;  // never publish scans decoded at an unconfirmed baud
        if (gScans.add(packet, now)) {
          gLastScanMs = gScans.completedAtMs();
          gLidarTenthsHz = gScans.completedTenthsHz();
          gHaveScan = true;
          emit(gScanLine, formatScan(gScanLine, sizeof gScanLine, gLastScanMs, gScans.completed()));
#if HUB_CLOUD
          cloudSetScan(gLastScanMs, gScans.completed());  // the raw values, sent as d64
#endif
        }
      }
      if (gDecoder.badChecksum + gDecoder.badLength != badBefore) gProbe.onBadPacket();
    }
  }
  if (gProbe.tick(now)) {
    lidarRestart(gProbe.baud());
    emitf("# lidar: trying %lu baud", static_cast<unsigned long>(gProbe.baud()));
  }
  if (gProbe.locked() != gWasLocked) {
    gWasLocked = gProbe.locked();
    if (gWasLocked) emitf("# lidar: locked at %lu baud", static_cast<unsigned long>(gProbe.baud()));
    else emitf("# lidar: lost (no valid packet for %lu ms), re-probing", static_cast<unsigned long>(BaudProbe::kLostMs));
    gScans.reset();
  }
}

// ---------- radio ----------
struct RxSlot {
  uint8_t mac[6];
  bool unicast;
  uint16_t len;  // true frame length; only the first kMaxRadioFrameBytes are kept
  uint8_t data[kMaxRadioFrameBytes];
};
RxSlot gRxSlots[kRadioQueueSlots];
unsigned gRxHead = 0, gRxTail = 0, gRxCount = 0;
uint32_t gRxOverflow = 0;  // written only inside gRxMux; read unlocked for diagnostics
portMUX_TYPE gRxMux = portMUX_INITIALIZER_UNLOCKED;

RadarLink gLink;
bool gRadioReady = false;
uint32_t gLastRadioInit = 0;
bool gHaveTelemetry = false;
uint32_t gLastTelemetryMs = 0;
uint32_t gSendErrors = 0;
uint8_t gUnicastPeer[6] = {};
bool gHaveUnicastPeer = false;
RadarLink::State gReportedState = RadarLink::State::Searching;

DoorLink gDoors;
uint32_t gRxUnknownMagic = 0;
size_t gReportedDoorCount = 0;
char gStatusLine[kStatusLineMax];

// Runs on the Wi-Fi task: copy and return. No Serial, no allocation (house pattern).
void onReceive(const esp_now_recv_info_t* info, const uint8_t* data, int len) {
  if (!info || !info->src_addr || !data || len <= 0) return;
  portENTER_CRITICAL(&gRxMux);
  if (gRxCount == kRadioQueueSlots) {
    ++gRxOverflow;
  } else {
    RxSlot& s = gRxSlots[gRxTail];
    memcpy(s.mac, info->src_addr, 6);
    s.unicast = info->des_addr && !(info->des_addr[0] & 0x01);
    s.len = static_cast<uint16_t>(len);
    memcpy(s.data, data, static_cast<size_t>(len) < sizeof s.data ? static_cast<size_t>(len) : sizeof s.data);
    gRxTail = (gRxTail + 1) % kRadioQueueSlots;
    ++gRxCount;
  }
  portEXIT_CRITICAL(&gRxMux);
}

bool addPeer(const uint8_t* mac) {
  if (esp_now_is_peer_exist(mac)) return true;
  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, mac, 6);
#if HUB_NET
  peer.channel = 0;  // "the channel the station is on now" (esp_now.h): follows the hotspot
#else
  peer.channel = WP_ESPNOW_CHANNEL;
#endif
  peer.ifidx = WIFI_IF_STA;
  peer.encrypt = false;
  return esp_now_add_peer(&peer) == ESP_OK;
}

// One unicast peer slot: the current node only.
bool useUnicastPeer(const uint8_t* mac) {
  if (gHaveUnicastPeer && memcmp(gUnicastPeer, mac, 6) != 0) {
    if (esp_now_is_peer_exist(gUnicastPeer)) esp_now_del_peer(gUnicastPeer);
    gHaveUnicastPeer = false;
  }
  if (!addPeer(mac)) return false;
  memcpy(gUnicastPeer, mac, 6);
  gHaveUnicastPeer = true;
  return true;
}

#if HUB_NET
NetLink gNet;

// The channel ESP-NOW is on right now (0 if it cannot be read).
int radioChannel() {
  uint8_t primary = 0;
  wifi_second_chan_t second = WIFI_SECOND_CHAN_NONE;
  return esp_wifi_get_channel(&primary, &second) == ESP_OK ? primary : 0;
}
#endif

bool initRadio() {
  WiFi.mode(WIFI_STA);
#if HUB_NET
  // No WiFi.disconnect() here: this also runs while ESP-NOW is retrying, when a join may be up.
  // The channel is set only while no join is up or in progress (net_link.h).
  esp_wifi_set_ps(WIFI_PS_NONE);      // no modem sleep
  if (gNet.channelFree() && esp_wifi_set_channel(gNet.channel(), WIFI_SECOND_CHAN_NONE) != ESP_OK) return false;
#else
  WiFi.disconnect();                  // no AP join
  esp_wifi_set_ps(WIFI_PS_NONE);      // no modem sleep
  if (esp_wifi_set_channel(WP_ESPNOW_CHANNEL, WIFI_SECOND_CHAN_NONE) != ESP_OK) return false;
#endif
  if (esp_now_init() != ESP_OK) return false;
  if (esp_now_register_recv_cb(onReceive) != ESP_OK) {
    esp_now_deinit();
    return false;
  }
  static const uint8_t broadcast[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
  if (!addPeer(broadcast)) {
    esp_now_deinit();
    return false;
  }
  return true;
}

// Door nodes each keep their own unicast peer (at most 8, plus the radar and broadcast:
// well under ESP-NOW's 20-peer limit).
void sendDoorFrame(const DoorOut& f) {
  if (!f.broadcast && !addPeer(f.dest)) {
    ++gSendErrors;
    return;
  }
  if (esp_now_send(f.dest, f.data, f.len) != ESP_OK) ++gSendErrors;
}

void reportDoors(uint32_t now) {
  DoorInfo doors[DoorLink::kMaxDoors];
  const size_t n = gDoors.list(now, doors);
  if (n == gReportedDoorCount) return;
  gReportedDoorCount = n;
  char ids[40];
  size_t used = 0;
  ids[0] = '\0';
  for (size_t i = 0; i < n && used + 4 < sizeof ids; ++i)
    used += static_cast<size_t>(snprintf(ids + used, sizeof ids - used, i ? ",%u" : "%u", doors[i].id));
  emitf("# door: %u node(s) paired: [%s]", static_cast<unsigned>(n), ids);
}

void pumpRadio(uint32_t now) {
  for (unsigned i = 0; i < kRadioQueueSlots; ++i) {
    RxSlot slot;
    portENTER_CRITICAL(&gRxMux);
    const bool available = gRxCount != 0;
    if (available) {
      slot = gRxSlots[gRxHead];
      gRxHead = (gRxHead + 1) % kRadioQueueSlots;
      --gRxCount;
    }
    portEXIT_CRITICAL(&gRxMux);
    if (!available) break;
    if (slot.data[0] == WP_PROTO_MAGIC) {  // dispatch by magic: radar 0xA7, door 0xD7
      RadarReading reading;
      if (gLink.onFrame(slot.mac, slot.unicast, slot.data, slot.len, now, &reading) == RxResult::Telemetry) {
        gHaveTelemetry = true;
        gLastTelemetryMs = now;
        emit(gSmallLine, formatRadar(gSmallLine, sizeof gSmallLine, now, reading));
      }
    } else if (slot.data[0] == WD_PROTO_MAGIC) {
      DoorEvent event;
      DoorOut ack;
      if (gDoors.onFrame(slot.mac, slot.unicast, slot.data, slot.len, now, &event, &ack) == DoorRx::Crossing)
        emit(gSmallLine, formatDoor(gSmallLine, sizeof gSmallLine, now, event));
      if (ack.len) sendDoorFrame(ack);
    } else {
      ++gRxUnknownMagic;
    }
  }
  DoorOut doorFrames[DoorLink::kMaxOut];
  const size_t doorCount = gDoors.tick(now, doorFrames);
  for (size_t i = 0; i < doorCount; ++i) sendDoorFrame(doorFrames[i]);
  uint8_t released[6];
  while (gDoors.takeReleasedMac(released)) {
    const bool isRadarPeer = gHaveUnicastPeer && memcmp(released, gUnicastPeer, 6) == 0;
    if (!isRadarPeer && esp_now_is_peer_exist(released)) esp_now_del_peer(released);
  }
  OutFrame frames[RadarLink::kMaxOut];
  const size_t n = gLink.tick(now, frames);
  for (size_t i = 0; i < n; ++i) {
    if (!frames[i].broadcast && !useUnicastPeer(frames[i].dest)) {
      ++gSendErrors;
      continue;
    }
    if (esp_now_send(frames[i].dest, frames[i].data, frames[i].len) != ESP_OK) ++gSendErrors;
  }
  if (gLink.state() != gReportedState) {
    gReportedState = gLink.state();
    const uint8_t* m = gLink.nodeMac();
    const char* name = gReportedState == RadarLink::State::Paired    ? "paired"
                       : gReportedState == RadarLink::State::Joining ? "joining"
                                                                     : "searching";
#if HUB_NET
    if (gReportedState == RadarLink::State::Searching) emitf("# radar: searching (probing channel %d)", radioChannel());
#else
    if (gReportedState == RadarLink::State::Searching) emitf("# radar: searching (probing channel %d)", WP_ESPNOW_CHANNEL);
#endif
    else emitf("# radar: %s node id %u MAC %02X:%02X:%02X:%02X:%02X:%02X", name, gLink.nodeId(), m[0], m[1], m[2], m[3], m[4], m[5]);
  }
  reportDoors(now);
}

#if HUB_NET
// ---------- Wi-Fi hotspot link (HUB_NET) ----------
// Decisions live in core/net_link.*; this section only carries them out. Everything here is
// non-blocking: lwIP sockets with O_NONBLOCK / MSG_DONTWAIT, polled from loop().
Preferences gPrefs;
bool gPrefsOk = false;
uint8_t gStoredChannel = kNetDefaultChannel;
NetCredentials gNetCreds = NetCredentials::Invalid;

std::atomic<uint32_t> gNetDisconnects{0};  // written on the Arduino event task
std::atomic<uint8_t> gNetLastReason{0};
uint32_t gNetSeenDisconnects = 0;

int gNetListen = -1;
uint32_t gNetLastServerTry = 0;
bool gMdnsUp = false;
bool gNetRestoreOk = true;

// Runs on the Arduino event task: record and return.
void onWifiDisconnected(arduino_event_id_t, arduino_event_info_t info) {
  gNetLastReason.store(info.wifi_sta_disconnected.reason);
  gNetDisconnects.fetch_add(1);
}

void netCloseClient() {
  if (gNetClient < 0) return;
  const int fd = gNetClient;
  gNetClient = -1;  // first, so the line below is not queued for the socket being closed
  close(fd);
  emitf("# net: client gone");
}

void netStopServer() {
  netCloseClient();
  if (gNetListen >= 0) {
    close(gNetListen);
    gNetListen = -1;
  }
}

bool netSetNonBlocking(int fd) {
  const int flags = fcntl(fd, F_GETFL, 0);
  return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

bool netStartServer() {
  netStopServer();
  const int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_IP);
  if (fd < 0) return false;
  int one = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  sockaddr_in addr = {};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(kNetPort);
  addr.sin_addr.s_addr = htonl(INADDR_ANY);
  if (bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof addr) != 0 || listen(fd, 1) != 0 ||
      !netSetNonBlocking(fd)) {
    close(fd);
    return false;
  }
  gNetListen = fd;
  return true;
}

// One new connection per loop pass at most; it replaces the current client.
void netAccept() {
  if (gNetListen < 0) return;
  sockaddr_in peer = {};
  socklen_t peerLen = sizeof peer;
  const int fd = accept(gNetListen, reinterpret_cast<sockaddr*>(&peer), &peerLen);
  if (fd < 0) return;  // EWOULDBLOCK: nobody waiting
  if (!netSetNonBlocking(fd)) {
    close(fd);
    return;
  }
  int one = 1;
  setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
  // A laptop that vanishes without closing is noticed in about 11 s instead of never.
  setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof one);
  int idle = 5, interval = 2, count = 3;
  setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof idle);
  setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &interval, sizeof interval);
  setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &count, sizeof count);
  netCloseClient();
  gNetOut.consume(gNetOut.size());  // the new client starts on a line boundary
  gNetClient = fd;
  emitf("# net: client connected");
}

// Read and discard whatever the client sends, then write what the socket takes right now.
void netService() {
  if (gNetClient < 0) return;
  uint8_t sink[128];
  for (int guard = 0; guard < 4; ++guard) {
    const int got = recv(gNetClient, sink, sizeof sink, MSG_DONTWAIT);
    if (got > 0) continue;
    if (got < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
    netCloseClient();  // 0: orderly close; <0: reset or keepalive timeout
    return;
  }
  for (int guard = 0; guard < 4 && gNetOut.size(); ++guard) {
    const uint8_t* p = nullptr;
    const size_t n = gNetOut.peek(&p);
    const int sent = send(gNetClient, p, n, MSG_DONTWAIT);
    if (sent > 0) {
      gNetOut.consume(static_cast<size_t>(sent));
      if (static_cast<size_t>(sent) < n) return;
      continue;
    }
    if (sent < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return;
    netCloseClient();
    return;
  }
}

void netMdnsStop() {
  if (!gMdnsUp) return;
  MDNS.end();
  gMdnsUp = false;
}

void netMdnsStart() {
  netMdnsStop();
  gMdnsUp = MDNS.begin(kNetHostName);
  if (!gMdnsUp || !MDNS.addService("presense", "tcp", kNetPort)) emitf("# net: mDNS start failed");
}

void netRun(const NetStep& step, uint32_t now) {
  if (step.failed) {  // before the stop below, which posts its own disconnect reason
    if (step.timedOut) emitf("# net: join attempt failed (no join within %lu ms), next try within %lu s",
                             static_cast<unsigned long>(kNetAttemptTimeoutMs),
                             static_cast<unsigned long>(kNetRetryMs / 1000));
    else emitf("# net: join attempt failed (reason %u), next try within %lu s", gNetLastReason.load(),
               static_cast<unsigned long>(kNetRetryMs / 1000));
  }
  if (step.abortAndRestore) {
    esp_wifi_disconnect();  // not joined here: stops a join in progress (also the core's own retry)
    const bool ok = esp_wifi_set_channel(step.channel, WIFI_SECOND_CHAN_NONE) == ESP_OK;
    if (!ok && gNetRestoreOk) emitf("# net: could not return the radio to channel %u", step.channel);
    gNetRestoreOk = ok;
  }
  if (step.lost) {
    emitf("# net: lost");
    netStopServer();
    netMdnsStop();
  }
  if (step.attempt) {
    WiFi.begin(HUB_WIFI_SSID, HUB_WIFI_PASS, step.channel);  // returns at once; result comes by event/status
  }
  if (step.joined) {
    esp_wifi_set_ps(WIFI_PS_NONE);
    const IPAddress ip = WiFi.localIP();
    emitf("# net: joined ip=%u.%u.%u.%u channel=%d rssi=%d", ip[0], ip[1], ip[2], ip[3], radioChannel(),
          static_cast<int>(WiFi.RSSI()));
    gNetLastServerTry = now;
    if (!netStartServer()) emitf("# net: tcp listen on port %u failed, retrying", kNetPort);
    netMdnsStart();
  }
  if (step.persist && step.channel != gStoredChannel) {
    if (gPrefsOk && gPrefs.putUChar("ch", step.channel) == 1) gStoredChannel = step.channel;
    else emitf("# net: could not store channel %u", step.channel);
  }
}

void pumpNet(uint32_t now) {
  const uint32_t events = gNetDisconnects.load();
  const bool disconnectSeen = events != gNetSeenDisconnects;
  gNetSeenDisconnects = events;
  netRun(gNet.update(now, WiFi.status() == WL_CONNECTED, disconnectSeen, radioChannel()), now);
  if (gNet.joined() && gNetListen < 0 && now - gNetLastServerTry >= kNetServerRetryMs) {
    gNetLastServerTry = now;
    netStartServer();
  }
  netAccept();
  netService();
}

void netSetup() {
  esp_log_level_set("*", ESP_LOG_NONE);  // driver log text must never land inside a JSON line on UART0
  WiFi.persistent(false);                // no NVS write of the station config on every attempt
  WiFi.setSleep(false);                  // the core's STA-start handler applies this setting
  WiFi.setAutoReconnect(false);          // retries are ours (core/net_link.h)
  gPrefsOk = gPrefs.begin("hubnet", false);
  gStoredChannel = gPrefsOk ? gPrefs.getUChar("ch", kNetDefaultChannel) : kNetDefaultChannel;
  gNetCreds = checkNetCredentials(HUB_WIFI_SSID, HUB_WIFI_PASS);
  gNet.begin(millis(), gStoredChannel, gNetCreds == NetCredentials::Usable);
  WiFi.onEvent(onWifiDisconnected, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
}

void emitNetBootInfo() {
  emitf("# net: hotspot link, port %u, mDNS %s.local, start channel %u (stored %u)%s", kNetPort, kNetHostName,
        gNet.channel(), gStoredChannel, gPrefsOk ? "" : ", NVS not available");
  if (gNetCreds == NetCredentials::Placeholder) emitf("# net: secrets.h still has placeholder values");
  else if (gNetCreds == NetCredentials::Invalid)
    emitf("# net: secrets.h values not usable (name 1-32 chars, password 8-63 chars), not joining");
}

void emitNetDiag() {
  const unsigned long dropped = gNetOut.droppedLines;
  const unsigned long reconnects = gNet.reconnects;
  const unsigned long heapMin = ESP.getMinFreeHeap();
  if (gNet.joined()) {
    const IPAddress ip = WiFi.localIP();
    emitf("# diag net joined=1 ip=%u.%u.%u.%u channel=%d rssi=%d client=%d net_dropped=%lu reconnects=%lu "
          "heap_min=%lu",
          ip[0], ip[1], ip[2], ip[3], radioChannel(), static_cast<int>(WiFi.RSSI()), gNetClient >= 0 ? 1 : 0,
          dropped, reconnects, heapMin);
  } else {
    emitf("# diag net joined=0 ip=none channel=%d rssi=none client=%d net_dropped=%lu reconnects=%lu heap_min=%lu",
          radioChannel(), gNetClient >= 0 ? 1 : 0, dropped, reconnects, heapMin);
  }
}
#endif

// ---------- periodic lines ----------
uint32_t gLastStatus = 0;
uint32_t gLastDiag = 0;

void emitStatus(uint32_t now) {
  HubStatus s;
  s.ms = now;
  s.lidar = gHaveScan && now - gLastScanMs <= kLidarAliveMs;
  s.lidarTenthsHz = gLidarTenthsHz;
  s.lidarBaud = gProbe.locked() ? gProbe.baud() : 0;
  s.radarPaired = gLink.paired();
  s.hasRadarAge = gHaveTelemetry;
  s.radarAgeMs = now - gLastTelemetryMs;
  DoorInfo doors[DoorLink::kMaxDoors];
  s.doors = doors;
  s.doorCount = gDoors.list(now, doors);
  s.fw = HUB_FW_VERSION;
  emit(gStatusLine, formatStatus(gStatusLine, sizeof gStatusLine, s));
}

void emitDiag() {
  emitf("# diag lidar good=%lu badcs=%lu badlen=%lu skipped=%lu baud=%lu locked=%d switches=%lu revs=%lu",
        static_cast<unsigned long>(gDecoder.goodPackets), static_cast<unsigned long>(gDecoder.badChecksum),
        static_cast<unsigned long>(gDecoder.badLength), static_cast<unsigned long>(gDecoder.skippedBytes),
        static_cast<unsigned long>(gProbe.baud()), gProbe.locked() ? 1 : 0,
        static_cast<unsigned long>(gProbe.switches()), static_cast<unsigned long>(gScans.revolutions()));
#if HUB_LIDAR_USB
  const UsbLidarStats u = usbLidarStats();
  emitf("# diag usb connected=%d vidpid=%04X:%04X attaches=%lu unsupported=%lu setupfail=%lu xfererr=%lu "
        "overflow=%lu bytes=%lu baud=%lu",
        u.connected ? 1 : 0, u.lastVid, u.lastPid, static_cast<unsigned long>(u.attaches),
        static_cast<unsigned long>(u.unsupported), static_cast<unsigned long>(u.setupFailures),
        static_cast<unsigned long>(u.transferErrors), static_cast<unsigned long>(u.overflowBytes),
        static_cast<unsigned long>(u.bytesIn), static_cast<unsigned long>(u.appliedBaud));
#endif
  emitf("# diag radar ready=%d state=%d telem=%lu invalid=%lu version=%lu other=%lu silent=%lu jointimeout=%lu "
        "rxoverflow=%lu senderr=%lu out_dropped=%lu",
        gRadioReady ? 1 : 0, static_cast<int>(gLink.state()), static_cast<unsigned long>(gLink.telemetryFrames),
        static_cast<unsigned long>(gLink.droppedInvalid), static_cast<unsigned long>(gLink.versionMismatch),
        static_cast<unsigned long>(gLink.ignoredOther), static_cast<unsigned long>(gLink.silentTimeouts),
        static_cast<unsigned long>(gLink.joinTimeouts), static_cast<unsigned long>(gRxOverflow),
        static_cast<unsigned long>(gSendErrors), static_cast<unsigned long>(gOut.droppedLines));
  emitf("# diag door new=%lu dup=%lu invalid=%lu version=%lu conflicts=%lu full=%lu held=%lu jointimeout=%lu "
        "unknown_magic=%lu",
        static_cast<unsigned long>(gDoors.crossingsNew), static_cast<unsigned long>(gDoors.crossingsDuplicate),
        static_cast<unsigned long>(gDoors.droppedInvalid), static_cast<unsigned long>(gDoors.versionMismatch),
        static_cast<unsigned long>(gDoors.idConflicts), static_cast<unsigned long>(gDoors.tableFull),
        static_cast<unsigned long>(gDoors.heldFresh), static_cast<unsigned long>(gDoors.joinTimeouts),
        static_cast<unsigned long>(gRxUnknownMagic));
#if HUB_NET
  emitNetDiag();
#endif
#if HUB_CLOUD
  cloudDiag();
#endif
}

void emitBootInfo() {
  emitf("# hub-s3 fw %s env %s built %s %s", HUB_FW_VERSION, HUB_BUILD_ENV, __DATE__, __TIME__);
#if ARDUINO_USB_CDC_ON_BOOT
  emitf("# serial: native USB CDC (GPIO19/20), baud setting ignored");
#else
  emitf("# serial: UART0 via USB-UART bridge at %lu baud", static_cast<unsigned long>(kSerialBaud));
#endif
  emitf("# memory_type %s flash %lu bytes psram %lu bytes", HUB_MEMORY_TYPE,
        static_cast<unsigned long>(ESP.getFlashChipSize()), static_cast<unsigned long>(ESP.getPsramSize()));
#if HUB_NET
  emitf("# hub MAC %s (ESP-NOW STA), channel %d, protocol v%d magic 0x%02X", WiFi.macAddress().c_str(),
        radioChannel(), WP_PROTO_VERSION, WP_PROTO_MAGIC);
#else
  emitf("# hub MAC %s (ESP-NOW STA), channel %d, protocol v%d magic 0x%02X", WiFi.macAddress().c_str(),
        WP_ESPNOW_CHANNEL, WP_PROTO_VERSION, WP_PROTO_MAGIC);
#endif
#if HUB_LIDAR_USB
  const UsbLidarStats u = usbLidarStats();
  emitf("# lidar: USB host on the native socket (CP210x adapter), %s, DTR %s, probing 115200 then 153600",
        u.installed ? "host ready" : "USB host install FAILED", HUB_LIDAR_USB_DTR ? "on" : "off");
#else
  emitf("# lidar: UART%d RX GPIO%d, TX not attached, rx buffer %lu, probing 115200 then 153600", kLidarUart,
        kLidarRxPin, static_cast<unsigned long>(kLidarRxBufferBytes));
#endif
  emitf("# radar: %s", gRadioReady ? "ESP-NOW ready, searching" : "ESP-NOW init FAILED, retrying every 2 s");
  emitf("# door: protocol v%d magic 0x%02X, up to %u nodes, fresh nodes assigned after %lu ms", WD_PROTO_VERSION,
        WD_PROTO_MAGIC, DoorLink::kMaxDoors, static_cast<unsigned long>(DoorLink::kRebuildHoldMs));
#if HUB_NET
  emitNetBootInfo();
#endif
}

}  // namespace

void setup() {
  Serial.setTxBufferSize(kSerialTxBufferBytes);  // must precede begin()
  Serial.begin(kSerialBaud);

  gProbe.begin(millis());
  lidarBegin(gProbe.baud());

#if HUB_NET
  netSetup();  // before initRadio(): it decides the start channel
#endif
  gLastRadioInit = millis();
  gRadioReady = initRadio();
  gDoors.begin(millis());
  emitBootInfo();
#if HUB_CLOUD
  cloudBegin([](const char* text) { emitf("%s", text); });  // after the Wi-Fi setup above
#endif
}

void loop() {
  const uint32_t now = millis();
  pumpLidar(now);
  if (!gRadioReady && now - gLastRadioInit >= kRadioRetryMs) {
    gLastRadioInit = now;
    esp_now_deinit();
    gRadioReady = initRadio();
    emitf("# radar: ESP-NOW init %s", gRadioReady ? "ok" : "failed again");
  }
  if (gRadioReady) pumpRadio(now);
#if HUB_NET
  pumpNet(now);  // ESP-NOW does not wait for the join, and the join does not wait for ESP-NOW
#endif
#if HUB_CLOUD
  cloudPump(now, gNet.joined());  // never waits: hands batches to the upload task
#endif
  if (now - gLastStatus >= kStatusEveryMs) {
    gLastStatus = now;
    emitStatus(now);
  }
  if (now - gLastDiag >= kDiagEveryMs) {
    gLastDiag = now;
    emitDiag();
  }
  drainOutput();
  delay(1);
}
