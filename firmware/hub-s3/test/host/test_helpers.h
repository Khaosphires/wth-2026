// Minimal host test harness (no framework, system C++ compiler only).
#pragma once

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include <vector>

extern int g_checks;
extern int g_failures;

#define CHECK(expr)                                                         \
  do {                                                                      \
    ++g_checks;                                                             \
    if (!(expr)) {                                                          \
      ++g_failures;                                                         \
      fprintf(stderr, "  FAIL %s:%d: %s\n", __FILE__, __LINE__, #expr);     \
    }                                                                       \
  } while (0)

#define CHECK_NEAR(a, b, tol) CHECK(fabs((double)(a) - (double)(b)) <= (tol))

using TestFn = void (*)();
struct TestCase {
  const char* name;
  TestFn fn;
};
std::vector<TestCase>& registry();
struct Registrar {
  Registrar(const char* name, TestFn fn) { registry().push_back({name, fn}); }
};
#define TEST(name)                               \
  static void name();                            \
  static Registrar registrar_##name(#name, name); \
  static void name()

// Builds a raw X3 packet independently of the decoder (checksum computed here, not by
// x3Checksum), from the protocol description in x3_decoder.h.
std::vector<uint8_t> makeX3Packet(uint8_t ct, double startDeg, double endDeg, const std::vector<uint16_t>& raw);
