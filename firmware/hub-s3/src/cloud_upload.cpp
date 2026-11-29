// HTTPS upload of the hub's lines to the cloud (HUB_CLOUD builds only).
//
// loop() side (never waits): emit() tees each line into a CloudBatch; every second the batch is
// closed into one of kCloudSlots static buffers and its index is put on a FreeRTOS queue with a
// zero timeout. If no buffer is free, the oldest waiting batch is taken back and dropped.
//
// Upload task (core kCloudTaskCore, priority kCloudTaskPriority): takes one index at a time and
// POSTs it to https://<HUB_CLOUD_HOST>/api/ingest over one kept-alive TLS connection. The task
// owns every network call; loop() only reads atomics it publishes and prints the "# cloud:" lines
// the task queues for it (core/cloud_policy.h decides which). A 401 pauses uploads for
// kCloudRefusedRetryMs, then they resume; a reply body is read with a size cap and a deadline.
//
// Certificates: the ESP-IDF certificate bundle that libmbedtls.a embeds
// (_binary_x509_crt_bundle_start/_end, CONFIG_MBEDTLS_CERTIFICATE_BUNDLE_DEFAULT_FULL), handed
// to NetworkClientSecure::setCACertBundle(), which makes ssl_client.cpp use
// MBEDTLS_SSL_VERIFY_REQUIRED with esp_crt_bundle_attach(). Never setInsecure().
// Time: CONFIG_MBEDTLS_HAVE_TIME_DATE is not set in this core, so mbedTLS does not compare
// certificate dates with the clock (x509.c: mbedtls_x509_time_is_past() returns 0). No SNTP.
#include "cloud_upload.h"

#if HUB_CLOUD
#include <Arduino.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include <atomic>

#include "core/cloud_batch.h"
#include "core/cloud_policy.h"
// Hidden from PlatformIO's library finder (it does not evaluate #if), so only the cloud env,
// which lists them in lib_deps, links these two. Same pattern as ESPmDNS in main.cpp.
#define HUB_CLOUD_HTTP_HEADER <HTTPClient.h>
#define HUB_CLOUD_TLS_HEADER <NetworkClientSecure.h>
#include HUB_CLOUD_TLS_HEADER
#include HUB_CLOUD_HTTP_HEADER

#if __has_include("secrets.h")
#include "secrets.h"
#endif
#ifdef HUB_CLOUD_HOST
#define HUB_CLOUD_HOST_VALUE HUB_CLOUD_HOST
#else
#define HUB_CLOUD_HOST_VALUE ""
#endif
#ifdef HUB_CLOUD_TOKEN
#define HUB_CLOUD_TOKEN_VALUE HUB_CLOUD_TOKEN
#else
#define HUB_CLOUD_TOKEN_VALUE ""
#endif

// The certificate bundle ESP-IDF embeds in libmbedtls.a (69005 bytes in this core).
extern const uint8_t kCloudCrtBundleStart[] asm("_binary_x509_crt_bundle_start");
extern const uint8_t kCloudCrtBundleEnd[] asm("_binary_x509_crt_bundle_end");

