// X3 decoder, angle maths, scan assembly and baud probing, fed with synthetic packets.
#include "../../src/core/baud_probe.h"
#include "../../src/core/scan_assembler.h"
#include "../../src/core/x3_decoder.h"
#include "test_helpers.h"

using namespace hub;

namespace {

std::vector<X3Packet> decodeAll(X3Decoder& d, const std::vector<uint8_t>& bytes, size_t chunk = 1) {
  std::vector<X3Packet> out;
  for (size_t i = 0; i < bytes.size(); i += chunk) {
    for (size_t j = i; j < i + chunk && j < bytes.size(); ++j) d.push(bytes[j]);
    X3Packet p;
    while (d.next(&p)) out.push_back(p);
  }
  return out;
}

void append(std::vector<uint8_t>& a, const std::vector<uint8_t>& b) { a.insert(a.end(), b.begin(), b.end()); }

// 621 raw = 155.25 mm, where the X3 angle correction is ~0 (zero at 155.3 mm).
constexpr uint16_t kFlatRaw = 621;

}  // namespace

TEST(decoder_valid_packet) {
  X3Decoder d;
  const auto bytes = makeX3Packet(0x00, 10.0, 20.0, {400, 800, 1200});
  const auto got = decodeAll(d, bytes);
  CHECK(got.size() == 1);
  if (got.size() != 1) return;
  CHECK(got[0].lsn == 3);
  CHECK(got[0].samples[0] == 400 && got[0].samples[1] == 800 && got[0].samples[2] == 1200);
  CHECK(!got[0].startOfScan());
  CHECK(d.goodPackets == 1 && d.badChecksum == 0 && d.skippedBytes == 0);
  CHECK(x3DistanceMm(400) == 100 && x3DistanceMm(1200) == 300 && x3DistanceMm(6) == 2);
}

TEST(decoder_checksum_independent_of_test_builder) {
  const auto bytes = makeX3Packet(0x7B, 123.5, 140.0, {1, 2, 3, 65535});
  CHECK(x3Checksum(bytes.data(), 4) == static_cast<uint16_t>(bytes[8] | (bytes[9] << 8)));
}

TEST(decoder_bad_checksum_dropped_then_recovers) {
  X3Decoder d;
  auto bad = makeX3Packet(0x00, 10.0, 20.0, {400, 800});
  bad[11] ^= 0x01;  // flip a sample bit
  std::vector<uint8_t> stream = bad;
  append(stream, makeX3Packet(0x00, 20.0, 30.0, {500}));
  const auto got = decodeAll(d, stream);
  CHECK(got.size() == 1);
  CHECK(d.badChecksum >= 1);
  if (!got.empty()) CHECK(got[0].samples[0] == 500);
}

TEST(decoder_packet_split_across_reads) {
  for (size_t chunk : {1u, 2u, 3u, 7u, 11u, 64u}) {
    X3Decoder d;
    std::vector<uint8_t> stream = makeX3Packet(0x01, 0.0, 10.0, {100, 200, 300, 400});
    append(stream, makeX3Packet(0x00, 10.0, 20.0, {500, 600}));
    const auto got = decodeAll(d, stream, chunk);
    CHECK(got.size() == 2);
    if (got.size() == 2) CHECK(got[0].startOfScan() && got[1].samples[1] == 600);
  }
}

TEST(decoder_garbage_before_header) {
  X3Decoder d;
  // Random bytes, a lone AA, an AA 55 with LSN 0, and an AA 55 with LSN 200 (> 40).
  std::vector<uint8_t> stream = {0x00, 0x13, 0xAA, 0x12, 0x55, 0xAA, 0x55, 0x00, 0x00, 0xAA, 0x55, 0x00, 0xC8, 0xFF};
  append(stream, makeX3Packet(0x00, 50.0, 60.0, {777}));
  const auto got = decodeAll(d, stream);
  CHECK(got.size() == 1);
  if (!got.empty()) CHECK(got[0].samples[0] == 777);
  CHECK(d.skippedBytes > 0);
  CHECK(d.badLength == 2);
}

TEST(decoder_false_header_swallowing_real_packet_is_rescanned) {
  X3Decoder d;
  // A false header claiming 5 samples (20 bytes total) whose body overlaps the real packet.
  std::vector<uint8_t> stream = {0xAA, 0x55, 0x00, 0x05, 0x01, 0x00};
  append(stream, makeX3Packet(0x00, 70.0, 80.0, {123, 456, 789}));
  const auto got = decodeAll(d, stream);
  CHECK(got.size() == 1);
  if (!got.empty()) CHECK(got[0].samples[2] == 789);
  CHECK(d.badChecksum >= 1);
}

