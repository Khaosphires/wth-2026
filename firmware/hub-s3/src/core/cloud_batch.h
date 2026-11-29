// Cloud upload batches (HUB_CLOUD builds). Pure C++: no Arduino, no heap, host-tested.
//
// The hub collects, between two closes, every status, radar and door line it emitted (whole
// lines, exactly as printed, trailing newline stripped) plus the LATEST LiDAR scan, and on
// close() writes one JSON body for POST /api/ingest:
//
//   {"v":1,"device":"hub-1","boot":"<8 x A-Za-z0-9>","seq":<uint32>,"lines":[ ...1..40 objects... ]}
//
// The scan, when one arrived since the previous close, is the last element of "lines":
//   {"t":"scan","ms":<hub ms>,"d64":"<base64 of 720 little-endian uint16 mm, 1440 bytes>"}
// '#' lines and the plain scan lines (with "mm":[...]) never go into "lines".
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "scan_assembler.h"  // kScanBins

namespace hub {

#define HUB_CLOUD_PLACEHOLDER_HOST "CHANGE_ME.vercel.app"
#define HUB_CLOUD_PLACEHOLDER_TOKEN "CHANGE_ME_CLOUD_TOKEN"

constexpr size_t kCloudBootLen = 8;
constexpr size_t kCloudMaxLines = 40;                       // contract: 1..40 objects in "lines"
constexpr size_t kCloudMaxPlainLines = kCloudMaxLines - 1;  // one place kept for the scan line
// Plain-line store. Normal traffic in 1.2 s: ~5 radar lines (~190 B), 1-2 status lines (~150-250 B),
// a few door lines (~70 B) = about 1.5 kB. 4 kB is about 2.7x that.
constexpr size_t kCloudLineStoreBytes = 4096;
constexpr size_t kCloudLineMaxBytes = 768;  // longest line the hub prints besides a scan (kStatusLineMax)
constexpr size_t kCloudScanBytes = kScanBins * 2;              // 1440
constexpr size_t kCloudD64Len = ((kCloudScanBytes + 2) / 3) * 4;  // 1920
// {"v":1,"device":"hub-1","boot":"XXXXXXXX","seq":4294967295,"lines":[  ... ]}
constexpr size_t kCloudEnvelopeMax = 80;
// {"t":"scan","ms":4294967295,"d64":"<1920>"}
constexpr size_t kCloudScanLineMax = 40 + kCloudD64Len;
// Largest body close() can ever write (plus its terminating NUL): every plain line, one comma
// each, the scan line. A buffer of this size never makes close() fail.
constexpr size_t kCloudBodyMax = kCloudEnvelopeMax + kCloudLineStoreBytes + kCloudMaxLines + kCloudScanLineMax + 1;

enum class CloudConfig : uint8_t { Usable, Missing, Placeholder, Invalid };
// Usable: host is a bare host name (1..253 chars of [A-Za-z0-9.-], no scheme, no path) and the
// token is 32..512 printable ASCII characters without spaces. Missing: either value empty.
CloudConfig checkCloudConfig(const char* host, const char* token);

// Boot id: 8 characters from [A-Za-z0-9] derived from two random words. out gets a NUL too.
void makeCloudBootId(uint32_t r1, uint32_t r2, char out[kCloudBootLen + 1]);
bool cloudBootIdValid(const char* boot);

// Standard base64 with padding. Writes ((n+2)/3)*4 characters (no NUL); returns that count,
// or 0 when cap is too small or n is over kBase64MaxInput (so the length sum can never wrap).
constexpr size_t kBase64MaxInput = 4096;
size_t base64Encode(const uint8_t* in, size_t n, char* out, size_t cap);

class CloudBatch {
 public:
  // A whole line as emit() sees it (normally ending in '\n'). '#' lines and scan lines are
  // ignored; anything that is not one {...} object is ignored and counted in rejectedLines.
  void addLine(const char* line, size_t len);
  // The scan just formatted: its 720 distances and its ms. Replaces any earlier one.
  void setScan(uint32_t ms, const uint16_t* mm /* kScanBins */);

  bool empty() const { return count_ == 0 && !haveScan_; }
  size_t lineCount() const { return count_; }
  bool hasScan() const { return haveScan_; }

  // Writes the body (NUL-terminated) and starts a new, empty batch. Returns the body length
  // without the NUL. Returns 0, and keeps the batch, if the batch is empty, boot is not a valid
  // boot id or the body would not fit in cap.
  size_t close(const char* boot, uint32_t seq, char* out, size_t cap);
  void clear();

  uint32_t droppedLines = 0;   // oldest lines pushed out by a full store or the 39-line cap
  uint32_t rejectedLines = 0;  // not a {...} object, or longer than kCloudLineMaxBytes

 private:
  void dropOldest();

  char store_[kCloudLineStoreBytes] = {};
  uint16_t len_[kCloudMaxPlainLines] = {};
  size_t count_ = 0;
  size_t used_ = 0;
  uint16_t scan_[kScanBins] = {};
  uint32_t scanMs_ = 0;
  bool haveScan_ = false;
};

}  // namespace hub
