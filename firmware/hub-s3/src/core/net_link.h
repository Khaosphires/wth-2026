// Hotspot join and retry decisions for the HUB_NET build. Pure C++, no Arduino: main.cpp feeds
// it what the radio reports and carries out the NetStep it returns.
//
// Rules:
//   - at most one join attempt every kNetRetryMs, measured from attempt start to attempt start;
//   - every attempt starts on the last channel the hotspot was seen on;
//   - when an attempt fails, times out or a join is lost, the radio is put back on that channel
//     so ESP-NOW keeps working between attempts;
//   - the channel is persisted only when a join lands on a different one;
//   - the channel is never touched while joined or while an attempt is running.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace hub {

constexpr uint32_t kNetRetryMs = 15000;           // attempt start to attempt start
constexpr uint32_t kNetAttemptTimeoutMs = 10000;  // scan + auth + DHCP; must stay below kNetRetryMs
constexpr uint32_t kNetRestoreRecheckMs = 500;    // re-check the channel while idle this often
constexpr uint8_t kNetDefaultChannel = 1;
constexpr uint8_t kNetFirstChannel = 1;
constexpr uint8_t kNetLastChannel = 13;
static_assert(kNetAttemptTimeoutMs < kNetRetryMs, "an attempt must end before the next one may start");

// The values src/secrets.example.h ships with. A build that still has them never tries to join.
#define HUB_NET_PLACEHOLDER_SSID "CHANGE_ME_HOTSPOT_NAME"
#define HUB_NET_PLACEHOLDER_PASS "CHANGE_ME_HOTSPOT_PASSWORD"

enum class NetCredentials : uint8_t { Usable, Placeholder, Invalid };
// Usable: SSID 1..32 bytes and a password of 8..63 bytes (WPA2 passphrase). An empty password
// (open hotspot) is Invalid: the hub must never stream to anyone on an open network.
NetCredentials checkNetCredentials(const char* ssid, const char* pass);
bool netChannelValid(int channel);

struct NetStep {
  bool attempt = false;          // start a join attempt on `channel`
  bool abortAndRestore = false;  // stop any join in progress, then put the radio on `channel`
  bool persist = false;          // store `channel` (it changed)
  bool joined = false;           // the link just came up
  bool lost = false;             // a working link just went down
  bool failed = false;           // an attempt ended without a join
  bool timedOut = false;         // ... because it ran past kNetAttemptTimeoutMs
  uint8_t channel = 0;
};

class NetLink {
 public:
  enum class State : uint8_t { Disabled, Idle, Attempting, Joined };

  // storedChannel: what NVS held (anything outside 1..13 means kNetDefaultChannel).
  // enabled: false when the credentials are not usable; the link then never acts.
  void begin(uint32_t nowMs, int storedChannel, bool enabled);

  // Call once per loop pass.
  //   linkUp: the station has an IP address (Arduino WL_CONNECTED).
  //   disconnectSeen: at least one station-disconnected event arrived since the last call.
  //   radioChannel: the radio's channel right now (0 if it could not be read).
  NetStep update(uint32_t nowMs, bool linkUp, bool disconnectSeen, int radioChannel);

  State state() const { return state_; }
  bool joined() const { return state_ == State::Joined; }
  // True when nothing is using the channel, so it is safe to set it (ESP-NOW re-init).
  bool channelFree() const { return state_ == State::Idle || state_ == State::Disabled; }
  uint8_t channel() const { return channel_; }

  uint32_t attempts = 0;
  uint32_t failures = 0;
  uint32_t joins = 0;
  uint32_t reconnects = 0;  // joins after the first one
  uint32_t losses = 0;

 private:
  NetStep join(int radioChannel);
  NetStep fail(uint32_t nowMs, bool timedOut);

  State state_ = State::Disabled;
  uint8_t channel_ = kNetDefaultChannel;
  bool attemptedOnce_ = false;
  uint32_t attemptStartMs_ = 0;
  uint32_t lastRestoreMs_ = 0;
};

}  // namespace hub
