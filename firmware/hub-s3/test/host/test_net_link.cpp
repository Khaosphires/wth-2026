// HUB_NET: hotspot join/retry state machine and the tee ring that feeds the TCP client.
#include <string.h>

#include <string>

#include "../../src/core/net_link.h"
#include "../../src/core/out_queue.h"
#include "../../src/secrets.example.h"  // the shipped placeholders, never src/secrets.h
#include "test_helpers.h"

using namespace hub;

namespace {
// Drives the link through one attempt that fails by a disconnect event at `failAt`.
NetStep failAttempt(NetLink& link, uint32_t startAt, uint32_t failAt) {
  NetStep s = link.update(startAt, false, false, link.channel());
  CHECK(s.attempt);
  return link.update(failAt, false, true, 6);  // the scan left the radio on another channel
}

std::string drain(OutQueue<64>& q, size_t maxBytes) {
  std::string out;
  while (q.size() && out.size() < maxBytes) {
    const uint8_t* p = nullptr;
    size_t n = q.peek(&p);
    if (n > maxBytes - out.size()) n = maxBytes - out.size();
    out.append(reinterpret_cast<const char*>(p), n);
    q.consume(n);
  }
  return out;
}
}  // namespace

TEST(net_credentials_placeholder_and_limits) {
  CHECK(checkNetCredentials(HUB_NET_PLACEHOLDER_SSID, HUB_NET_PLACEHOLDER_PASS) == NetCredentials::Placeholder);
  CHECK(checkNetCredentials("hotspot", HUB_NET_PLACEHOLDER_PASS) == NetCredentials::Placeholder);
  CHECK(checkNetCredentials(HUB_NET_PLACEHOLDER_SSID, "longenough") == NetCredentials::Placeholder);
  CHECK(checkNetCredentials("hotspot", "longenough") == NetCredentials::Usable);
  CHECK(checkNetCredentials("hotspot", "") == NetCredentials::Invalid);  // open hotspot: refused
  CHECK(checkNetCredentials("hotspot", "1234567") == NetCredentials::Invalid);
  CHECK(checkNetCredentials("hotspot", "12345678") == NetCredentials::Usable);
  CHECK(checkNetCredentials("hotspot", std::string(63, 'p').c_str()) == NetCredentials::Usable);
  CHECK(checkNetCredentials("hotspot", std::string(64, 'p').c_str()) == NetCredentials::Invalid);
  CHECK(checkNetCredentials("", "longenough") == NetCredentials::Invalid);
  CHECK(checkNetCredentials("hotspot", "short") == NetCredentials::Invalid);
  CHECK(checkNetCredentials("123456789012345678901234567890123", "longenough") == NetCredentials::Invalid);
  CHECK(checkNetCredentials(nullptr, "longenough") == NetCredentials::Invalid);
}

TEST(net_secrets_example_is_detected_as_placeholder) {
  CHECK(checkNetCredentials(HUB_WIFI_SSID, HUB_WIFI_PASS) == NetCredentials::Placeholder);
}

TEST(net_disabled_never_acts) {
  NetLink link;
  link.begin(0, 6, false);
  CHECK(link.state() == NetLink::State::Disabled);
  CHECK(link.channelFree());
  for (uint32_t t = 0; t < 100000; t += 1000) {
    const NetStep s = link.update(t, false, true, 11);
    CHECK(!s.attempt && !s.abortAndRestore && !s.persist && !s.joined);
  }
  CHECK(link.attempts == 0);
}

TEST(net_stored_channel_used_and_bad_value_defaults) {
  NetLink a;
  a.begin(0, 11, true);
  CHECK(a.channel() == 11);
  NetLink b;
  b.begin(0, 0, true);
  CHECK(b.channel() == kNetDefaultChannel);
  NetLink c;
  c.begin(0, 14, true);
  CHECK(c.channel() == kNetDefaultChannel);
  NetLink d;
  d.begin(0, 255, true);
  CHECK(d.channel() == kNetDefaultChannel);
}

TEST(net_first_attempt_immediately_on_stored_channel) {
  NetLink link;
  link.begin(500, 6, true);
  CHECK(link.channelFree());
  const NetStep s = link.update(500, false, false, 6);
  CHECK(s.attempt && s.channel == 6);
  CHECK(!s.abortAndRestore);
  CHECK(link.state() == NetLink::State::Attempting);
  CHECK(!link.channelFree());
  CHECK(link.attempts == 1);
}

TEST(net_failed_attempt_restores_channel_and_waits_15s) {
  NetLink link;
  link.begin(0, 1, true);
  const NetStep f = failAttempt(link, 0, 1600);
  CHECK(f.failed && !f.timedOut);
  CHECK(f.abortAndRestore && f.channel == 1);
  CHECK(!f.persist);
  CHECK(link.channelFree());
  // No new attempt before 15 s from the start of the last one.
  for (uint32_t t = 1601; t < kNetRetryMs; t += 97) CHECK(!link.update(t, false, false, 1).attempt);
  const NetStep again = link.update(kNetRetryMs, false, false, 1);
  CHECK(again.attempt && again.channel == 1);
  CHECK(link.attempts == 2 && link.failures == 1);
}

TEST(net_attempt_times_out_without_any_event) {
  NetLink link;
  link.begin(0, 3, true);
  CHECK(link.update(0, false, false, 3).attempt);
  CHECK(!link.update(kNetAttemptTimeoutMs - 1, false, false, 9).failed);
  const NetStep t = link.update(kNetAttemptTimeoutMs, false, false, 9);
  CHECK(t.failed && t.timedOut && t.abortAndRestore && t.channel == 3);
  CHECK(link.update(kNetRetryMs, false, false, 3).attempt);
}