TEST(decoder_rejects_more_than_40_samples) {
  X3Decoder d;
  std::vector<uint16_t> raw(41, 400);
  const auto got = decodeAll(d, makeX3Packet(0x00, 0.0, 40.0, raw));
  CHECK(got.empty());
  CHECK(d.badLength == 1);
  std::vector<uint16_t> ok(40, 400);
  CHECK(decodeAll(d, makeX3Packet(0x00, 0.0, 40.0, ok)).size() == 1);
}

TEST(angle_correction_formula) {
  CHECK(x3AngleCorrectionDeg(0.0) == 0.0);
  CHECK_NEAR(x3AngleCorrectionDeg(155.3), 0.0, 1e-9);
  // atan(21.8 * (155.3 - 100) / (155.3 * 100)) = atan(0.0776272) = 4.43881 deg
  CHECK_NEAR(x3AngleCorrectionDeg(100.0), 4.43881, 1e-3);
  // d = 1000: atan(21.8 * -844.7 / 155300) = atan(-0.118574) = -6.76201 deg
  CHECK_NEAR(x3AngleCorrectionDeg(1000.0), -6.76201, 1e-3);
}

TEST(angle_interpolation_and_wraparound) {
  X3Decoder d;
  std::vector<uint16_t> zeros(11, 0);  // distance 0 -> no correction
  auto got = decodeAll(d, makeX3Packet(0x00, 10.0, 20.0, zeros));
  CHECK(got.size() == 1);
  if (got.size() == 1) {
    CHECK_NEAR(x3SampleAngleDeg(got[0], 0), 10.0, 1e-6);
    CHECK_NEAR(x3SampleAngleDeg(got[0], 5), 15.0, 1e-6);
    CHECK_NEAR(x3SampleAngleDeg(got[0], 10), 20.0, 1e-6);
  }
  got = decodeAll(d, makeX3Packet(0x00, 355.0, 5.0, zeros));  // LSA < FSA: add 360
  CHECK(got.size() == 1);
  if (got.size() == 1) {
    CHECK_NEAR(x3SampleAngleDeg(got[0], 0), 355.0, 1e-6);
    CHECK_NEAR(x3SampleAngleDeg(got[0], 4), 359.0, 1e-6);
    CHECK_NEAR(x3SampleAngleDeg(got[0], 5), 0.0, 1e-6);
    CHECK_NEAR(x3SampleAngleDeg(got[0], 7), 2.0, 1e-6);
  }
  got = decodeAll(d, makeX3Packet(0x00, 42.0, 42.0, {0}));  // one sample: no step
  if (got.size() == 1) CHECK_NEAR(x3SampleAngleDeg(got[0], 0), 42.0, 1e-6);
}

TEST(scan_first_partial_revolution_is_not_emitted) {
  ScanAssembler a;
  X3Decoder d;
  auto pkts = decodeAll(d, makeX3Packet(0x00, 100.0, 110.0, {kFlatRaw}));
  CHECK(!a.add(pkts[0], 0));  // before any start packet: ignored
  pkts = decodeAll(d, makeX3Packet((61 << 1) | 1, 0.0, 0.0, {kFlatRaw}));
  CHECK(!a.add(pkts[0], 10));  // first start: opens revolution 1, nothing completed yet
  CHECK(a.revolutions() == 0);
}

TEST(scan_revolution_emitted_at_next_start_packet) {
  ScanAssembler a;
  X3Decoder d;
  const uint8_t ct = (61 << 1) | 1;  // 6.1 Hz reported
  auto start = decodeAll(d, makeX3Packet(ct, 0.0, 0.0, {kFlatRaw}))[0];
  CHECK(!a.add(start, 0));
  auto p = decodeAll(d, makeX3Packet(0x00, 90.0, 90.0, {kFlatRaw}))[0];
  CHECK(!a.add(p, 50));
  p = decodeAll(d, makeX3Packet(0x00, 180.25, 180.25, {0}))[0];  // zero distance: no return
  CHECK(!a.add(p, 60));
  CHECK(a.add(start, 164));  // next revolution starts
  const uint16_t* mm = a.completed();
  CHECK(mm[0] == 155);    // 155.25 mm rounds to 155
  CHECK(mm[180] == 155);  // 90 deg -> bin 180
  CHECK(mm[361] == 0);    // zero-distance sample never written
  CHECK(mm[1] == 0 && mm[719] == 0);
  CHECK(a.completedTenthsHz() == 61);
  CHECK(a.completedAtMs() == 164);
  CHECK(a.revolutions() == 1);
}

TEST(scan_nearest_distance_wins_and_bin_wraps) {
  ScanAssembler a;
  X3Decoder d;
  auto start = decodeAll(d, makeX3Packet(0x01, 0.0, 0.0, {0}))[0];
  a.add(start, 0);
  a.add(decodeAll(d, makeX3Packet(0x00, 45.0, 45.0, {622}))[0], 1);  // 155.5 mm
  a.add(decodeAll(d, makeX3Packet(0x00, 45.0, 45.0, {621}))[0], 2);  // 155.25 mm, nearer
  a.add(decodeAll(d, makeX3Packet(0x00, 45.0, 45.0, {623}))[0], 3);  // farther: ignored
  a.add(decodeAll(d, makeX3Packet(0x00, 359.8, 359.8, {kFlatRaw}))[0], 4);  // rounds to bin 720 -> 0
  CHECK(a.add(start, 160));
  CHECK(a.completed()[90] == 155);
  CHECK(a.completed()[0] == 155);
}

