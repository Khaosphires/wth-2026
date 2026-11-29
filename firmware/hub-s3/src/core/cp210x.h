// Silicon Labs CP210x USB-to-UART bridge, as used on the YDLidar X3's USB adapter board.
// Pure C++: device matching, descriptor parsing and the vendor control requests. The USB
// host plumbing that sends them lives in src/usb_lidar.cpp.
//
// Requests are from Silicon Labs AN571 "CP210x Virtual COM Port Interface": all are
// vendor-type, interface-recipient, host-to-device (bmRequestType 0x41), with wIndex set
// to the interface number.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace hub {
namespace cp210x {

constexpr uint16_t kVid = 0x10C4;  // Silicon Labs
// EA60: CP2102/CP2102N/CP2104/CP2109 (single port). EA70: CP2105 (dual). EA71: CP2108 (quad).
// The YDLidar adapter enumerated on a Windows laptop as VID_10C4&PID_EA60.
bool isSupported(uint16_t vid, uint16_t pid);

constexpr uint8_t kRequestType = 0x41;  // vendor, interface, host-to-device
constexpr uint8_t kIfcEnable = 0x00;
constexpr uint8_t kSetLineCtl = 0x03;
constexpr uint8_t kSetMhs = 0x07;
constexpr uint8_t kSetBaudrate = 0x1E;

struct Request {
  uint8_t bmRequestType = kRequestType;
  uint8_t bRequest = 0;
  uint16_t wValue = 0;
  uint16_t wIndex = 0;
  uint16_t wLength = 0;
  uint8_t data[4] = {};  // only SET_BAUDRATE carries data (4 bytes, little-endian)
};

Request ifcEnable(uint8_t iface, bool enable);
Request setBaudrate(uint8_t iface, uint32_t baud);
Request setLineCtl8N1(uint8_t iface);  // 8 data bits, no parity, 1 stop bit
// DTR/RTS levels. The X-series adapter boards may switch the motor with DTR, so the hub
// sets it explicitly instead of trusting the chip's reset default.
Request setMhs(uint8_t iface, bool dtr, bool rts);

// Writes the 8-byte USB SETUP packet followed by wLength data bytes. Returns bytes written,
// or 0 if `cap` is too small.
size_t serialize(const Request& r, uint8_t* out, size_t cap);

struct BulkEndpoints {
  bool found = false;
  uint8_t iface = 0;
  uint8_t inAddress = 0;    // bit 7 set
  uint16_t inMaxPacket = 0;
  uint8_t outAddress = 0;   // 0 if the interface has no bulk OUT endpoint
};

// Walks a raw configuration descriptor (as returned by GET_DESCRIPTOR) and returns the
// first interface that has a bulk IN endpoint. Malformed or truncated descriptors stop the
// walk safely and return found = false.
BulkEndpoints findBulkEndpoints(const uint8_t* config, size_t length);

}  // namespace cp210x
}  // namespace hub
