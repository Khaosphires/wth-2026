# @wth/fall: the fall check

**What it does, in plain words.** The LiDAR draws one flat slice of the room at about table height. A standing or seated person shows up in that slice as a short curved line: their torso. If the radar sees a sudden movement and, within 2 seconds, a torso that was being followed disappears from the slice in open floor, and nobody comes back up at that spot for 6 seconds, this package says **"check on them: they may be on the floor here"**. When the person stands up again at that spot and stays up for 10 seconds, it clears by itself.

The check is **experimental**. It works from indirect evidence, which is why the screen says "check on them" and never "fall detected".

**Origin.** The design, every rule and every number are `IsekaiMaouDiablo`'s. This package is a TypeScript port of the original C++ detector so the server can run it, fed by the lines in [`docs/contract.md`](../../docs/contract.md). File and method names follow the original so the two can be read side by side:

| Original | Port |
|---|---|
| `PlaneScene` | `src/plane-scene.ts` |
| `Zone` (rectangle) | `src/zone.ts` (polygon, see below) |
| `FallDetector` | `src/fall-detector.ts` |
| X3 byte decoder | `src/x3-decoder.ts` (used by the original's parser checks; the hub decodes the X3 in this project) |
| every constant | `src/config.ts`, same names, values and comments |
| the original's 48 checks | `test/original.test.ts` on `test/sim.ts` |
| contract input and output | `src/frame.ts`, `src/monitor.ts`, `src/messages.ts`, `src/types.ts` |

## Run the tests

In this repo the package is part of the root workspace. Run `npm install` once at the repo root, then:

```sh
npm test -w @wth/fall
npm run typecheck -w @wth/fall
```

To try the folder by itself outside the repo: `cd packages/fall && npm install --no-workspaces && npm test`.

## Use it from the server

```ts
import { FallMonitor } from '@wth/fall';

const fall = new FallMonitor({ lidar_zero_offset_deg: 0, lidar_clockwise: true }); // same numbers as the tracker
fall.setZones(room.zones);            // contract zones; only `rest` and `exit` count
// for every hub line:
if (line.t === 'scan') fall.onScanLine(line);
if (line.t === 'radar') fall.onRadarLine(line);
// a few times a second, with the HUB clock (latest hub `ms` + time since it arrived):
fall.tick(hubNowMs);
const s = fall.status(hubNowMs);
// s.state: 'none' | 'possible_fall' | 'fall'
// s.level: 'normal' | 'warning' | 'emergency'   -> alert.level
// s.reason: null | 'possible_fall' | 'fall'      -> alert.reason
// s.message (plain words), s.location ([x, y] mm, contract frame), s.since_ms (hub ms),
// s.health, s.counters, s.last_vanish, s.transitions
```

All times inside are hub milliseconds (the `ms` in the lines), because the detector compares scan and radar times on one clock and handles the wrap of a uint32 millisecond counter. The server converts `since_ms` to Unix time for `alert.since_ts`.

Mapping to the alert: `Fallen` is `fall` (emergency). Every suspect case (the suspect reasons in `src/types.ts`) is `possible_fall` (warning). While the detector is `confirming` with a working LiDAR (the 6-second wait), `state` is still `none`; `detector_state: 'confirming'` is there if the app wants to show "checking".

A `possible_fall` does not escalate by time inside this package. Whether the alert engine escalates it is the server's call.

## The decision table

| Radar | LiDAR plane | Result |
|---|---|---|
| Sudden motion (at least 70, decoder `motion` units), or 3 empty target reports right after motion of at least 60 | Every tracked torso still there 2.8 s later | Nothing (counted as rejected) |
| Same trigger | A torso tracked for at least 1 s leaves the plane within 2 s of the trigger, outside any zone, into **open space**: the LiDAR now sees past that spot and nothing nearer was eating into its edge. No new torso rises there for 6 s | **`fall`** (`verified`). Clears only after a torso has risen at that spot and stayed up for 10 s. Someone walking up to help does not clear it, and LiDAR loss does not cancel it |
| Same trigger | The torso comes back up within 6 s (bending down, picking something up) | Nothing (counted as rejected) |
| Same trigger | The torso was lost beside something nearer: a partition, furniture or another person | **`possible_fall`** (`hidden_vanish`) for up to 60 s, cleared if a torso rises there |
| Same trigger | A LiDAR that was working has gone quiet, or drops out mid-check | **`possible_fall`**. A check in progress resumes when the LiDAR returns. Never a confirmed fall without it |
| No trigger | A torso left the plane into open space, outside any zone, and has been gone 30 s while the radar still senses someone | **`possible_fall`** (`vanished_torso`, possible slow collapse) |

A LiDAR that has never sent a scan raises nothing. A torso that was moving faster than 1.8 m/s just before it vanished is ignored. One that vanished more than 7 m away never counts as "open space", so it can reach `possible_fall` (hidden) at most.

## Input mappings

**1. Scans.** The 720 bins of 0.5 degrees are folded into the detector's 360 bins of 1 degree. Bin `j` of the detector is the nearer of contract bins `2j` and `2j+1`, after dropping returns under 120 mm or over 8000 mm. A scan with fewer than 90 returns is refused. The detector's thresholds are tuned to 1 degree bins, so folding keeps every one of them as designed.

**2. Coordinates.** Inside, the detector works in metres with `x = r·cos a`, `y = r·sin a`, `a` the LiDAR angle. In and out, the contract frame is used: mm, device at the origin, `+y` forward, `+x` right, bearing clockwise from straight ahead, with `bearing = (lidar_clockwise ? a : −a) + lidar_zero_offset_deg`. The same two settings are used by `packages/tracker`, so the server sets them once for both.

**3. Radar lines.** The contract's `radar` line (about 4 a second) is mapped as follows:

| Contract field | Goes to | Why |
|---|---|---|
| `motion` (number) and `targets` | `onRadarTargets(targets, motion, ms)` | `motion` is the same quantity the thresholds were written for |
| `motion: null` | not a target report | The node sends null when its target data is stale or the last frame was invalid |
| `occ: "occupied"`, or any line with `targets > 0` in the last 3 s | `onRadarPresence(true)` | The radar still senses someone |
| `occ: "vacant"` and no target in the last 3 s | `onRadarPresence(false)` | |
| `occ: "unknown"` and no target in the last 3 s | nothing | No information; presence goes stale by itself after 3 s |

"The radar still senses someone" means `occupied`, or a radar target reported in the last 3 s. `occ` alone is not enough, because it says "occupied" only for steady breathing within 1.5 m, while a drop in open floor is usually farther away.

**4. Zones.** The detector takes the contract's `room.zones` polygons, converts each vertex into the detector frame and tests containment by ray casting. Only `kind: "rest"` and `kind: "exit"` count; `other` is ignored; zones past eight are ignored and counted in `counters.zones_ignored`.

## The radar's `motion` value

- It is the fastest target speed in the radar's latest target frame, as the node reports it, passed through the hub unchanged into the line's `motion`. The thresholds 70 and 60 apply to it directly.
- It comes in steps of 17.28, so after rounding it is 0, 17, 35, 52, 69, 86, 104, and so on. "At least 70" therefore means a raw speed of at least 5, and "at least 60" means at least 4.
- The radar firmware sends the highest motion value and the highest target count seen since its previous report, so a short peak between two reports is kept.
- Both `motion` and `targets` cover every target in the frame, with no distance limit.

## Marking zones

A bed, a low armchair and a doorway all make a torso leave the plane in normal life. Mark each one once per room:

1. Have someone lie on the bed, sink into the armchair, walk out through the door. After each, read `status().last_vanish.location` (mm, contract frame): that is where the torso left the plane.
2. Draw a `rest` zone around each bed or low chair and an `exit` zone around each doorway, with some margin (about 0.6 m), in the room's `zones` (`room.zones` in the contract).
3. Repeat the action and check that `state` stays `none` and `last_vanish` lands inside the zone.

A torso leaving the plane inside a zone is never a fall, so do not make zones larger than needed.

## Demo set-up

- LiDAR level, on the table, with the floor area in clear view.
- A clear patch of floor about 1.5 to 2.5 m from the device, away from the table edge and furniture, with an exercise mat on it. Nobody walks between the device and the mat, and nobody stands behind it.
- Let the LiDAR learn the empty room for 6 s after start, with nobody in view (`status().health.lidar_learned` is true).
- Check `health.lidar_fresh` and that the radar line is arriving.

**The drop.** The person stands on the mat for 3 s, then goes down in one quick movement (a sudden kneel-and-roll onto the mat, never a real fall onto a hard floor) and stays flat and below the LiDAR plane.

**What the app shows.**
- 0 to 6 s after the drop: nothing new (`detector_state: 'confirming'`).
- At about 6 s: an emergency, "Check on them now: they may be on the floor about 1.8 m from the device, ...".
- The person stands up on the mat. After 10 s up, it clears by itself and the history keeps it.

**Reset.** Step off the mat and out of view and wait until `state` is `none`. If the layout changed, relearn the empty room.

## Limits

- Falls that start below the plane are not seen. This covers falls from a bed and sliding out of a low chair or wheelchair. Only the radar sees them.
- Slow, controlled collapses (grabbing furniture and sliding down) rarely produce the radar trigger. They become a suspicion only after 30 s.
- Low everyday positions held for more than 6 s outside a zone look like a fall. Examples: sitting on the floor, putting on shoes in a low seat, crouching under a table.
- It follows one torso per person, up to six people. People who stand close together, or a carer bending over someone, can merge or swap.
- Someone coming into view within 0.7 m of the spot counts as the person getting up. Furniture or a bag in the LiDAR plane next to the spot makes a `possible_fall` instead of a `fall`.
- The speed figures are engineering defaults, not calibrated values.

A ceiling-mounted fall radar that reports height directly (for example Seeed's MR60FDA2) gives direct evidence of a person on the floor and covers beds and chairs.

## Port notes

- **Clock:** every time is uint32 hub ms; differences use `>>> 0` (unsigned) and `| 0` (signed) where the C++ uses `uint32_t` and `int32_t` (`src/time.ts`).
- **Floats:** float64 instead of float32.
- **Fixed arrays:** typed arrays where the C++ has fixed arrays; tracks and vanishes stay fixed at 6 slots.
- **Zones:** polygons with ray casting instead of inclusive rectangles; a point exactly on an edge may fall either way.
- **Simulation:** the tests use the original room, torsos, sample angles and 8 mm noise, and each revolution becomes a hub-style 720-bin `scan` line.
