# Message contract

One source of truth for the three links in the system. Owner: `Khaosphires`. Change it only through the owner; the hub firmware, the server and the web app are all built against this file.

```
LiDAR + radar ──▶ hub (ESP32-S3) ──[A: USB serial]──▶ server (laptop) ──[B: WebSocket]──▶ web app
                                                                      ◀──[C: WebSocket]──
```

Rules for every message:
- JSON, UTF-8. Distances in millimetres, angles in degrees, times in milliseconds.
- **Missing data is `null`, never `0` and never a made-up value.** A screen must be able to tell "no reading" from "a reading of zero".
- Coordinates: the device is the origin. `+y` points out of the front of the device (the way the radar faces at rest), `+x` to the device's right, seen from above. A bearing of 0° is straight ahead; positive is clockwise seen from above; range −180 to +180.

## A. Hub → server (USB serial or Wi-Fi TCP, one JSON object per line)

Serial speed depends on the board. Fallback hub (hack-pack S3, firmware 0.2.1): native USB, so the baud number is ignored. Main hub (GOOUUU ESP32-S3-N16R8, firmware 0.3.0 and later): its CH340 serial-bridge socket at **460800 baud** (921600 arrives garbled through this bridge). Start the server with `npm run serve -- --port /dev/cu.usbserial-110 --baud 460800`. The lines are the same on every board.

**Link A over Wi-Fi.** Hub firmware 0.4.0 and later (build `hub_s3_n16r8_wifi`) joins a phone hotspot and sends the **same lines** to one TCP client on port 8788 (name `presense-hub.local`). The serial output stays as it is, so the cable still works with that build. Start the server with `npm run serve -- --tcp presense-hub.local` (or `--tcp <address>:8788`). `health.source` reads `"serial"` on this link too. The hub ignores anything sent to it.

| `t` | When | Fields |
|---|---|---|
| `scan` | Once per LiDAR revolution (about 6 per second) | `ms` hub uptime · `mm` array of 720 integers; index `i` is the distance at LiDAR angle `i × 0.5°`; `0` means no return in that bin |
| `radar` | Each radar frame received (about 4 per second) | `ms` · `node` · `occ` `"occupied"`, `"vacant"` or `"unknown"` · `why` the radar's reason code, 0 to 3 (0 occupied on a fresh report, 1 occupied through the hold, 2 not occupied because breathing is missing, 3 not occupied for another reason); sent by hub firmware 0.2.1 and later, absent before; a bench diagnostic only, nothing may be decided from it · `heart` bpm or `null` · `breath` breaths/min or `null` · `dist_mm` or `null` · `tx_mm`, `ty_mm` radar's own target position or `null` · `targets` count · `motion` the radar's motion value for its target, as the radar firmware reports it (units not verified), or `null` · `frames` radar frame counter |
| `door` | Each time someone crosses a door sensor | `ms` · `door` the door node's id, 1 to 8 · `crossings` that node's running count since it started |
| `status` | Once per second, always | `ms` · `lidar` true/false (a valid scan in the last 2 s) · `lidar_hz` or `null` · `lidar_baud` or `null` · `radar_paired` true/false · `radar_age_ms` since the last radar frame or `null` · `doors` array of `{id, age_ms, blocked}` for every door node paired with this hub (empty if none): `age_ms` since that node was last heard, `blocked` true while something is in front of its sensor; a door node appears in this list only once the hub has had its first status from it · `fw` hub firmware version |

Reading rules for the server:
- A line that starts with `#` is a human-readable diagnostic from the hub (boot info, counters). Skip it.
- Skip any line that does not parse. The first line after connecting can be cut short, and boot text can arrive garbled.
- Judge the radar as offline from `radar_age_ms`, not from `radar_paired`: the hub keeps `radar_paired` true for up to 30 s after the radar goes silent.

LiDAR angle: as the X3 reports it. Its datasheet says clockwise positive, zero in front of its motor. The server holds one number, `lidar_zero_offset_deg`, that turns LiDAR angles into the coordinates above; it is set on the bench.

Example lines:
```json
{"t":"status","ms":12000,"lidar":true,"lidar_hz":6.1,"lidar_baud":115200,"radar_paired":true,"radar_age_ms":180,"doors":[{"id":1,"age_ms":420,"blocked":false}],"fw":"0.2.1"}
{"t":"door","ms":12400,"door":1,"crossings":7}
{"t":"radar","ms":12010,"node":1,"occ":"occupied","why":0,"heart":71.4,"breath":14.2,"dist_mm":820,"tx_mm":-40,"ty_mm":815,"targets":1,"motion":3,"frames":4410}
{"t":"scan","ms":12050,"mm":[0,0,1520,1518,"… 720 values …"]}
```

## B. Server → web app (WebSocket `ws://localhost:8787`, one JSON object per message)

Every message has `type` and `ts` (server clock, Unix ms). On connect the server sends the latest of each type at once.

