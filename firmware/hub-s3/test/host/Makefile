# Host tests for the pure modules in ../../src/core. System C++ compiler only; no PlatformIO.
#   make            build and run (with the undefined-behaviour sanitizer)
#   make clean
# The radar wire format comes from firmware/shared, never from a copy in this folder.
# Override if that copy moves:  make PROTOCOL_DIR=/path/to/shared

CXX ?= c++
PROTOCOL_DIR ?= ../../../shared
CORE := ../../src/core
BUILD := build
# AddressSanitizer aborts at start-up with Apple clang 16 even for an empty
# program, so the default is UBSan only. Elsewhere: make SAN=-fsanitize=address,undefined
SAN ?= -fsanitize=undefined -fno-sanitize-recover=undefined
DOOR_PROTOCOL_DIR ?= ../../../shared
CXXFLAGS := -std=c++17 -Wall -Wextra -Werror -O1 -g $(SAN) -fno-omit-frame-pointer \
            -I$(CORE) -I$(PROTOCOL_DIR) -I$(DOOR_PROTOCOL_DIR)

# test_door_e2e.cpp runs the real door-node state machine against the hub's DoorLink.
DOOR_NODE_CORE := ../../../door-node/src/core
SRCS := test_main.cpp test_lidar.cpp test_radar.cpp test_output.cpp test_door.cpp test_door_e2e.cpp test_cp210x.cpp test_net_link.cpp test_cloud_batch.cpp test_cloud_policy.cpp \
        $(CORE)/x3_decoder.cpp $(CORE)/scan_assembler.cpp $(CORE)/baud_probe.cpp \
        $(CORE)/radar_link.cpp $(CORE)/door_link.cpp $(CORE)/json_out.cpp $(CORE)/cp210x.cpp $(CORE)/net_link.cpp $(CORE)/cloud_batch.cpp $(CORE)/cloud_policy.cpp \
        $(DOOR_NODE_CORE)/node_link.cpp
HDRS := $(wildcard $(CORE)/*.h) test_helpers.h

.PHONY: all test clean
all: test

$(BUILD)/hub_tests: $(SRCS) $(HDRS) | $(BUILD)
	@test -f "$(PROTOCOL_DIR)/radar_protocol.h" || { echo "missing $(PROTOCOL_DIR)/radar_protocol.h"; exit 1; }
	$(CXX) $(CXXFLAGS) $(SRCS) -o $@

$(BUILD):
	mkdir -p $(BUILD)

test: $(BUILD)/hub_tests
	@rm -f $(BUILD)/json_samples.txt $(BUILD)/cloud_samples.txt
	HUB_JSON_SAMPLES=$(BUILD)/json_samples.txt HUB_CLOUD_SAMPLES=$(BUILD)/cloud_samples.txt ./$(BUILD)/hub_tests
	@if command -v python3 >/dev/null 2>&1; then \
	  python3 -I -c 'import json,sys; ls=open(sys.argv[1]).read().splitlines(); [json.loads(l) for l in ls]; assert all(len(json.loads(l)["mm"])==720 for l in ls if "\"scan\"" in l); print("json check: %d lines parsed by python3 json" % len(ls))' $(BUILD)/json_samples.txt; \
	else echo "json check skipped: python3 not found"; fi
	@if command -v python3 >/dev/null 2>&1; then python3 -I check_cloud_samples.py $(BUILD)/cloud_samples.txt; \
	else echo "cloud json check skipped: python3 not found"; fi

clean:
	rm -rf $(BUILD)
