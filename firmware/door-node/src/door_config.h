// Door node settings in one place. Override any of them with -D build flags.
// Target: an ESP32-S3 dev board whose module (octal N32R16V or a quad-flash S3) is not known.
#pragma once

#include <stdint.h>

#ifndef DOOR_FW_VERSION
#define DOOR_FW_VERSION "0.1.0"
#endif
#ifndef DOOR_BUILD_ENV
#define DOOR_BUILD_ENV "unknown"
#endif

// IR obstacle module OUT -> this GPIO.
// GPIO4 is a plain GPIO on every ESP32-S3 module. Avoided, and why:
//   0, 3, 45, 46  strapping pins (0 is also the BOOT button)
//   19, 20        native USB D-/D+
//   26..32        SPI flash / quad PSRAM
//   33..37        octal flash / PSRAM on WROOM-2 and other octal modules
//   43, 44        UART0 (USB-UART bridge, boot log)
//   47, 48        INFERENCE: 1.8 V on modules with 1.8 V flash; 48 is also the RGB LED pin
//                 on DevKitC-1 v1.0 (the Arduino variant notes "too low voltage" on it)
#ifndef DOOR_SENSOR_PIN
#define DOOR_SENSOR_PIN 4
#endif

// Most 37-kit IR obstacle modules pull OUT low when they see something. Not fixed for
// every part: confirm on the hardware (README) and flip with -DDOOR_SENSOR_ACTIVE_LOW=0.
#ifndef DOOR_SENSOR_ACTIVE_LOW
#define DOOR_SENSOR_ACTIVE_LOW 1
#endif

// BOOT button for the 6 s hold-to-unbind. GPIO0 on ESP32-S3 dev boards (Espressif
// DevKitC-1 user guide; the Arduino board file on disk does not name a BOOT pin).
// -1 disables the button; "UNBIND <id>" on serial still works.
#ifndef DOOR_BOOT_PIN
#define DOOR_BOOT_PIN 0
#endif

// Optional plain status LED (active high). -1 = none: the S3 DevKitC RGB LED is on
// GPIO48 (v1.0) or GPIO38 (v1.1) and needs a WS2812 driver, so it is not used by default.
#ifndef DOOR_LED_PIN
#define DOOR_LED_PIN -1
#endif

namespace doorcfg {

constexpr int kSensorPin = DOOR_SENSOR_PIN;
constexpr bool kSensorActiveLow = DOOR_SENSOR_ACTIVE_LOW != 0;
constexpr int kBootPin = DOOR_BOOT_PIN;
constexpr int kLedPin = DOOR_LED_PIN;
constexpr uint32_t kSerialBaud = 115200;
constexpr uint32_t kRadioRetryMs = 2000;
constexpr unsigned kRadioQueueSlots = 8;

constexpr bool pinUnsafe(int p) {
  return p == 0 || p == 3 || p == 45 || p == 46 || p == 19 || p == 20 || (p >= 26 && p <= 37) || p == 43 ||
         p == 44 || p == 47 || p == 48 || p < 0 || p > 48;
}
static_assert(!pinUnsafe(kSensorPin), "DOOR_SENSOR_PIN is reserved or unsafe on some ESP32-S3 modules");
static_assert(kLedPin == -1 || !pinUnsafe(kLedPin), "DOOR_LED_PIN is reserved or unsafe");
static_assert(kLedPin != kSensorPin, "LED and sensor on the same pin");

}  // namespace doorcfg
