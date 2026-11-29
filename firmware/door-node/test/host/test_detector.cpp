// Crossing detection from the raw IR level, sampled every millisecond, plus unbind controls.
#include <utility>

#include "../../src/core/crossing_detector.h"
#include "../../src/core/node_controls.h"
#include "test_helpers.h"

using namespace door;

namespace {

using Segment = std::pair<bool, uint32_t>;  // (level, duration ms)

struct Run {
  uint32_t crossings = 0;
  std::vector<uint32_t> countedAt;  // ms at which update() returned true
};

Run play(CrossingDetector& d, const std::vector<Segment>& segs, uint32_t start = 0) {
  Run r;
  uint32_t t = start;
  for (const Segment& s : segs) {
    for (uint32_t i = 0; i < s.second; ++i, ++t) {
      if (d.update(s.first, t)) r.countedAt.push_back(t);
    }
  }
  r.crossings = d.crossings();
  return r;
}

}  // namespace

TEST(detector_person_walking_through_counts_once) {
  CrossingDetector d;
  const Run r = play(d, {{false, 1000}, {true, 250}, {false, 1000}});
  CHECK(r.crossings == 1 && r.countedAt.size() == 1);
  if (!r.countedAt.empty()) CHECK(r.countedAt[0] == 1250 + CrossingDetector::kSettleMs);  // at the clear
  CHECK(!d.blocked());
}

TEST(detector_fast_walker_counts) {
  CrossingDetector d;
  CHECK(play(d, {{false, 500}, {true, 140}, {false, 1000}}).crossings == 1);
}

TEST(detector_hand_waved_quickly_is_not_a_crossing) {
  CrossingDetector d;
  const Run r = play(d, {{false, 500}, {true, 60}, {false, 1000}, {true, 100}, {false, 1000}});
  CHECK(r.crossings == 0 && d.rejectedShort == 2);
}

TEST(detector_person_standing_in_doorway_10s) {
  CrossingDetector d;
  play(d, {{false, 500}, {true, 4000}});
  CHECK(d.blocked() && !d.stuck());
  play(d, {{true, 6000}}, 4500);
  CHECK(d.blocked() && d.stuck());  // reports blocked
  const Run r = play(d, {{false, 2000}}, 10500);
  CHECK(r.crossings == 0 && r.countedAt.empty() && d.stuckEpisodes == 1);  // and counts nothing
  CHECK(!d.blocked() && !d.stuck());
  // Normal crossings work again afterwards (gap rule measured from the stuck episode's end).
  CHECK(play(d, {{true, 250}, {false, 1000}}, 12500).crossings == 1);
}

TEST(detector_two_people_one_second_apart) {
  CrossingDetector d;
  const Run r = play(d, {{false, 500}, {true, 250}, {false, 750}, {true, 250}, {false, 1000}});
  CHECK(r.crossings == 2 && d.mergedPulses == 0);
}

TEST(detector_arm_or_bag_behind_person_is_merged) {
  CrossingDetector d;
  const Run r = play(d, {{false, 500}, {true, 250}, {false, 150}, {true, 150}, {false, 1000}});
  CHECK(r.crossings == 1 && d.mergedPulses == 1);
}

TEST(detector_gap_boundary) {
  CrossingDetector a;
  CHECK(play(a, {{false, 100}, {true, 200}, {false, CrossingDetector::kMinGapMs}, {true, 200}, {false, 500}})
            .crossings == 2);
  CrossingDetector b;
  CHECK(play(b, {{false, 100}, {true, 200}, {false, CrossingDetector::kMinGapMs - 1}, {true, 200}, {false, 500}})
            .crossings == 1);
}

TEST(detector_electrical_chatter) {
  CrossingDetector d;
  std::vector<Segment> chatter;
  for (int i = 0; i < 700; ++i) chatter.push_back({i % 2 == 0, 3});  // 2.1 s of 3 ms toggling
  chatter.push_back({false, 500});
  const Run r = play(d, chatter);
  CHECK(r.crossings == 0 && !d.blocked());
  // A real 300 ms block with 10 ms of chatter on each edge is one crossing.
  CrossingDetector e;
  std::vector<Segment> edges = {{false, 500}};
  for (int i = 0; i < 5; ++i) edges.push_back({i % 2 == 0, 2});
  edges.push_back({true, 300});
  for (int i = 0; i < 5; ++i) edges.push_back({i % 2 == 1, 2});
  edges.push_back({false, 1000});
  CHECK(play(e, edges).crossings == 1);
}

TEST(detector_blocked_at_power_up_is_not_counted) {
  CrossingDetector d;
  const Run r = play(d, {{true, 300}, {false, 1000}});
  CHECK(r.crossings == 0);
  CHECK(play(d, {{true, 250}, {false, 1000}}, 1300).crossings == 1);
}

TEST(detector_survives_millis_wraparound) {
  CrossingDetector d;
  const Run r = play(d, {{false, 500}, {true, 250}, {false, 1000}}, 0xFFFFFF00u);
  CHECK(r.crossings == 1);
}

TEST(hold_detector_six_seconds_only) {
  HoldDetector h;
  uint32_t t = 0;
  bool fired = false;
  for (; t < 10000; ++t) fired |= h.update(true, t);  // held at power-up: never armed
  CHECK(!fired);
  h.update(false, t++);
  for (int tap = 0; tap < 5; ++tap) {  // short taps do nothing
    for (int i = 0; i < 200; ++i) fired |= h.update(true, t++);
    for (int i = 0; i < 300; ++i) fired |= h.update(false, t++);
  }
  CHECK(!fired);
  const uint32_t start = t;
  int fires = 0;
  for (; t < start + HoldDetector::kHoldMs - 1; ++t) fires += h.update(true, t);
  CHECK(fires == 0);
  for (; t < start + 15000; ++t) fires += h.update(true, t);  // keeps holding: fires once
  CHECK(fires == 1);
  h.update(false, t++);
  const uint32_t again = t;
  for (; t <= again + HoldDetector::kHoldMs; ++t) fires += h.update(true, t);
  CHECK(fires == 2);
}

TEST(unbind_parser_exact_command_only) {
  auto feed = [](UnbindParser& p, const char* s, uint8_t id) {
    bool hit = false;
    for (const char* c = s; *c; ++c) hit |= p.feed(*c, id);
    return hit;
  };
  UnbindParser p;
  CHECK(feed(p, "UNBIND 1\n", 1));
  CHECK(feed(p, "UNBIND 1\r\n", 1));
  CHECK(!feed(p, "UNBIND 2\n", 1));
  CHECK(!feed(p, "unbind 1\n", 1));
  CHECK(!feed(p, "UNBIND 1 \n", 1));
  CHECK(!feed(p, "XXUNBIND 1\n", 1));
  CHECK(!feed(p, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUNBIND 1\n", 1));  // overflow never matches
  CHECK(feed(p, "UNBIND 8\n", 8));
  CHECK(!feed(p, "\n\n", 1));
}