TEST(scan_measured_hz_when_ct_reports_zero) {
  ScanAssembler a;
  X3Decoder d;
  auto start = decodeAll(d, makeX3Packet(0x01, 0.0, 0.0, {kFlatRaw}))[0];  // CT>>1 == 0
  a.add(start, 1000);
  CHECK(a.add(start, 1160));
  CHECK(a.completedTenthsHz() == 63);  // 1000/160 ms = 6.25 Hz -> 6.3
}

TEST(scan_full_synthetic_revolution) {
  ScanAssembler a;
  X3Decoder d;
  std::vector<uint8_t> stream;
  // 12 packets x 40 samples over 360 deg (start packet first), constant 155.25 mm wall.
  for (int k = 0; k < 12; ++k) {
    std::vector<uint16_t> raw(40, kFlatRaw);
    const double s = k * 30.0;
    append(stream, makeX3Packet(k == 0 ? ((60 << 1) | 1) : 0x00, s, s + 29.25, raw));
  }
  append(stream, makeX3Packet((60 << 1) | 1, 0.0, 0.0, {kFlatRaw}));  // next revolution
  append(stream, makeX3Packet((60 << 1) | 1, 0.0, 0.0, {kFlatRaw}));  // and the one after
  int completed = 0;
  int nonZero = 0;
  bool allWall = true;
  uint32_t t = 0;
  for (uint8_t b : stream) {
    d.push(b);
    X3Packet p;
    while (d.next(&p)) {
      if (a.add(p, t += 10) && completed++ == 0) {
        for (int i = 0; i < kScanBins; ++i) {
          if (a.completed()[i]) {
            ++nonZero;
            allWall &= a.completed()[i] == 155;
          }
        }
      }
    }
  }
  CHECK(completed == 2);
  CHECK(nonZero >= 470);  // 480 samples spread over 720 bins
  CHECK(allWall);
  CHECK(a.completedTenthsHz() == 60);
}

TEST(baud_probe_locks_115200_on_sustained_valid_packets) {
  BaudProbe b;
  b.begin(0);
  CHECK(b.baud() == 115200 && !b.locked());
  for (uint32_t i = 0; i < BaudProbe::kAcceptGood - 1; ++i) b.onGoodPacket(10 + i);
  CHECK(!b.locked());
  b.onGoodPacket(100);
  CHECK(b.locked() && b.baud() == 115200);
  CHECK(!b.tick(2000));  // locked: no switch while packets are recent
  CHECK(b.locked());
}

TEST(baud_probe_falls_back_to_153600) {
  BaudProbe b;
  b.begin(0);
  for (int i = 0; i < 20; ++i) b.onBadPacket();  // noise at the wrong baud
  CHECK(!b.tick(BaudProbe::kWindowMs - 1));
  CHECK(b.tick(BaudProbe::kWindowMs));
  CHECK(b.baud() == 153600 && !b.locked());
  for (uint32_t i = 0; i < BaudProbe::kAcceptGood; ++i) b.onGoodPacket(1600 + i);
  CHECK(b.locked() && b.baud() == 153600);
  // With nothing at either baud it keeps alternating.
  BaudProbe c;
  c.begin(0);
  CHECK(c.tick(1500) && c.baud() == 153600);
  CHECK(c.tick(3000) && c.baud() == 115200);
}

TEST(baud_probe_needs_low_error_ratio) {
  BaudProbe b;
  b.begin(0);
  for (int i = 0; i < 5; ++i) b.onBadPacket();
  for (uint32_t i = 0; i < 49; ++i) b.onGoodPacket(i);
  CHECK(!b.locked());  // 49 good vs 5 bad: ratio under 10:1
  b.onGoodPacket(50);
  CHECK(b.locked());   // 50 good vs 5 bad
}

TEST(baud_probe_lock_lost_reprobes_same_baud_first) {
  BaudProbe b;
  b.begin(0);
  CHECK(b.tick(1500) && b.baud() == 153600);
  for (uint32_t i = 0; i < 30; ++i) b.onGoodPacket(1600);
  CHECK(b.locked());
  CHECK(!b.tick(1600 + BaudProbe::kLostMs));
  CHECK(b.locked());
  CHECK(!b.tick(1601 + BaudProbe::kLostMs));  // lost, but stays at 153600 for a new window
  CHECK(!b.locked() && b.baud() == 153600);
  CHECK(b.tick(1601 + BaudProbe::kLostMs + BaudProbe::kWindowMs));
  CHECK(b.baud() == 115200);
}
