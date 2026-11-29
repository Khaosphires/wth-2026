/**
 * uint32 millisecond arithmetic, so the port keeps the original's millis() wraparound rules.
 *
 * The C++ stores every time as uint32_t and takes ages as unsigned differences, with a few
 * signed (int32_t) casts. JavaScript numbers are doubles, so each of those operations is
 * spelled out here and used everywhere the header does the same thing.
 */

/** `static_cast<uint32_t>(v)` */
export function u32(v: number): number {
  return v >>> 0;
}

/** uint32 `a - b` (an age, valid for 49 days). */
export function sub(a: number, b: number): number {
  return (a - b) >>> 0;
}

/** `static_cast<int32_t>(a - b)` with a, b uint32. */
export function sdiff(a: number, b: number): number {
  return (a - b) | 0;
}

// Timestamps that use 0 for "unset" store max(time, 1). Ages are unsigned differences,
// valid for 49 days; every marker that could outlive that is cleared when it expires.
export function markAt(at: number): number {
  const v = at >>> 0;
  return v ? v : 1;
}

// True when `at` is no later than `now` (handles millis() wrap and out-of-order stamps).
export function notAfter(at: number, now: number): boolean {
  return sdiff(now, at) >= 0;
}
