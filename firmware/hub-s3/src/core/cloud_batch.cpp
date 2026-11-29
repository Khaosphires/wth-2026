#include "cloud_batch.h"

#include <string.h>

namespace hub {

namespace {

constexpr char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
constexpr char kAlnum[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
constexpr size_t kAlnumCount = sizeof kAlnum - 1;  // 62

bool startsWith(const char* s, size_t n, const char* prefix) {
  const size_t p = strlen(prefix);
  return n >= p && memcmp(s, prefix, p) == 0;
}

bool isAlnum(char c) { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'); }

// Bounded appender into the caller's body buffer; remembers overflow instead of writing past cap.
class Out {
 public:
  Out(char* buf, size_t cap) : buf_(buf), cap_(cap) {}
  void bytes(const char* s, size_t n) {
    if (overflow_ || n > cap_ - len_) {
      overflow_ = true;
      return;
    }
    memcpy(buf_ + len_, s, n);
    len_ += n;
  }
  void str(const char* s) { bytes(s, strlen(s)); }
  void u32(uint32_t v) {
    char tmp[10];
    size_t n = 0;
    do {
      tmp[n++] = static_cast<char>('0' + v % 10);
      v /= 10;
    } while (v);
    char rev[10];
    for (size_t i = 0; i < n; ++i) rev[i] = tmp[n - 1 - i];
    bytes(rev, n);
  }
  // Space for n more bytes, or nullptr (and overflow) if they do not fit.
  char* reserve(size_t n) {
    if (overflow_ || n > cap_ - len_) {
      overflow_ = true;
      return nullptr;
    }
    char* p = buf_ + len_;
    len_ += n;
    return p;
  }
  // NUL-terminates; returns the length without the NUL, or 0 on overflow.
  size_t finish() {
    if (overflow_ || len_ >= cap_) return 0;
    buf_[len_] = '\0';
    return len_;
  }

 private:
  char* buf_;
  size_t cap_;
  size_t len_ = 0;
  bool overflow_ = false;
};

}  // namespace

CloudConfig checkCloudConfig(const char* host, const char* token) {
  if (!host || !token || !*host || !*token) return CloudConfig::Missing;
  if (strcmp(host, HUB_CLOUD_PLACEHOLDER_HOST) == 0 || strcmp(token, HUB_CLOUD_PLACEHOLDER_TOKEN) == 0 ||
      strcmp(host, "example.vercel.app") == 0)
    return CloudConfig::Placeholder;
  const size_t h = strlen(host);
  if (h > 253) return CloudConfig::Invalid;
  for (size_t i = 0; i < h; ++i) {
    const char c = host[i];
    if (!(isAlnum(c) || c == '.' || c == '-')) return CloudConfig::Invalid;  // no scheme, port or path
  }
  const size_t t = strlen(token);
  if (t < 32 || t > 512) return CloudConfig::Invalid;
  for (size_t i = 0; i < t; ++i) {
    const char c = token[i];
    if (c <= ' ' || c > '~') return CloudConfig::Invalid;  // goes into an HTTP header as is
  }
  return CloudConfig::Usable;
}

void makeCloudBootId(uint32_t r1, uint32_t r2, char out[kCloudBootLen + 1]) {
  uint64_t r = (static_cast<uint64_t>(r1) << 32) | r2;
  for (size_t i = 0; i < kCloudBootLen; ++i) {
    out[i] = kAlnum[r % kAlnumCount];
    r /= kAlnumCount;
  }
  out[kCloudBootLen] = '\0';
}

bool cloudBootIdValid(const char* boot) {
  if (!boot) return false;
  for (size_t i = 0; i < kCloudBootLen; ++i)
    if (!isAlnum(boot[i])) return false;
  return boot[kCloudBootLen] == '\0';
}

size_t base64Encode(const uint8_t* in, size_t n, char* out, size_t cap) {
  if (n > kBase64MaxInput || !out || (n && !in)) return 0;
  const size_t need = ((n + 2) / 3) * 4;
  if (need > cap) return 0;
  size_t o = 0;
  size_t i = 0;
  for (; i + 3 <= n; i += 3) {
    const uint32_t v = (static_cast<uint32_t>(in[i]) << 16) | (static_cast<uint32_t>(in[i + 1]) << 8) | in[i + 2];
    out[o++] = kB64[(v >> 18) & 63];
    out[o++] = kB64[(v >> 12) & 63];
    out[o++] = kB64[(v >> 6) & 63];
    out[o++] = kB64[v & 63];
  }
  if (n - i == 1) {
    const uint32_t v = static_cast<uint32_t>(in[i]) << 16;
    out[o++] = kB64[(v >> 18) & 63];
    out[o++] = kB64[(v >> 12) & 63];
    out[o++] = '=';
    out[o++] = '=';
  } else if (n - i == 2) {
    const uint32_t v = (static_cast<uint32_t>(in[i]) << 16) | (static_cast<uint32_t>(in[i + 1]) << 8);
    out[o++] = kB64[(v >> 18) & 63];
    out[o++] = kB64[(v >> 12) & 63];
    out[o++] = kB64[(v >> 6) & 63];
    out[o++] = '=';
  }
  return o;
}

void CloudBatch::dropOldest() {
  if (!count_) return;
  const size_t first = len_[0];
  memmove(store_, store_ + first, used_ - first);
  memmove(len_, len_ + 1, (count_ - 1) * sizeof len_[0]);
  used_ -= first;
  --count_;
  ++droppedLines;
}

void CloudBatch::addLine(const char* line, size_t len) {
  if (!line || !len) return;
  if (line[0] == '#') return;                           // diagnostics never go to the cloud
  while (len && (line[len - 1] == '\n' || line[len - 1] == '\r')) --len;
  if (!len) return;
  if (startsWith(line, len, "{\"t\":\"scan\"")) return;  // the scan travels as d64 instead
  if (line[0] != '{' || line[len - 1] != '}' || len > kCloudLineMaxBytes) {
    ++rejectedLines;
    return;
  }
  while (count_ == kCloudMaxPlainLines || len > kCloudLineStoreBytes - used_) dropOldest();
  memcpy(store_ + used_, line, len);
  len_[count_++] = static_cast<uint16_t>(len);
  used_ += len;
}

void CloudBatch::setScan(uint32_t ms, const uint16_t* mm) {
  if (!mm) return;
  memcpy(scan_, mm, sizeof scan_);
  scanMs_ = ms;
  haveScan_ = true;
}

void CloudBatch::clear() {
  count_ = 0;
  used_ = 0;
  haveScan_ = false;
}

size_t CloudBatch::close(const char* boot, uint32_t seq, char* out, size_t cap) {
  if (!out || !cap || empty() || !cloudBootIdValid(boot)) return 0;
  Out w(out, cap);
  w.str("{\"v\":1,\"device\":\"hub-1\",\"boot\":\"");
  w.str(boot);
  w.str("\",\"seq\":");
  w.u32(seq);
  w.str(",\"lines\":[");
  size_t at = 0;
  for (size_t i = 0; i < count_; ++i) {
    if (i) w.str(",");
    w.bytes(store_ + at, len_[i]);
    at += len_[i];
  }
  if (haveScan_) {
    if (count_) w.str(",");
    w.str("{\"t\":\"scan\",\"ms\":");
    w.u32(scanMs_);
    w.str(",\"d64\":\"");
    // Encoded 3 bytes at a time straight from the uint16 array (little-endian on the wire,
    // whatever the host order), so loop() needs no 1440-byte temporary on its stack.
    // 1440 = 3 * 480: no padding is ever needed for a whole scan.
    static_assert(kCloudScanBytes % 3 == 0, "scan bytes must be a multiple of 3");
    char* d = w.reserve(kCloudD64Len);
    for (size_t k = 0; d && k < kCloudScanBytes; k += 3) {
      uint8_t b[3];
      for (size_t j = 0; j < 3; ++j) {
        const uint16_t v = scan_[(k + j) / 2];
        b[j] = static_cast<uint8_t>(((k + j) & 1) ? v >> 8 : v & 0xFF);
      }
      base64Encode(b, 3, d + (k / 3) * 4, 4);
    }
    w.str("\"}");
  }
  w.str("]}");
  const size_t n = w.finish();
  if (n) clear();
  return n;
}

}  // namespace hub
