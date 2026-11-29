# Door sensor (IR obstacle module and ESP32-S3)

A small unit that sits at a doorway. When someone passes, it sends the hub a **crossing**. It does not know which way the person went, so nothing in the system says "entered" or "left" because of it.

It pairs with the hub over ESP-NOW. The radio messages are defined in [`firmware/shared/wth_door_protocol.h`](../shared/wth_door_protocol.h). The hub supports up to 8 door sensors; the demo runs one.

## Which environment

Read the text printed on the module's metal can.

| Marking on the module | Flash | Environment |
|---|---|---|
| `ESP32-S3-WROOM-2` (for example `N32R16V`) | octal | `door_s3_octal` (default) |
| `ESP32-S3-WROOM-1`, `-1U` or `MINI-1` (for example `N8R2`, `N16R8`) | quad | `door_s3_quad` |

The door sensor uses no PSRAM. If a build boot-loops, use the other environment.

## Wiring

| Module pin | Goes to | Notes |
|---|---|---|
| VCC | Board **3V3** | Power the module from 3.3 V, not 5 V, so its output can never put more on the ESP32 pin than the pin tolerates |
| GND | Board GND | |
| OUT | Board **GPIO4** | `DOOR_SENSOR_PIN` in `src/door_config.h`. Read with the internal pull-up on |

Many of these modules have a range screw and an enable jumper. Leave the jumper as shipped.

The default polarity is active-low: OUT goes low when something is in front. For the other polarity build with `-DDOOR_SENSOR_ACTIVE_LOW=0`.

The firmware refuses these pins at compile time: 0, 3, 45, 46 (strapping), 19, 20 (USB), 26 to 37 (flash and PSRAM), 43, 44 (UART0), 47, 48.

## Where to mount it

These are short-range reflective sensors. A person must pass within the range set by the screw.

- Mount it on the door frame at about hip height (0.8 to 1.0 m), facing across the opening.
- If the doorway is wider than the range, mount it where people pass closest.
- Keep the door leaf out of the sensor's view. A door parked in front of the sensor reads as "blocked" and counts no crossing.
- Avoid direct sunlight on the sensor face.

## What counts as a crossing (`src/core/crossing_detector.*`)

| Constant | Value | Meaning |
|---|---|---|
| `kSettleMs` | 15 ms | A level counts only after it has held this long |
| `kMinActiveMs` | 120 ms | Shorter blocks are not a person |
| `kMinGapMs` | 400 ms | A block starting sooner than this after the last one cleared is the same person |
| `kStuckMs` | 5000 ms | Blocked longer than this: the node reports `blocked`, and that episode counts no crossing |

A crossing is counted when the sensor clears. A sensor that is blocked at power-up is not counted.

## Build, upload, monitor

```bash
cd firmware/door-node
pio run -e door_s3_octal                          # compile
pio run -e door_s3_octal -t upload                # flash
pio device monitor -e door_s3_octal               # 115200
cd test/host && make                              # host tests, no board needed
```

Logs go to the native USB port and to UART0 at 115200, so either USB socket on the dev board shows them.

## Pairing

1. Power the hub first, with the door sensor near it.
2. Power the door sensor. It has no id yet, so it sweeps radio channels 1 to 13, 1.5 s each.
3. When it lands on the hub's channel it hears the hub's probe and answers. The hub waits 10 s after its own start before answering fresh sensors.
4. The hub gives it the lowest free id (1 for the first). The sensor saves the hub's MAC, the channel and its id in flash.
5. From then on the sensor talks only to that hub, even after either one restarts, and keeps its id.
6. To move it to another hub or free its id, hold BOOT for 6 s, or type `UNBIND <id>` on its serial port. Short taps do nothing.

Pairing normally takes under 30 s.

## A healthy log

```
door-node fw 0.1.0 env door_s3_octal protocol v1 magic 0xD7 boot_id 5A1C09E2
door: sensor GPIO4 active-low, unbind hold BOOT 6 s or UNBIND <id>, LED -1
door: ASSIGNED id 1 by hub 7C:DF:A1:xx:xx:xx on channel 1 (saved)
door: paired id 1 hub 7C:DF:A1:xx:xx:xx channel 1
door: CROSSING n=1 seq=1 paired=1
door: diag blocked=0 stuck=0 crossings=1 short=0 merged=0 stuck_eps=0 pending=0 acks=1 invalid=0 other_hub=0 store_fail=0 rx_overflow=0 send_err=0 ch=1
```

(Example values.) `paired` appears, then one `CROSSING` line per person who walks past. In `diag`, `pending=0` a moment after each crossing means the hub acknowledged it.

## Tuning at the doorway

1. Hold a hand 5 cm in front of the module. Its on-board "obstacle" LED lights.
2. If `diag blocked=` reads 1 with nothing in front and 0 with a hand there, the polarity is the other way round: build with `-DDOOR_SENSOR_ACTIVE_LOW=0`.
3. Walk through the middle of the doorway. Each pass gives one `CROSSING` line. If passes are missed, turn the range screw or move the module closer to where people pass. `short=` rising means the sensor only grazes the person.
4. `other_hub=` rising means the sensor is bound to a different hub. Hold BOOT for 6 s to free it.

## Files

- `platformio.ini`: `door_s3_octal` (default) and `door_s3_quad`
- `src/door_config.h`: pins, polarity, BOOT, LED, pin check
- `src/main.cpp`: Arduino glue (sensor sampling, ESP-NOW, saved pairing, logs, unbind)
- `src/core/crossing_detector.*`: the crossing rules
- `src/core/node_link.*`: the pairing state machine
- `src/core/node_controls.h`: the 6 s hold detector and the `UNBIND <id>` parser
- `test/host/`: host tests (the hub's host tests also run this state machine against the hub's door link)