| `type` | Sent | Fields |
|---|---|---|
| `room` | On connect and when the learned room changes | `status` `"learning"` or `"ready"` · `outline` array of `[x, y]` points in mm (the walls and furniture the LiDAR sees, in scan order) · `zones` array of `{id, name, kind, polygon}` where `kind` is `"rest"` (a bed or low chair), `"exit"` (a doorway) or `"other"`, and `polygon` is `[x, y]` points |
| `person` | About 6 per second | `present` true/false · `x_mm`, `y_mm` or `null` · `bearing_deg` or `null` (the angle the radar would turn to) · `distance_mm` or `null` · `speed_mms` or `null` · `heading_deg` direction of travel, or `null` when not present or not moving · `still_s` seconds without movement, or `null` · `zone` zone id or `null` · `predicted_path` array of 4 `[x, y]` points in mm, where the model expects the person over the next 2 s (one point every 0.5 s), or `null` when not present |
| `vitals` | About 4 per second | `occupancy` `"occupied"`, `"vacant"` or `"unknown"` · `heart_bpm` or `null` · `breath_rpm` or `null` · `distance_mm` or `null` · `age_ms` since the radar's last frame, or `null` if none yet |
| `alert` | On every change, and once per second while not `normal` | `level` `"normal"`, `"warning"` or `"emergency"` · `reason` `"still_too_long"`, `"sensor_offline"`, `"possible_fall"`, `"fall"` or `null` · `message` plain words for the panel · `location` `[x, y]` in mm where the concern is (where the person was last seen, or where they are standing still), or `null` · `since_ts` or `null` · `escalates_at_ts` when a warning will become an emergency by itself, or `null` · `history` the last 20 level changes and demo-switch changes, newest first, each `{ts, level, reason, message}` · `still_alerts_paused` true while the laptop's demo switch pauses `still_too_long` (see section C); a sender that omits it is read as `false` |
| `habits` | On connect and when it changes, at most once every 5 s | `status` `"learning"` or `"ready"` · `places` array of `{id, name, x_mm, y_mm, visits, usual_stay_s}`: the spots where this person tends to stop (`name` is `null` for a spot the model found by itself) · `likely_next` `{place_id, probability}` or `null`: where they usually go next from where they are now · `learned_from` `{source, minutes}` where `source` is `"synthetic"`, `"recorded"` or `"live"`: what data the habits were learned from |
| `doors` | On connect, on every crossing, and once per second | `doors` array of `{id, name, online, blocked, crossings, last_crossing_ts}`: `name` comes from the server's config (for example "Bedroom door") or is `null`; `online` is false when the node has not been heard for 5 s; `last_crossing_ts` is `null` until the first crossing since the server started. Empty array when no door sensor is paired |
| `health` | Once per second | `hub`, `lidar` each `"online"` or `"offline"` · `radar` `"online"`, `"offline"` or `"unpaired"` · `source` `"serial"`, `"replay"` or `"mock"` |

`vitals` are readings for display. They never raise an alert by themselves. `occupancy` is the radar's own view of the space within about 1.5 m in front of it: `"vacant"` means nobody breathing within that range, not that the room is empty. Use `person` for whether someone is in the room.

`habits` is what the AI has learned about this one person. `learned_from` must be shown wherever habits are shown, so we never present habits learned from simulated data as if they were real.

A door sensor reports that **someone crossed the doorway**. It does not know which way they went, so nothing in the system may say "entered" or "left" on the strength of a door sensor. A door sensor going offline shows in `doors`; it does not raise an alert.

Warnings follow the person's habits. A stay becomes a warning when it is unusually long **for this person in that place**, judged from `habits`. Where there is not enough history yet, a fixed limit from the server's config is used. The `message` says which applied.

The fall check is **experimental**. It works from the person's torso disappearing from the LiDAR's view, which is indirect evidence, and it has only been tested in simulation. `fall` (emergency): the radar saw a sudden movement and, within 2 s, a torso that had been tracked left the LiDAR's plane into open space, outside any `rest` or `exit` zone, and nothing rose there for 6 s. `possible_fall` (warning): the weaker cases, such as a torso lost beside furniture, or gone for 30 s while the radar still senses someone. Both clear by themselves once a torso has risen at that spot and stayed up for 10 s. Words on screen stay at "check on them"; never "fall detected" as a certainty.

Alerts are automatic. The web app is the caretaker's view: there is no acknowledge and no dismiss. A warning becomes an emergency by itself if its cause is still there at `escalates_at_ts`, and any alert returns to `normal` by itself when the cause clears (the person moves, or the sensor comes back). `history` keeps what happened so a caretaker who looks later still sees it.

The one exception is the laptop page's demo switch (`set_still_alerts`, section C), for booth demos where someone sits still. While it is on, `still_too_long` is never raised: a `still_too_long` warning or emergency that is up drops at once to the next cause by precedence, or to `normal`. Falls, possible falls and sensor offline still alert. Pausing adds one `history` entry, "Still-too-long alerts paused for the demo"; resuming adds "Still-too-long alerts resumed". After resuming, stillness is counted from the moment of resuming, so a warning needs the full warning time again. Every `alert` carries `still_alerts_paused`; the family link shows the pause but has no switch. The switch lives in the server's memory only and starts off.

## C. Web app → server (same WebSocket)

| `type` | Effect |
|---|---|
| `relearn` | Forget the learned room and learn it again (the room must be empty) |
| `set_still_alerts` | `paused` true or false. The laptop's demo switch: pause or resume the `still_too_long` alert only (see section B). The server sends an `alert` at once with the new `still_alerts_paused` |

Neither message has a reply of its own.
