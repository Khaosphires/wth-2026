// CP210x requests and descriptor parsing for the USB LiDAR path.
#include <string.h>

#include "../../src/core/cp210x.h"
#include "test_helpers.h"

using namespace hub;

namespace {

// A CP2102 configuration descriptor: one vendor interface with bulk IN 0x81 and OUT 0x01,
// 64-byte packets (the layout the chip reports per its data sheet).
const uint8_t kCp2102Config[] = {
    0x09, 0x02, 0x20, 0x00, 0x01, 0x01, 0x00, 0x80, 0x32,  // configuration
    0x09, 0x04, 0x00, 0x00, 0x02, 0xFF, 0x00, 0x00, 0x02,  // interface 0, vendor class
    0x07, 0x05, 0x81, 0x02, 0x40, 0x00, 0x00,              // EP 0x81 bulk IN 64
    0x07, 0x05, 0x01, 0x02, 0x40, 0x00, 0x00,              // EP 0x01 bulk OUT 64
};

std::vector<uint8_t> bytes(const cp210x::Request& r) {
  uint8_t buf[16] = {};
  const size_t n = cp210x::serialize(r, buf, sizeof buf);
  return std::vector<uint8_t>(buf, buf + n);
}

}  // namespace

TEST(cp210x_matches_the_lidar_adapter) {
  CHECK(cp210x::isSupported(0x10C4, 0xEA60));  // what the laptop enumerated
  CHECK(cp210x::isSupported(0x10C4, 0xEA70));
  CHECK(!cp210x::isSupported(0x10C4, 0x1234));
  CHECK(!cp210x::isSupported(0x1A86, 0x55D3));  // a CH343 bridge is not this driver's job
  CHECK(!cp210x::isSupported(0x303A, 0x1001));  // an ESP32's own USB
}

TEST(cp210x_control_requests_match_an571) {
  const auto enable = bytes(cp210x::ifcEnable(0, true));
  const std::vector<uint8_t> wantEnable = {0x41, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00};
  CHECK(enable == wantEnable);
  const auto disable = bytes(cp210x::ifcEnable(2, false));
  CHECK(disable.size() == 8 && disable[2] == 0x00 && disable[4] == 0x02);

  const auto baud = bytes(cp210x::setBaudrate(0, 115200));  // 0x0001C200
  const std::vector<uint8_t> wantBaud = {0x41, 0x1E, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0xC2, 0x01, 0x00};
  CHECK(baud == wantBaud);
  const auto baud2 = bytes(cp210x::setBaudrate(0, 153600));  // 0x00025800
  CHECK(baud2.size() == 12 && baud2[8] == 0x00 && baud2[9] == 0x58 && baud2[10] == 0x02 && baud2[11] == 0x00);

  const auto line = bytes(cp210x::setLineCtl8N1(0));
  const std::vector<uint8_t> wantLine = {0x41, 0x03, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00};
  CHECK(line == wantLine);

  const auto both = bytes(cp210x::setMhs(0, true, true));
  CHECK(both.size() == 8 && both[1] == 0x07 && both[2] == 0x03 && both[3] == 0x03);
  const auto dtrOff = bytes(cp210x::setMhs(0, false, true));
  CHECK(dtrOff[2] == 0x02 && dtrOff[3] == 0x03);  // masks always applied, DTR low
}

TEST(cp210x_serialize_refuses_a_small_buffer) {
  uint8_t small[10];
  CHECK(cp210x::serialize(cp210x::setBaudrate(0, 115200), small, sizeof small) == 0);
  CHECK(cp210x::serialize(cp210x::ifcEnable(0, true), small, 8) == 8);
  CHECK(cp210x::serialize(cp210x::ifcEnable(0, true), nullptr, 64) == 0);
}

TEST(cp210x_finds_bulk_in_on_a_cp2102) {
  const auto ep = cp210x::findBulkEndpoints(kCp2102Config, sizeof kCp2102Config);
  CHECK(ep.found);
  CHECK(ep.iface == 0);
  CHECK(ep.inAddress == 0x81);
  CHECK(ep.inMaxPacket == 64);
  CHECK(ep.outAddress == 0x01);
}

TEST(cp210x_picks_the_first_interface_with_bulk_in) {
  // CP2105-style: interface 0 (bulk 0x82/0x02), interface 1 (bulk 0x83/0x03).
  const uint8_t dual[] = {
      0x09, 0x02, 0x37, 0x00, 0x02, 0x01, 0x00, 0x80, 0x32,
      0x09, 0x04, 0x00, 0x00, 0x02, 0xFF, 0x00, 0x00, 0x02,
      0x07, 0x05, 0x82, 0x02, 0x40, 0x00, 0x00,
      0x07, 0x05, 0x02, 0x02, 0x40, 0x00, 0x00,
      0x09, 0x04, 0x01, 0x00, 0x02, 0xFF, 0x00, 0x00, 0x02,
      0x07, 0x05, 0x83, 0x02, 0x40, 0x00, 0x00,
      0x07, 0x05, 0x03, 0x02, 0x40, 0x00, 0x00,
  };
  const auto ep = cp210x::findBulkEndpoints(dual, sizeof dual);
  CHECK(ep.found && ep.iface == 0 && ep.inAddress == 0x82);
}

TEST(cp210x_skips_interrupt_endpoints_and_unknown_descriptors) {
  const uint8_t odd[] = {
      0x09, 0x02, 0x27, 0x00, 0x01, 0x01, 0x00, 0x80, 0x32,
      0x09, 0x04, 0x00, 0x00, 0x03, 0xFF, 0x00, 0x00, 0x02,
      0x05, 0x24, 0x00, 0x10, 0x01,                  // class-specific descriptor
      0x07, 0x05, 0x83, 0x03, 0x08, 0x00, 0x10,      // interrupt IN: not bulk
      0x07, 0x05, 0x81, 0x02, 0x00, 0x02, 0x00,      // bulk IN 512 (high-speed style)
  };
  const auto ep = cp210x::findBulkEndpoints(odd, sizeof odd);
  CHECK(ep.found && ep.inAddress == 0x81 && ep.inMaxPacket == 512 && ep.outAddress == 0);
}

TEST(cp210x_survives_malformed_descriptors) {
  CHECK(!cp210x::findBulkEndpoints(nullptr, 0).found);
  CHECK(!cp210x::findBulkEndpoints(kCp2102Config, 8).found);  // shorter than one config descriptor
  uint8_t truncated[sizeof kCp2102Config];
  memcpy(truncated, kCp2102Config, sizeof truncated);
  const auto cut = cp210x::findBulkEndpoints(truncated, sizeof truncated - 5);  // last EP cut short
  CHECK(cut.found && cut.inAddress == 0x81 && cut.outAddress == 0);              // IN kept, OUT dropped
  truncated[18] = 0x00;  // zero-length descriptor where the IN endpoint starts
  CHECK(!cp210x::findBulkEndpoints(truncated, sizeof truncated).found);
  uint8_t wrongType[sizeof kCp2102Config];
  memcpy(wrongType, kCp2102Config, sizeof wrongType);
  wrongType[1] = 0x01;  // a device descriptor, not a configuration
  CHECK(!cp210x::findBulkEndpoints(wrongType, sizeof wrongType).found);
  uint8_t noInterface[] = {0x09, 0x02, 0x10, 0x00, 0x01, 0x01, 0x00, 0x80, 0x32,
                           0x07, 0x05, 0x81, 0x02, 0x40, 0x00, 0x00};
  CHECK(!cp210x::findBulkEndpoints(noInterface, sizeof noInterface).found);  // endpoint with no interface
}
