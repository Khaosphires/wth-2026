#include "cp210x.h"

namespace hub {
namespace cp210x {

bool isSupported(uint16_t vid, uint16_t pid) {
  return vid == kVid && (pid == 0xEA60 || pid == 0xEA70 || pid == 0xEA71);
}

namespace {
Request make(uint8_t request, uint16_t value, uint8_t iface) {
  Request r;
  r.bRequest = request;
  r.wValue = value;
  r.wIndex = iface;
  return r;
}
}  // namespace

Request ifcEnable(uint8_t iface, bool enable) { return make(kIfcEnable, enable ? 0x0001 : 0x0000, iface); }

Request setBaudrate(uint8_t iface, uint32_t baud) {
  Request r = make(kSetBaudrate, 0, iface);
  r.wLength = 4;
  r.data[0] = static_cast<uint8_t>(baud & 0xFF);
  r.data[1] = static_cast<uint8_t>((baud >> 8) & 0xFF);
  r.data[2] = static_cast<uint8_t>((baud >> 16) & 0xFF);
  r.data[3] = static_cast<uint8_t>((baud >> 24) & 0xFF);
  return r;
}

// wValue bits 3:0 stop bits (0 = 1 stop), 7:4 parity (0 = none), 15:8 word length (8).
Request setLineCtl8N1(uint8_t iface) { return make(kSetLineCtl, 0x0800, iface); }

// wValue bit 0 DTR, bit 1 RTS, bit 8 DTR mask, bit 9 RTS mask (masks say "apply this bit").
Request setMhs(uint8_t iface, bool dtr, bool rts) {
  return make(kSetMhs, static_cast<uint16_t>(0x0300 | (dtr ? 0x01 : 0x00) | (rts ? 0x02 : 0x00)), iface);
}

size_t serialize(const Request& r, uint8_t* out, size_t cap) {
  const size_t total = 8u + r.wLength;
  if (!out || r.wLength > sizeof r.data || cap < total) return 0;
  out[0] = r.bmRequestType;
  out[1] = r.bRequest;
  out[2] = static_cast<uint8_t>(r.wValue & 0xFF);
  out[3] = static_cast<uint8_t>(r.wValue >> 8);
  out[4] = static_cast<uint8_t>(r.wIndex & 0xFF);
  out[5] = static_cast<uint8_t>(r.wIndex >> 8);
  out[6] = static_cast<uint8_t>(r.wLength & 0xFF);
  out[7] = static_cast<uint8_t>(r.wLength >> 8);
  for (uint16_t i = 0; i < r.wLength; ++i) out[8 + i] = r.data[i];
  return total;
}

BulkEndpoints findBulkEndpoints(const uint8_t* config, size_t length) {
  BulkEndpoints result;
  if (!config || length < 9 || config[1] != 0x02) return result;  // not a configuration descriptor
  bool haveInterface = false;
  BulkEndpoints current;
  size_t pos = 0;
  while (pos + 2 <= length) {
    const uint8_t len = config[pos];
    const uint8_t type = config[pos + 1];
    if (len < 2 || pos + len > length) break;  // malformed or truncated: stop safely
    if (type == 0x04 && len >= 9) {            // INTERFACE
      if (haveInterface && current.inAddress) break;  // previous interface already had bulk IN
      haveInterface = true;
      current = BulkEndpoints();
      current.iface = config[pos + 2];
    } else if (type == 0x05 && len >= 7 && haveInterface) {  // ENDPOINT
      const uint8_t address = config[pos + 2];
      const uint8_t attributes = config[pos + 3];
      const uint16_t maxPacket = static_cast<uint16_t>(config[pos + 4] | (config[pos + 5] << 8));
      if ((attributes & 0x03) == 0x02) {  // bulk
        if ((address & 0x80) && !current.inAddress) {
          current.inAddress = address;
          current.inMaxPacket = static_cast<uint16_t>(maxPacket & 0x07FF);
        } else if (!(address & 0x80) && !current.outAddress) {
          current.outAddress = address;
        }
      }
    }
    pos += len;
  }
  if (haveInterface && current.inAddress && current.inMaxPacket) {
    result = current;
    result.found = true;
  }
  return result;
}

}  // namespace cp210x
}  // namespace hub
