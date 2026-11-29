// HUB_CLOUD: the batch body posted to /api/ingest (src/core/cloud_batch.*).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <string>
#include <vector>

#include "../../src/core/cloud_batch.h"
#include "../../src/core/json_out.h"
#include "../../src/secrets.example.h"  // the shipped placeholders, never src/secrets.h
#include "test_helpers.h"

using namespace hub;

namespace {

constexpr const char* kBoot = "Ab3dE6gH";

// Bodies written here are re-checked by python3's json parser in the Makefile.
void emitCloudSample(const char* body) {
  const char* path = getenv("HUB_CLOUD_SAMPLES");
  if (!path) return;
  FILE* f = fopen(path, "a");
  if (!f) return;
  fputs(body, f);
  fputc('\n', f);
  fclose(f);
}

void add(CloudBatch& b, const std::string& s) { b.addLine(s.data(), s.size()); }

// Independent decoder (RFC 4648 table), so the test does not trust the encoder under test.
std::vector<uint8_t> b64decode(const std::string& s, bool* ok) {
  *ok = s.size() % 4 == 0;
  std::vector<uint8_t> out;
  auto val = [](char c) -> int {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
  };
  for (size_t i = 0; *ok && i < s.size(); i += 4) {
    int v[4];
    int pad = 0;
    for (int j = 0; j < 4; ++j) {
      if (s[i + j] == '=') {
        v[j] = 0;
        ++pad;
      } else {
        v[j] = val(s[i + j]);
        if (v[j] < 0 || pad) *ok = false;
      }
    }
    const uint32_t w = (v[0] << 18) | (v[1] << 12) | (v[2] << 6) | v[3];
    out.push_back(static_cast<uint8_t>(w >> 16));
    if (pad < 2) out.push_back(static_cast<uint8_t>(w >> 8));
    if (pad < 1) out.push_back(static_cast<uint8_t>(w));
  }
  return out;
}

std::string between(const std::string& s, const std::string& open, const std::string& close) {
  const size_t a = s.find(open);
  if (a == std::string::npos) return "";
  const size_t b = s.find(close, a + open.size());
  if (b == std::string::npos) return "";
  return s.substr(a + open.size(), b - a - open.size());
}

size_t countOf(const std::string& s, const std::string& what) {
  size_t n = 0;
  for (size_t at = s.find(what); at != std::string::npos; at = s.find(what, at + 1)) ++n;
  return n;
}

std::string radarLine(uint32_t ms) {
  return "{\"t\":\"radar\",\"ms\":" + std::to_string(ms) +
         ",\"node\":1,\"occ\":\"occupied\",\"why\":0,\"heart\":71.4,\"breath\":15.0,\"dist_mm\":1200,"
         "\"tx_mm\":-300,\"ty_mm\":900,\"targets\":1,\"motion\":12,\"frames\":44}\n";
}

std::string closeToString(CloudBatch& b, uint32_t seq, size_t* lenOut = nullptr) {
  static char body[kCloudBodyMax];
  const size_t n = b.close(kBoot, seq, body, sizeof body);
  if (lenOut) *lenOut = n;
  if (n) emitCloudSample(body);
  return n ? std::string(body, n) : std::string();
}

}  // namespace

TEST(cloud_config_checks) {
  const std::string token(32, 'x');
  CHECK(checkCloudConfig("", token.c_str()) == CloudConfig::Missing);
  CHECK(checkCloudConfig("presense.vercel.app", "") == CloudConfig::Missing);
  CHECK(checkCloudConfig(nullptr, token.c_str()) == CloudConfig::Missing);
  CHECK(checkCloudConfig(HUB_CLOUD_HOST, HUB_CLOUD_TOKEN) == CloudConfig::Placeholder);  // secrets.example.h
  CHECK(checkCloudConfig("example.vercel.app", token.c_str()) == CloudConfig::Placeholder);
  CHECK(checkCloudConfig("presense.vercel.app", HUB_CLOUD_PLACEHOLDER_TOKEN) == CloudConfig::Placeholder);
  CHECK(checkCloudConfig("presense.vercel.app", token.c_str()) == CloudConfig::Usable);
  CHECK(checkCloudConfig("presense.vercel.app", std::string(31, 'x').c_str()) == CloudConfig::Invalid);
  CHECK(checkCloudConfig("https://presense.vercel.app", token.c_str()) == CloudConfig::Invalid);
  CHECK(checkCloudConfig("presense.vercel.app/api", token.c_str()) == CloudConfig::Invalid);
  CHECK(checkCloudConfig("presense.vercel.app:443", token.c_str()) == CloudConfig::Invalid);
  CHECK(checkCloudConfig("presense.vercel.app", (std::string(32, 'x') + " y").c_str()) == CloudConfig::Invalid);
}

