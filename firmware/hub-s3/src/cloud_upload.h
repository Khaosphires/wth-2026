// HTTPS upload of the hub's lines to the cloud (HUB_CLOUD builds only). See cloud_upload.cpp.
#pragma once

#include "hub_config.h"

#if HUB_CLOUD
#include <stddef.h>
#include <stdint.h>

namespace hub {

// Prints one '#' diagnostic line (text without '#'-prefix handling or newline; the caller's
// emitter adds the newline). Called on the loop() task only.
using CloudSay = void (*)(const char* text);

// setup(), after the Wi-Fi setup: checks secrets.h, picks the boot id, starts the upload task
// (only when the host and token are usable) and prints the "# cloud:" boot line.
void cloudBegin(CloudSay say);
// emit(): every whole line the hub prints. '#' and scan lines are skipped by the batch builder.
void cloudTeeLine(const char* line, size_t len);
// Where a scan line is formatted: the raw 720 distances of that scan.
void cloudSetScan(uint32_t ms, const uint16_t* mm);
// loop(): closes a batch every second, hands it to the upload task without waiting, and prints
// state changes. joined = the hotspot join is up.
void cloudPump(uint32_t now, bool joined);
// With the other "# diag" lines every 10 s.
void cloudDiag();

}  // namespace hub
#endif
