#include <string.h>

#include "test_helpers.h"

int g_checks = 0;
int g_failures = 0;

std::vector<TestCase>& registry() {
  static std::vector<TestCase> tests;
  return tests;
}

std::vector<uint8_t> makeX3Packet(uint8_t ct, double startDeg, double endDeg, const std::vector<uint16_t>& raw) {
  const uint16_t fsa = static_cast<uint16_t>((static_cast<uint16_t>(lround(startDeg * 64.0)) << 1) | 1);
  const uint16_t lsa = static_cast<uint16_t>((static_cast<uint16_t>(lround(endDeg * 64.0)) << 1) | 1);
  const uint8_t lsn = static_cast<uint8_t>(raw.size());
  uint16_t cs = 0x55AA ^ static_cast<uint16_t>(ct | (lsn << 8)) ^ fsa ^ lsa;
  for (uint16_t s : raw) cs ^= s;
  std::vector<uint8_t> p = {0xAA, 0x55, ct, lsn,
                            static_cast<uint8_t>(fsa & 0xFF), static_cast<uint8_t>(fsa >> 8),
                            static_cast<uint8_t>(lsa & 0xFF), static_cast<uint8_t>(lsa >> 8),
                            static_cast<uint8_t>(cs & 0xFF), static_cast<uint8_t>(cs >> 8)};
  for (uint16_t s : raw) {
    p.push_back(static_cast<uint8_t>(s & 0xFF));
    p.push_back(static_cast<uint8_t>(s >> 8));
  }
  return p;
}

int main() {
  int failedTests = 0;
  for (const TestCase& t : registry()) {
    const int before = g_failures;
    t.fn();
    const bool ok = g_failures == before;
    if (!ok) ++failedTests;
    printf("%s %s\n", ok ? "PASS" : "FAIL", t.name);
  }
  printf("%zu tests, %d checks, %d failed checks, %d failed tests\n", registry().size(), g_checks, g_failures,
         failedTests);
  return failedTests == 0 ? 0 : 1;
}