namespace hub {
namespace {

constexpr const char* kHost = HUB_CLOUD_HOST_VALUE;
constexpr const char* kToken = HUB_CLOUD_TOKEN_VALUE;
constexpr const char* kPath = "/api/ingest";
constexpr size_t kEventSlots = 8;  // "# cloud:" lines waiting for loop() to print them

struct EventMsg {
  CloudEvent event;
  int32_t code;  // the result that caused it
};

CloudSay gSay = nullptr;
bool gEnabled = false;  // host and token usable and the task started
char gBoot[kCloudBootLen + 1] = {};
uint32_t gSeq = 0;
uint32_t gLastClose = 0;

CloudBatch gBatch;  // loop() only
char gSlots[kCloudSlots][kCloudBodyMax];
size_t gSlotLen[kCloudSlots] = {};
QueueHandle_t gFree = nullptr;    // indices loop() may fill
QueueHandle_t gReady = nullptr;   // indices waiting for the task, oldest first
QueueHandle_t gEvents = nullptr;  // EventMsg, task -> loop()
TaskHandle_t gTask = nullptr;

// Written by the task (or loop() where noted), read by loop().
std::atomic<bool> gNetUp{false};  // written by loop()
std::atomic<int32_t> gLastCode{0};  // last HTTP status, or a negative HTTPClient error
std::atomic<uint32_t> gOk{0};
std::atomic<uint32_t> gFail{0};
std::atomic<uint32_t> gDroppedBatches{0};  // loop() and task
std::atomic<uint32_t> gRttMs{0};
std::atomic<uint32_t> gBatchBytes{0};
std::atomic<uint32_t> gReplyDrops{0};  // connections dropped because a reply body was not read whole

void say(const char* fmt, ...) __attribute__((format(printf, 1, 2)));
void say(const char* fmt, ...) {
  if (!gSay) return;
  char text[200];
  va_list args;
  va_start(args, fmt);
  vsnprintf(text, sizeof text, fmt, args);
  va_end(args);
  gSay(text);
}

void reasonText(int32_t code, char* out, size_t cap) {
  switch (code) {
    case HTTPC_ERROR_CONNECTION_REFUSED: snprintf(out, cap, "connect or TLS failed"); return;
    case HTTPC_ERROR_SEND_HEADER_FAILED: snprintf(out, cap, "send header failed"); return;
    case HTTPC_ERROR_SEND_PAYLOAD_FAILED: snprintf(out, cap, "send body failed"); return;
    case HTTPC_ERROR_NOT_CONNECTED: snprintf(out, cap, "not connected"); return;
    case HTTPC_ERROR_CONNECTION_LOST: snprintf(out, cap, "connection lost"); return;
    case HTTPC_ERROR_NO_HTTP_SERVER: snprintf(out, cap, "no HTTP server"); return;
    case HTTPC_ERROR_TOO_LESS_RAM: snprintf(out, cap, "out of memory"); return;
    case HTTPC_ERROR_READ_TIMEOUT: snprintf(out, cap, "response timeout"); return;
    default: break;
  }
  if (code > 0) snprintf(out, cap, "http %ld", static_cast<long>(code));
  else snprintf(out, cap, "error %ld", static_cast<long>(code));
}

void releaseSlot(uint8_t idx) {
  if (xQueueSend(gFree, &idx, 0) != pdTRUE) {
    // Cannot happen (the free queue holds every index); counted so it would show.
    gDroppedBatches.fetch_add(1);
  }
}

// Reads the reply body ourselves: at most kCloudReplyMaxBytes, one kCloudReplyDeadlineMs deadline,
// non-blocking reads (ssl_client.cpp sets O_NONBLOCK on the socket). Returns true only when the
// whole declared body was consumed, so the kept-alive connection starts the next request clean.
bool drainReply(HTTPClient& http, NetworkClientSecure& client) {
  CloudReplyDrain drain;
  drain.begin(http.getSize(), millis());
  uint8_t sink[64];
  for (;;) {
    const int avail = client.available();
    const CloudReplyDrain::Step step = drain.check(millis(), avail > 0 || client.connected());
    if (step == CloudReplyDrain::Step::Done) return true;
    if (step == CloudReplyDrain::Step::Abort) return false;
    if (avail <= 0) {
      vTaskDelay(pdMS_TO_TICKS(5));
      continue;
    }
    size_t n = drain.want(static_cast<size_t>(avail));
    if (n > sizeof sink) n = sizeof sink;
    const int got = client.read(sink, n);
    if (got <= 0) return false;
    drain.consumed(static_cast<size_t>(got));
  }
}

// One POST. Returns the HTTP status, or a negative HTTPClient error code. A reply body that was
// not read whole (no Content-Length, over 256 bytes, or too slow) costs the connection, not the
// batch: the status stands and the next batch reconnects.
int postOnce(HTTPClient& http, NetworkClientSecure& client, const String& auth, uint8_t idx) {
  if (!http.begin(client, kHost, kCloudPort, kPath, true)) return HTTPC_ERROR_CONNECTION_REFUSED;
  http.addHeader("Authorization", auth);
  http.addHeader("Content-Type", "application/json");
  const int code = http.POST(reinterpret_cast<uint8_t*>(gSlots[idx]), gSlotLen[idx]);
  if (code > 0 && !drainReply(http, client)) {
    gReplyDrops.fetch_add(1);
    http.end();
    client.stop();
    return code;
  }
  http.end();  // keeps the TLS connection open when the server allows keep-alive
  return code;
}

void postEvent(CloudEvent event, int code) {
  if (event == CloudEvent::None) return;
  const EventMsg msg{event, code};
  xQueueSend(gEvents, &msg, 0);  // full (loop() stalled 8 events behind): the line is skipped
}

void uploadTask(void*) {
  NetworkClientSecure client;
  client.setCACertBundle(kCloudCrtBundleStart, static_cast<size_t>(kCloudCrtBundleEnd - kCloudCrtBundleStart));
  client.setHandshakeTimeout(kCloudHandshakeTimeoutS);  // seconds (NetworkClientSecure.cpp: * 1000)
  HTTPClient http;
  http.setReuse(true);
  http.setConnectTimeout(kCloudConnectTimeoutMs);
  http.setTimeout(kCloudResponseTimeoutMs);
  const String auth = String("Bearer ") + kToken;
  CloudHealth health;

  int held = -1;  // slot index this task owns, or -1
  unsigned tries = 0;
  for (;;) {
    if (held < 0) {
      uint8_t idx = 0;
      if (xQueueReceive(gReady, &idx, pdMS_TO_TICKS(500)) != pdTRUE) continue;
      held = idx;
      tries = 0;
    }
    if (!gNetUp.load()) {  // no hotspot join: hold the batch, touch nothing
      if (client.connected()) client.stop();
      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }
    const uint32_t t0 = millis();
    const int code = postOnce(http, client, auth, static_cast<uint8_t>(held));
    gRttMs.store(millis() - t0);
    gBatchBytes.store(gSlotLen[held]);
    gLastCode.store(code);
    postEvent(health.onResult(code), code);
    if (code == kCloudHttpAccepted) {
      gOk.fetch_add(1);
      releaseSlot(static_cast<uint8_t>(held));
      held = -1;
      continue;
    }
    gFail.fetch_add(1);
    client.stop();
    if (code == kCloudHttpRefused) {
      // Token refused: give the batch back (it is dropped, not retried) and hold no slot while
      // waiting, so loop() keeps closing batches and drops the oldest waiting ones as usual.
      gDroppedBatches.fetch_add(1);
      releaseSlot(static_cast<uint8_t>(held));
      held = -1;
      vTaskDelay(pdMS_TO_TICKS(kCloudRefusedRetryMs));
      continue;
    }
    if (++tries >= 2) {  // sent twice: drop it
      gDroppedBatches.fetch_add(1);
      releaseSlot(static_cast<uint8_t>(held));
      held = -1;
    } else {
      vTaskDelay(pdMS_TO_TICKS(kCloudBatchEveryMs));  // the same batch again on the next cycle
    }
  }
}

// loop(): a slot to close the next batch into, or -1 (then the batch keeps collecting).
int takeSlot() {
  uint8_t idx = 0;
  if (xQueueReceive(gFree, &idx, 0) == pdTRUE) return idx;
  if (xQueueReceive(gReady, &idx, 0) == pdTRUE) {  // all busy: the oldest waiting batch goes
    gDroppedBatches.fetch_add(1);
    return idx;
  }
  return -1;
}

void reportEvents() {
  EventMsg msg;
  char reason[40];
  while (xQueueReceive(gEvents, &msg, 0) == pdTRUE) {
    switch (msg.event) {
      case CloudEvent::FirstAccepted: say("# cloud: first batch accepted"); break;
      case CloudEvent::Recovered: say("# cloud: upload recovered"); break;
      case CloudEvent::Failing:
        reasonText(msg.code, reason, sizeof reason);
        say("# cloud: upload failing (%s)", reason);
        break;
      case CloudEvent::Refused:
        say("# cloud: token refused (401), retrying in %lu s",
            static_cast<unsigned long>(kCloudRefusedRetryMs / 1000));
        break;
      default: break;
    }
  }
}

}  // namespace

void cloudBegin(CloudSay sayFn) {
  gSay = sayFn;
  makeCloudBootId(esp_random(), esp_random(), gBoot);
  const CloudConfig config = checkCloudConfig(kHost, kToken);
  if (config != CloudConfig::Usable) {
    say("# cloud: secrets.h has no HUB_CLOUD_HOST / HUB_CLOUD_TOKEN, upload off");
    if (config == CloudConfig::Invalid)
      say("# cloud: (values present but not usable: host name only, no https:// or path; token 32-512 "
          "characters, no spaces)");
    return;
  }
  gFree = xQueueCreate(kCloudSlots, sizeof(uint8_t));
  gReady = xQueueCreate(kCloudSlots, sizeof(uint8_t));
  gEvents = xQueueCreate(kEventSlots, sizeof(EventMsg));
  if (!gFree || !gReady || !gEvents) {
    say("# cloud: queue create failed, upload off");
    return;
  }
  for (uint8_t i = 0; i < kCloudSlots; ++i) xQueueSend(gFree, &i, 0);
  if (xTaskCreatePinnedToCore(uploadTask, "cloud", kCloudTaskStackBytes, nullptr, kCloudTaskPriority, &gTask,
                              kCloudTaskCore) != pdPASS) {
    say("# cloud: upload task create failed (heap), upload off");
    return;
  }
  gEnabled = true;
  say("# cloud: upload to %s, 1 batch a second (boot id %s)", kHost, gBoot);
}

void cloudTeeLine(const char* line, size_t len) {
  if (gEnabled) gBatch.addLine(line, len);
}

void cloudSetScan(uint32_t ms, const uint16_t* mm) {
  if (gEnabled) gBatch.setScan(ms, mm);
}

void cloudPump(uint32_t now, bool joined) {
  if (!gEnabled) return;
  gNetUp.store(joined);
  reportEvents();
  if (now - gLastClose < kCloudBatchEveryMs) return;
  gLastClose = now;
  if (gBatch.empty()) return;
  const int idx = takeSlot();
  if (idx < 0) return;
  const size_t n = gBatch.close(gBoot, gSeq, gSlots[idx], sizeof gSlots[idx]);
  if (!n) {  // cannot happen: the slot holds kCloudBodyMax bytes
    gBatch.clear();
    gDroppedBatches.fetch_add(1);
    releaseSlot(static_cast<uint8_t>(idx));
    return;
  }
  gSlotLen[idx] = n;
  ++gSeq;
  const uint8_t i = static_cast<uint8_t>(idx);
  if (xQueueSend(gReady, &i, 0) != pdTRUE) {  // cannot happen: the ready queue holds every index
    gDroppedBatches.fetch_add(1);
    releaseSlot(i);
  }
}

void cloudDiag() {
  if (!gEnabled) return;
  const unsigned long stackMin = gTask ? uxTaskGetStackHighWaterMark(gTask) : 0;  // bytes on ESP-IDF
  say("# diag cloud ok=%lu fail=%lu dropped_batches=%lu dropped_lines=%lu last_status=%ld rtt_ms=%lu "
      "batch_bytes=%lu heap_min=%lu stack_min=%lu reply_drops=%lu",
      static_cast<unsigned long>(gOk.load()), static_cast<unsigned long>(gFail.load()),
      static_cast<unsigned long>(gDroppedBatches.load()), static_cast<unsigned long>(gBatch.droppedLines),
      static_cast<long>(gLastCode.load() > 0 ? gLastCode.load() : 0), static_cast<unsigned long>(gRttMs.load()),
      static_cast<unsigned long>(gBatchBytes.load()), static_cast<unsigned long>(ESP.getMinFreeHeap()), stackMin,
      static_cast<unsigned long>(gReplyDrops.load()));
}

}  // namespace hub
#endif
