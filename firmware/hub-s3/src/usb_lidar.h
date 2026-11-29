// YDLidar X3 over its USB adapter (CP210x bridge), read by the ESP32-S3 as USB host on the
// native USB socket (GPIO19/20). Only built when HUB_LIDAR_USB is set.
//
// Two FreeRTOS tasks own all USB work: one runs the USB Host Library daemon, the other is
// the client that opens the CP210x, configures it and keeps bulk IN transfers running.
// Received bytes go into a stream buffer that loop() drains with usbLidarRead().
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace hub {

struct UsbLidarStats {
  bool installed = false;       // USB host library installed
  bool connected = false;       // a supported CP210x is open and streaming
  uint16_t lastVid = 0, lastPid = 0;  // last device that enumerated, supported or not
  uint32_t attaches = 0;        // devices that enumerated
  uint32_t unsupported = 0;     // devices that were not a CP210x
  uint32_t setupFailures = 0;   // CP210x found but configuring it failed
  uint32_t transferErrors = 0;  // bulk IN transfers that ended in error (not unplug)
  uint32_t overflowBytes = 0;   // bytes dropped because loop() fell behind
  uint32_t bytesIn = 0;
  uint32_t appliedBaud = 0;     // baud last confirmed by the CP210x (0 = none)
};

// Installs the USB host library and starts both tasks. dtrOn sets the adapter's DTR line
// once the CP210x is configured (it may gate the LiDAR motor on X-series adapter boards).
bool usbLidarBegin(uint32_t initialBaud, bool dtrOn);
// Asks the client task to change the CP210x baud (used by BaudProbe). Non-blocking.
void usbLidarSetBaud(uint32_t baud);
// Drops any bytes already buffered (they were received at the old baud).
void usbLidarFlush();
size_t usbLidarAvailable();
size_t usbLidarRead(uint8_t* out, size_t max);
UsbLidarStats usbLidarStats();

}  // namespace hub
