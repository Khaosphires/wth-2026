#include "test_helpers.h"

int g_checks = 0;
int g_failures = 0;

std::vector<TestCase>& registry() {
  static std::vector<TestCase> tests;
  return tests;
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