TEST(net_join_on_same_channel_does_not_persist) {
  NetLink link;
  link.begin(0, 6, true);
  link.update(0, false, false, 6);
  const NetStep j = link.update(2500, true, false, 6);
  CHECK(j.joined && !j.persist && j.channel == 6);
  CHECK(link.joined() && !link.channelFree());
  CHECK(link.joins == 1 && link.reconnects == 0);
}

TEST(net_join_on_new_channel_persists_once) {
  NetLink link;
  link.begin(0, 1, true);
  link.update(0, false, false, 1);
  const NetStep j = link.update(3000, true, false, 11);
  CHECK(j.joined && j.persist && j.channel == 11);
  CHECK(link.channel() == 11);
  // While joined: nothing to do, no repeated persist, the channel is never touched.
  for (uint32_t t = 3001; t < 60000; t += 1000) {
    const NetStep s = link.update(t, true, false, 11);
    CHECK(!s.persist && !s.abortAndRestore && !s.attempt && !s.joined);
  }
}

TEST(net_join_with_unreadable_channel_keeps_stored_one) {
  NetLink link;
  link.begin(0, 4, true);
  link.update(0, false, false, 4);
  const NetStep j = link.update(100, true, false, 0);
  CHECK(j.joined && !j.persist && j.channel == 4);
}

TEST(net_lost_link_restores_then_rejoins_and_counts_reconnect) {
  NetLink link;
  link.begin(0, 1, true);
  link.update(0, false, false, 1);
  link.update(2000, true, false, 6);  // joined on 6
  const NetStep lost = link.update(40000, false, true, 6);
  CHECK(lost.lost && lost.abortAndRestore && lost.channel == 6);
  CHECK(link.channelFree() && link.losses == 1);
  // Settle time first, then an attempt (the last one started long ago) on the hotspot's channel.
  CHECK(!link.update(40500, false, true, 6).attempt);  // late event from the stop: ignored while idle
  const NetStep a = link.update(41000, false, false, 6);
  CHECK(a.attempt && a.channel == 6);
  const NetStep j = link.update(43000, true, false, 6);
  CHECK(j.joined && !j.persist);
  CHECK(link.joins == 2 && link.reconnects == 1);
}

TEST(net_disconnect_events_while_joined_ignored_until_link_down) {
  NetLink link;
  link.begin(0, 1, true);
  link.update(0, false, false, 1);
  link.update(1000, true, false, 1);
  const NetStep s = link.update(2000, true, true, 1);  // the link is still up
  CHECK(!s.lost && !s.abortAndRestore && link.joined());
}

TEST(net_idle_radio_moved_is_put_back_rate_limited) {
  NetLink link;
  link.begin(0, 1, true);
  failAttempt(link, 0, 1000);  // restore issued at 1000
  CHECK(!link.update(1200, false, false, 6).abortAndRestore);  // too soon after the last restore
  const NetStep r = link.update(1500, false, false, 6);
  CHECK(r.abortAndRestore && r.channel == 1 && !r.failed);
  CHECK(!link.update(1700, false, false, 6).abortAndRestore);
  CHECK(!link.update(2500, false, false, 1).abortAndRestore);  // back where it belongs
}

TEST(net_unexpected_join_while_idle_is_taken) {
  NetLink link;
  link.begin(0, 1, true);
  failAttempt(link, 0, 1000);
  const NetStep j = link.update(1200, true, false, 1);  // the core's own retry got through
  CHECK(j.joined && link.joined());
}

TEST(net_millis_wraparound) {
  NetLink link;
  const uint32_t start = 0xFFFFF000u;
  link.begin(start, 2, true);
  CHECK(link.update(start, false, false, 2).attempt);
  CHECK(link.update(start + 2000, false, true, 7).failed);  // wraps past zero
  CHECK(!link.update(start + kNetRetryMs - 1, false, false, 2).attempt);
  CHECK(link.update(start + kNetRetryMs, false, false, 2).attempt);
}

// The tee ring is OutQueue: whole lines in or nothing, and clearing it (consume(size())) when a
// client connects means the client's first byte is the first byte of a line.
TEST(net_tee_ring_drops_whole_lines_and_clear_is_line_aligned) {
  OutQueue<64> q;
  const char* a = "{\"t\":\"a\",\"n\":1}\n";             // 16 bytes
  const char* b = "{\"t\":\"b\",\"n\":22222222222222}\n";  // 29 bytes
  CHECK(q.push(a, strlen(a)));
  CHECK(q.push(b, strlen(b)));
  CHECK(!q.push(b, strlen(b)));  // 45 + 29 > 64: dropped whole
  CHECK(q.droppedLines == 1);
  CHECK(q.size() == 45);
  // A partial send leaves the ring mid-line.
  CHECK(drain(q, 20) == std::string(a) + "{\"t\"");
  // A new client: clear, then the next line starts at offset 0 of what the client receives,
  // even when the write position wraps around the end of the buffer.
  q.consume(q.size());
  CHECK(q.size() == 0);
  CHECK(q.push(b, strlen(b)));
  CHECK(q.push(a, strlen(a)));
  CHECK(drain(q, 1000) == std::string(b) + a);
  CHECK(q.droppedLines == 1);
}