TEST(cloud_boot_id_is_8_alnum) {
  char id[kCloudBootLen + 1];
  makeCloudBootId(0, 0, id);
  CHECK(cloudBootIdValid(id));
  makeCloudBootId(0xFFFFFFFFu, 0xFFFFFFFFu, id);
  CHECK(cloudBootIdValid(id) && strlen(id) == 8);
  char other[kCloudBootLen + 1];
  makeCloudBootId(0x12345678u, 0x9ABCDEF0u, other);
  CHECK(cloudBootIdValid(other) && strcmp(id, other) != 0);
  CHECK(!cloudBootIdValid("short"));
  CHECK(!cloudBootIdValid("toolong12"));
  CHECK(!cloudBootIdValid("abc-efgh"));
  CHECK(!cloudBootIdValid(nullptr));
}

TEST(cloud_base64_rfc4648_vectors) {
  char out[16];
  const char* in[] = {"", "f", "fo", "foo", "foob", "fooba", "foobar"};
  const char* want[] = {"", "Zg==", "Zm8=", "Zm9v", "Zm9vYg==", "Zm9vYmE=", "Zm9vYmFy"};
  for (int i = 0; i < 7; ++i) {
    const size_t n = base64Encode(reinterpret_cast<const uint8_t*>(in[i]), strlen(in[i]), out, sizeof out);
    CHECK(n == strlen(want[i]) && memcmp(out, want[i], n) == 0);
  }
  CHECK(base64Encode(reinterpret_cast<const uint8_t*>("foobar"), 6, out, 7) == 0);  // needs 8
}

TEST(cloud_envelope_and_line_order) {
  CloudBatch b;
  add(b, "{\"t\":\"status\",\"ms\":1000,\"lidar\":false}\n");
  add(b, "# diag lidar good=1\n");
  add(b, radarLine(1100));
  add(b, "{\"t\":\"door\",\"ms\":1200,\"door\":1}\n");
  add(b, radarLine(1300));
  CHECK(b.lineCount() == 4);
  const std::string body = closeToString(b, 7);
  const std::string want = std::string("{\"v\":1,\"device\":\"hub-1\",\"boot\":\"Ab3dE6gH\",\"seq\":7,\"lines\":[") +
                           "{\"t\":\"status\",\"ms\":1000,\"lidar\":false}," + radarLine(1100).substr(0, radarLine(1100).size() - 1) +
                           ",{\"t\":\"door\",\"ms\":1200,\"door\":1}," +
                           radarLine(1300).substr(0, radarLine(1300).size() - 1) + "]}";
  CHECK(body == want);
  CHECK(body.find('\n') == std::string::npos);
  CHECK(b.empty());
}

TEST(cloud_hash_and_scan_lines_never_plain) {
  CloudBatch b;
  uint16_t mm[kScanBins];
  for (int i = 0; i < kScanBins; ++i) mm[i] = static_cast<uint16_t>(i * 7);
  char scanLine[kScanLineMax];
  const size_t n = formatScan(scanLine, sizeof scanLine, 5000, mm);
  CHECK(n > 0);
  b.addLine(scanLine, n);  // emit() tees the plain scan line too; it must be skipped
  add(b, "# net: joined ip=1.2.3.4\n");
  add(b, "#\n");
  CHECK(b.empty());
  add(b, "{\"t\":\"status\",\"ms\":5001}\n");
  b.setScan(5000, mm);
  const std::string body = closeToString(b, 0);
  CHECK(body.find("\"mm\"") == std::string::npos);
  CHECK(body.find('#') == std::string::npos);
  CHECK(countOf(body, "\"t\":\"scan\"") == 1);
  CHECK(countOf(body, "\"d64\"") == 1);
}

