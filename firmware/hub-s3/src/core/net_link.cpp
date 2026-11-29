#include "net_link.h"

#include <string.h>

namespace hub {

namespace {
// After a stop-and-restore the radio driver may still post the disconnect event of the attempt
// it just stopped. Waiting this long before the next attempt keeps that late event from being
// read as the new attempt's failure.
constexpr uint32_t kNetSettleMs = 1000;
}  // namespace

bool netChannelValid(int channel) { return channel >= kNetFirstChannel && channel <= kNetLastChannel; }

NetCredentials checkNetCredentials(const char* ssid, const char* pass) {
  if (!ssid || !pass) return NetCredentials::Invalid;
  if (strcmp(ssid, HUB_NET_PLACEHOLDER_SSID) == 0 || strcmp(pass, HUB_NET_PLACEHOLDER_PASS) == 0)
    return NetCredentials::Placeholder;
  const size_t s = strlen(ssid);
  const size_t p = strlen(pass);
  if (s == 0 || s > 32) return NetCredentials::Invalid;
  if (p < 8 || p > 63) return NetCredentials::Invalid;  // no open hotspots
  return NetCredentials::Usable;
}

void NetLink::begin(uint32_t nowMs, int storedChannel, bool enabled) {
  channel_ = netChannelValid(storedChannel) ? static_cast<uint8_t>(storedChannel) : kNetDefaultChannel;
  state_ = enabled ? State::Idle : State::Disabled;
  attemptedOnce_ = false;
  attemptStartMs_ = nowMs;
  lastRestoreMs_ = nowMs - kNetSettleMs;  // no settle wait before the first attempt
}

NetStep NetLink::join(int radioChannel) {
  NetStep step;
  state_ = State::Joined;
  if (joins++ > 0) ++reconnects;
  if (netChannelValid(radioChannel) && radioChannel != channel_) {
    channel_ = static_cast<uint8_t>(radioChannel);
    step.persist = true;
  }
  step.joined = true;
  step.channel = channel_;
  return step;
}

NetStep NetLink::fail(uint32_t nowMs, bool timedOut) {
  NetStep step;
  state_ = State::Idle;
  ++failures;
  lastRestoreMs_ = nowMs;
  step.failed = true;
  step.timedOut = timedOut;
  step.abortAndRestore = true;
  step.channel = channel_;
  return step;
}

NetStep NetLink::update(uint32_t nowMs, bool linkUp, bool disconnectSeen, int radioChannel) {
  NetStep step;
  step.channel = channel_;
  switch (state_) {
    case State::Disabled:
      return step;

    case State::Joined:
      if (linkUp) return step;
      state_ = State::Idle;
      ++losses;
      lastRestoreMs_ = nowMs;
      step.lost = true;
      step.abortAndRestore = true;
      return step;

    case State::Attempting:
      if (linkUp) return join(radioChannel);
      if (disconnectSeen) return fail(nowMs, false);
      if (nowMs - attemptStartMs_ >= kNetAttemptTimeoutMs) return fail(nowMs, true);
      return step;

    case State::Idle:
      // A join we did not start (the Arduino core retries once by itself after its first failure).
      if (linkUp) return join(radioChannel);
      if ((!attemptedOnce_ || nowMs - attemptStartMs_ >= kNetRetryMs) && nowMs - lastRestoreMs_ >= kNetSettleMs) {
        state_ = State::Attempting;
        attemptedOnce_ = true;
        attemptStartMs_ = nowMs;
        ++attempts;
        step.attempt = true;
        return step;
      }
      // Between attempts the radio belongs to ESP-NOW: if something moved it, move it back.
      if (netChannelValid(radioChannel) && radioChannel != channel_ && nowMs - lastRestoreMs_ >= kNetRestoreRecheckMs) {
        lastRestoreMs_ = nowMs;
        step.abortAndRestore = true;
      }
      return step;
  }
  return step;
}

}  // namespace hub
