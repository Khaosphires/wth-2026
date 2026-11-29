// Wi-Fi hotspot for the hub_s3_n16r8_wifi build (HUB_NET=1). Commit-safe: placeholders only.
//
// Copy this file to src/secrets.h (git-ignored, never committed) and type the
// hotspot's name and password into the copy yourself:
//   cp src/secrets.example.h src/secrets.h
// The firmware never prints either value. While the placeholders below are still in place it
// prints "# net: secrets.h still has placeholder values" at boot and never tries to join.
// The password must be 8 to 63 characters: the hub refuses to join an open hotspot.
#pragma once

#define HUB_WIFI_SSID "CHANGE_ME_HOTSPOT_NAME"
#define HUB_WIFI_PASS "CHANGE_ME_HOTSPOT_PASSWORD"

// Cloud upload, hub_s3_n16r8_cloud build only (HUB_CLOUD=1); the other builds ignore these two.
// HUB_CLOUD_HOST: the host name ONLY (no "https://", no path, no port), e.g. "presense-xyz.vercel.app".
// HUB_CLOUD_TOKEN: the ingest token the server expects as "Authorization: Bearer <token>",
// at least 32 characters, no spaces. The firmware prints the host name but never the token.
// Without these two lines, or with the placeholders below, or with a token shorter than 32
// characters, the cloud build prints "# cloud: secrets.h has no HUB_CLOUD_HOST / HUB_CLOUD_TOKEN,
// upload off" at boot and never uploads; everything else works as in the wifi build.
#define HUB_CLOUD_HOST "CHANGE_ME.vercel.app"
#define HUB_CLOUD_TOKEN "CHANGE_ME_CLOUD_TOKEN"
