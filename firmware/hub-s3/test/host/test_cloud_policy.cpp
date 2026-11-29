// HUB_CLOUD: reply-body reading limits, the "# cloud:" line decisions (src/core/cloud_policy.*)
// and the base64 input bound (src/core/cloud_batch.*).
#include <stdint.h>
#include <string.h>

#include <vector>

#include "../../src/core/cloud_batch.h"
#include "../../src/core/cloud_policy.h"
#include "test_helpers.h"

using namespace hub;

TEST(cloud_base64_rejects_input_over_bound) {
  std::vector<uint8_t> in(kBase64MaxInput + 1, 0xAB);
  std::vector<char> out(8192, '\x5A');
  CHECK(base64Encode(in.data(), in.size(), out.data(), out.size()) == 0);
  CHECK(out[0] == '\x5A');  // nothing written
  CHECK(base64Encode(in.data(), SIZE_MAX, out.data(), out.size()) == 0);  // (n+2) would wrap
  CHECK(base64Encode(in.data(), SIZE_MAX - 1, out.data(), out.size()) == 0);
  CHECK(base64Encode(in.data(), kBase64MaxInput, out.data(), out.size()) == ((kBase64MaxInput + 2) / 3) * 4);
  CHECK(base64Encode(in.data(), 1440, out.data(), 1920) == 1920);  // a whole scan still fits
}

TEST(cloud_reply_small_declared_body_is_read_and_kept) {
  CloudReplyDrain d;
  d.begin(35, 1000);  // the live host's 400 reply carried content-length: 35
  CHECK(d.readable());
  CHECK(d.check(1000, true) == CloudReplyDrain::Step::More);
  CHECK(d.want(100) == 35);
  CHECK(d.want(10) == 10);
  d.consumed(10);
  CHECK(d.left() == 25);
  d.consumed(25);
  CHECK(d.check(1001, true) == CloudReplyDrain::Step::Done);
  CHECK(d.check(1001, false) == CloudReplyDrain::Step::Done);  // closed after a whole body: fine
  d.consumed(5);  // never underflows
  CHECK(d.left() == 0);
}

TEST(cloud_reply_empty_and_limit_bodies) {
  CloudReplyDrain d;
  d.begin(0, 0);
  CHECK(d.readable() && d.check(0, true) == CloudReplyDrain::Step::Done);
  d.begin(static_cast<int>(kCloudReplyMaxBytes), 0);
  CHECK(d.readable() && d.left() == kCloudReplyMaxBytes);
  d.begin(static_cast<int>(kCloudReplyMaxBytes) + 1, 0);
  CHECK(!d.readable());
  CHECK(d.check(0, true) == CloudReplyDrain::Step::Abort);
  CHECK(d.want(500) == 0);
}

TEST(cloud_reply_unknown_length_is_never_read) {
  CloudReplyDrain d;
  d.begin(-1, 0);  // HTTPClient::getSize() with no Content-Length (also chunked)
  CHECK(!d.readable());
  CHECK(d.check(0, true) == CloudReplyDrain::Step::Abort);
  CHECK(d.want(1000) == 0);
  d.begin(-12345, 0);
  CHECK(!d.readable());
}

TEST(cloud_reply_deadline_and_close_abort) {
  CloudReplyDrain d;
  d.begin(100, 5000);
  d.consumed(40);
  CHECK(d.check(5000 + kCloudReplyDeadlineMs - 1, true) == CloudReplyDrain::Step::More);
  CHECK(d.check(5000 + kCloudReplyDeadlineMs, true) == CloudReplyDrain::Step::Abort);
  CHECK(d.check(5001, false) == CloudReplyDrain::Step::Abort);  // closed with 60 bytes owed
  // millis() wrap inside the window
  d.begin(10, 0xFFFFFF00u);
  CHECK(d.check(0x00000100u, true) == CloudReplyDrain::Step::More);  // 512 ms later
  CHECK(d.check(0xFFFFFF00u + kCloudReplyDeadlineMs, true) == CloudReplyDrain::Step::Abort);
}

TEST(cloud_health_first_failing_recovered) {
  CloudHealth h;
  CHECK(h.onResult(-1) == CloudEvent::Failing);
  CHECK(h.onResult(500) == CloudEvent::None);  // once per streak
  CHECK(h.onResult(202) == CloudEvent::FirstAccepted);
  CHECK(h.onResult(202) == CloudEvent::None);
  CHECK(h.onResult(-11) == CloudEvent::Failing);
  CHECK(h.onResult(202) == CloudEvent::Recovered);
  CHECK(h.onResult(200) == CloudEvent::Failing);  // only 202 is success
}

TEST(cloud_health_401_once_per_streak_and_202_clears) {
  CloudHealth h;
  CHECK(h.onResult(202) == CloudEvent::FirstAccepted);
  CHECK(h.onResult(401) == CloudEvent::Refused);
  CHECK(h.refused());
  CHECK(h.onResult(401) == CloudEvent::None);  // 60 s later, still refused: no second line
  CHECK(h.onResult(-1) == CloudEvent::Failing);  // a transport failure inside the streak shows
  CHECK(h.onResult(401) == CloudEvent::None);    // still the same streak
  CHECK(h.onResult(202) == CloudEvent::Recovered);
  CHECK(!h.refused());
  CHECK(h.onResult(401) == CloudEvent::Refused);  // a new streak prints again
}

TEST(cloud_health_401_before_any_success) {
  CloudHealth h;
  CHECK(h.onResult(401) == CloudEvent::Refused);
  CHECK(h.onResult(202) == CloudEvent::FirstAccepted);
  CHECK(h.onResult(202) == CloudEvent::None);
}