TEST(cloud_rejects_non_objects) {
  CloudBatch b;
  add(b, "garbage\n");
  add(b, "{\"t\":\"radar\"\n");  // cut line
  add(b, "{" + std::string(kCloudLineMaxBytes, 'x') + "}\n");
  add(b, "\n");
  CHECK(b.empty());
  CHECK(b.rejectedLines == 3);
}

TEST(cloud_d64_round_trips_a_known_scan) {
  CloudBatch b;
  uint16_t mm[kScanBins];
  for (int i = 0; i < kScanBins; ++i) mm[i] = static_cast<uint16_t>((i * 2731u + 17u) % 65536u);
  mm[0] = 0;
  mm[719] = 0xFFFF;
  b.setScan(123456, mm);
  const std::string body = closeToString(b, 3);
  CHECK(body.find("{\"t\":\"scan\",\"ms\":123456,\"d64\":\"") != std::string::npos);
  const std::string d64 = between(body, "\"d64\":\"", "\"");
  CHECK(d64.size() == 1920);
  bool ok = false;
  const std::vector<uint8_t> raw = b64decode(d64, &ok);
  CHECK(ok);
  CHECK(raw.size() == 1440);
  bool same = raw.size() == 1440;
  for (int i = 0; same && i < kScanBins; ++i)
    same = raw[2 * i] == (mm[i] & 0xFF) && raw[2 * i + 1] == (mm[i] >> 8);
  CHECK(same);
  // The scan-only batch holds exactly one line.
  CHECK(body.find("\"lines\":[{\"t\":\"scan\"") != std::string::npos);
  CHECK(body.size() > 4 && body.compare(body.size() - 4, 4, "\"}]}") == 0);
}

TEST(cloud_latest_scan_only_and_none_after_close) {
  CloudBatch b;
  uint16_t a[kScanBins] = {};
  uint16_t c[kScanBins] = {};
  a[0] = 1111;
  c[0] = 2222;
  b.setScan(100, a);
  b.setScan(200, c);  // only the most recent scan is sent
  add(b, "{\"t\":\"status\",\"ms\":200}\n");
  const std::string first = closeToString(b, 0);
  CHECK(countOf(first, "\"t\":\"scan\"") == 1);
  CHECK(first.find("\"ms\":200,\"d64\"") != std::string::npos);
  add(b, "{\"t\":\"status\",\"ms\":1200}\n");
  const std::string second = closeToString(b, 1);
  CHECK(second == "{\"v\":1,\"device\":\"hub-1\",\"boot\":\"Ab3dE6gH\",\"seq\":1,\"lines\":[{\"t\":\"status\",\"ms\":1200}]}");
  // Nothing at all since the last close: no body, seq not used.
  char body[64];
  CHECK(b.empty());
  CHECK(b.close(kBoot, 2, body, sizeof body) == 0);
}

TEST(cloud_line_cap_drops_oldest_and_counts) {
  CloudBatch b;
  for (uint32_t i = 0; i < 45; ++i) add(b, "{\"t\":\"door\",\"ms\":" + std::to_string(i) + "}\n");
  CHECK(b.lineCount() == kCloudMaxPlainLines);
  CHECK(b.droppedLines == 45 - kCloudMaxPlainLines);
  uint16_t mm[kScanBins] = {};
  b.setScan(9, mm);
  const std::string body = closeToString(b, 0);
  CHECK(countOf(body, "{\"t\":") == kCloudMaxLines);  // 39 plain + 1 scan = 40
  CHECK(body.find("{\"t\":\"door\",\"ms\":5}") == std::string::npos);  // 0..5 dropped
  CHECK(body.find("{\"t\":\"door\",\"ms\":6}") != std::string::npos);
  CHECK(body.find("{\"t\":\"door\",\"ms\":44}") != std::string::npos);
}

