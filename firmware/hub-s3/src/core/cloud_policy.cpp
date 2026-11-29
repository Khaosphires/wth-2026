#include "cloud_policy.h"

namespace hub {

void CloudReplyDrain::begin(int declared, uint32_t nowMs) {
  readable_ = declared >= 0 && static_cast<size_t>(declared) <= kCloudReplyMaxBytes;
  left_ = readable_ ? static_cast<size_t>(declared) : 0;
  startMs_ = nowMs;
}

CloudReplyDrain::Step CloudReplyDrain::check(uint32_t nowMs, bool connected) const {
  if (!readable_) return Step::Abort;
  if (left_ == 0) return Step::Done;
  if (nowMs - startMs_ >= kCloudReplyDeadlineMs) return Step::Abort;  // unsigned: survives millis() wrap
  if (!connected) return Step::Abort;
  return Step::More;
}

CloudEvent CloudHealth::onResult(int code) {
  if (code == kCloudHttpAccepted) {
    const bool first = !everAccepted_;
    const bool wasBad = failing_ || refused_;
    everAccepted_ = true;
    failing_ = false;
    refused_ = false;
    if (first) return CloudEvent::FirstAccepted;
    return wasBad ? CloudEvent::Recovered : CloudEvent::None;
  }
  if (code == kCloudHttpRefused) {
    if (refused_) return CloudEvent::None;
    refused_ = true;
    return CloudEvent::Refused;
  }
  if (failing_) return CloudEvent::None;
  failing_ = true;
  return CloudEvent::Failing;
}

}  // namespace hub
