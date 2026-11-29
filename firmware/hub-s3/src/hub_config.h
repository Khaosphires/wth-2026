// Hub settings in one place. Pins and transports can be overridden with -D build flags.
#pragma once

#include <stdint.h>

#ifndef HUB_FW_VERSION
#define HUB_FW_VERSION "0.2.1"
#endif
#ifndef HUB_BUILD_ENV
#define HUB_BUILD_ENV "unknown"
#endif
#ifndef HUB_MEMORY_TYPE
#define HUB_MEMORY_TYPE "unknown"
#endif

// LiDAR TX -> this GPIO, read as UART1 RX. Nothing drives the LiDAR (TX pin not attached).
#ifndef HUB_LIDAR_RX_PIN
#define HUB_LIDAR_RX_PIN 18
#endif

// 1: the LiDAR comes in through its USB adapter (CP210x) on the S3's native USB socket,
// with the S3 as USB host. The laptop link must then use UART0 (the "COM" socket), so
// this needs ARDUINO_USB_CDC_ON_BOOT=0. 0: the LiDAR is wired to HUB_LIDAR_RX_PIN.
#ifndef HUB_LIDAR_USB
#define HUB_LIDAR_USB 0
#endif
// DTR level the hub sets on the adapter. Some YDLidar adapter boards gate the motor with
// DTR. 1 = asserted. If the LiDAR does not spin over USB, rebuild with 0.
#ifndef HUB_LIDAR_USB_DTR
#define HUB_LIDAR_USB_DTR 1
#endif
#if HUB_LIDAR_USB && defined(ARDUINO_USB_CDC_ON_BOOT) && ARDUINO_USB_CDC_ON_BOOT
#error "HUB_LIDAR_USB needs the native USB socket for the LiDAR: build with ARDUINO_USB_CDC_ON_BOOT=0 (laptop on UART0)"
#endif

// Laptop link baud on UART0 (builds with ARDUINO_USB_CDC_ON_BOOT=0). The contract's 921600 is the
// default. 921600 does not work through the GOOUUU board's CH340 bridge on a Mac
// (esptool and the JSON lines both fail; cause not determined), 460800 does.
#ifndef HUB_SERIAL_BAUD
#define HUB_SERIAL_BAUD 921600
#endif

// 1 (env hub_s3_n16r8_wifi): the hub also joins a Wi-Fi hotspot (src/secrets.h) and streams the
// same lines it prints on serial to one TCP client on HUB_NET_PORT. 0: no Wi-Fi join at all.
#ifndef HUB_NET
#define HUB_NET 0
#endif
#ifndef HUB_NET_PORT
#define HUB_NET_PORT 8788
#endif

// 1 (env hub_s3_n16r8_cloud): on top of HUB_NET, the hub posts its status, radar and door lines
// and the latest scan to HUB_CLOUD_HOST/api/ingest over HTTPS once a second (src/cloud_upload.*).
#ifndef HUB_CLOUD
#define HUB_CLOUD 0
#endif
#if HUB_CLOUD && !HUB_NET
#error "HUB_CLOUD needs HUB_NET (the upload goes out over the hotspot join): build with -DHUB_NET=1"
#endif

namespace hub {

constexpr int kLidarRxPin = HUB_LIDAR_RX_PIN;
constexpr int kLidarUart = 1;
constexpr uint32_t kLidarRxBufferBytes = 4096;   // ~266 ms of data at 153600 baud
constexpr uint32_t kLidarReadChunk = 512;
constexpr uint32_t kLidarMaxBytesPerLoop = 2048;
constexpr uint32_t kLidarAliveMs = 2000;         // contract: a valid scan in the last 2 s

constexpr uint32_t kSerialBaud = HUB_SERIAL_BAUD;  // contract section A (ignored by native USB CDC)
constexpr uint32_t kSerialTxBufferBytes = 8192;  // driver ring; we never write more than it can take
constexpr uint32_t kStatusEveryMs = 1000;
constexpr uint32_t kDiagEveryMs = 10000;
constexpr uint32_t kRadioRetryMs = 2000;
constexpr unsigned kRadioQueueSlots = 16;
#if HUB_NET
constexpr uint16_t kNetPort = HUB_NET_PORT;
constexpr uint32_t kNetServerRetryMs = 2000;   // listener could not start: try again this often
constexpr const char* kNetHostName = "presense-hub";  // mDNS: presense-hub.local
#endif
#if HUB_CLOUD
constexpr uint32_t kCloudBatchEveryMs = 1000;
constexpr uint16_t kCloudPort = 443;
constexpr int32_t kCloudConnectTimeoutMs = 4000;   // TCP connect (HTTPClient::setConnectTimeout)
constexpr uint16_t kCloudResponseTimeoutMs = 4000;  // waiting for the response (HTTPClient::setTimeout)
constexpr unsigned long kCloudHandshakeTimeoutS = 8;  // TLS handshake; the core's default is 120 s
constexpr uint32_t kCloudTaskStackBytes = 12288;    // ESP-IDF https examples use 8192; margin for HTTPClient
constexpr unsigned kCloudTaskPriority = 1;          // = Arduino loopTask; below the USB host tasks (4, 5)
constexpr int kCloudTaskCore = 1;                   // loop()'s core: time-sliced with it, away from Wi-Fi/USB on 0
constexpr unsigned kCloudSlots = 3;                 // batch buffers: 1 in flight + 2 waiting
constexpr uint32_t kCloudRefusedRetryMs = 60000;    // after a 401: wait this long, then try again
#endif

// Pins this board must not use (Espressif ESP32-S3 / WROOM-2 hardware guidelines):
//   0, 3, 45, 46 strapping; 19, 20 native USB D-/D+; 26..32 SPI flash/PSRAM;
//   33..37 octal flash/PSRAM on N32R16V; 43, 44 UART0 (USB-UART bridge, boot log).
//   47, 48: inferred from the module's design: on modules with 1.8 V flash they sit in
//   the VDD_SPI (1.8 V) domain, so a 3.3 V UART signal must not go there.
constexpr bool pinForbidden(int p) {
  return p == 0 || p == 3 || p == 45 || p == 46 || p == 19 || p == 20 || (p >= 26 && p <= 37) || p == 43 ||
         p == 44 || p == 47 || p == 48 || p < 0 || p > 48;
}
static_assert(!pinForbidden(kLidarRxPin), "HUB_LIDAR_RX_PIN is a reserved/unsafe GPIO on the N32R16V board");

}  // namespace hub