TEST(cloud_store_full_drops_oldest_and_counts) {
  CloudBatch b;
  // 700-byte objects: 5 fit in 4096 bytes, the 6th pushes the first out.
  for (int i = 0; i < 6; ++i) {
    std::string line = "{\"t\":\"status\",\"ms\":" + std::to_string(i) + ",\"pad\":\"";
    line += std::string(700 - line.size() - 2, 'p') + "\"}\n";
    add(b, line);
  }
  CHECK(b.lineCount() == 5);
  CHECK(b.droppedLines == 1);
  const std::string body = closeToString(b, 0);
  CHECK(body.find("\"ms\":0,") == std::string::npos);
  CHECK(body.find("\"ms\":1,") != std::string::npos && body.find("\"ms\":5,") != std::string::npos);
}

TEST(cloud_small_buffer_fails_safely_and_keeps_batch) {
  CloudBatch b;
  add(b, radarLine(1));
  uint16_t mm[kScanBins] = {};
  b.setScan(1, mm);
  std::vector<char> buf(400 + 16, '\x5A');  // body needs ~2.2 kB; 16 guard bytes after cap
  CHECK(b.close(kBoot, 0, buf.data(), 400) == 0);
  bool guardIntact = true;
  for (size_t i = 400; i < buf.size(); ++i) guardIntact = guardIntact && buf[i] == '\x5A';
  CHECK(guardIntact);
  CHECK(b.lineCount() == 1 && b.hasScan());  // kept for a buffer that fits
  CHECK(b.close("bad", 0, buf.data(), buf.size()) == 0);  // invalid boot id
  CHECK(b.close(kBoot, 0, nullptr, 100) == 0);
  size_t n = 0;
  const std::string body = closeToString(b, 0, &n);
  CHECK(n > 400 && body.size() == n);
  // Exactly-sized buffer: n bytes + NUL fit, n bytes alone do not.
  add(b, radarLine(2));
  std::vector<char> exact(1024);
  size_t need = 0;
  {
    CloudBatch probe;
    add(probe, radarLine(2));
    char big[1024];
    need = probe.close(kBoot, 1, big, sizeof big);
  }
  CHECK(need > 0 && need < exact.size());
  CHECK(b.close(kBoot, 1, exact.data(), need) == 0);
  CHECK(b.close(kBoot, 1, exact.data(), need + 1) == need);
}

TEST(cloud_worst_case_body_fits_kCloudBodyMax) {
  CloudBatch b;
  // Fill the 39 slots with the store fully used: 39 lines whose lengths sum to 4096.
  const size_t base = kCloudLineStoreBytes / kCloudMaxPlainLines;  // 105
  size_t total = 0;
  for (size_t i = 0; i < kCloudMaxPlainLines; ++i) {
    size_t len = base + (i < kCloudLineStoreBytes % kCloudMaxPlainLines ? 1 : 0);
    std::string line = "{\"t\":\"door\",\"ms\":4294967295,\"x\":\"";
    line += std::string(len - line.size() - 2, 'x') + "\"}";
    total += line.size();
    add(b, line + "\n");
  }
  CHECK(total == kCloudLineStoreBytes);
  CHECK(b.droppedLines == 0 && b.lineCount() == kCloudMaxPlainLines);
  uint16_t mm[kScanBins];
  for (int i = 0; i < kScanBins; ++i) mm[i] = 0xFFFF;
  b.setScan(0xFFFFFFFFu, mm);
  static char body[kCloudBodyMax];
  const size_t n = b.close("ZZZZZZZZ", 0xFFFFFFFFu, body, sizeof body);
  CHECK(n > 0 && n < kCloudBodyMax);
  printf("  worst-case batch body: %zu bytes (buffer kCloudBodyMax = %zu)\n", n, kCloudBodyMax);
  emitCloudSample(body);
}
