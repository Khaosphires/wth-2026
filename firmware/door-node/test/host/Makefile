# Host tests for the pure modules in ../../src/core. System C++ compiler only; no PlatformIO.
#   make        build and run (with the undefined-behaviour sanitizer)
#   make clean
# AddressSanitizer aborts at start-up with Apple clang 16 even for an empty
# program, so the default is UBSan only. Elsewhere: make SAN=-fsanitize=address,undefined

CXX ?= c++
PROTOCOL_DIR ?= ../../../shared
CORE := ../../src/core
BUILD := build
SAN ?= -fsanitize=undefined -fno-sanitize-recover=undefined
CXXFLAGS := -std=c++17 -Wall -Wextra -Werror -O1 -g $(SAN) -fno-omit-frame-pointer -I$(CORE) -I$(PROTOCOL_DIR)

SRCS := test_main.cpp test_detector.cpp test_node_link.cpp $(CORE)/crossing_detector.cpp $(CORE)/node_link.cpp
HDRS := $(wildcard $(CORE)/*.h) test_helpers.h $(PROTOCOL_DIR)/wth_door_protocol.h

.PHONY: all test clean
all: test

$(BUILD)/door_tests: $(SRCS) $(HDRS) | $(BUILD)
	$(CXX) $(CXXFLAGS) $(SRCS) -o $@

$(BUILD):
	mkdir -p $(BUILD)

test: $(BUILD)/door_tests
	./$(BUILD)/door_tests

clean:
	rm -rf $(BUILD)
