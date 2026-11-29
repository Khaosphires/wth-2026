# Hub firmware (ESP32-S3)

The hub is a GOOUUU ESP32-S3-N16R8 board. It does four jobs:

- Reads the YDLidar X3 over USB. The board is the USB host on its native (OTG) socket and talks to the adapter's CP210x bridge.
- Is the ESP-NOW master of one radar module and up to 8 door sensors ([`firmware/door-node`](../door-node/README.md)).
- Prints JSON lines to the laptop, as set out in [`docs/contract.md`](../../docs/contract.md) section A.
- Streams the same lines over Wi-Fi to the laptop (TCP port 8788) and uploads them to the cloud once a second.

Lines that start with `#` are for people. The server ignores them.

## Build environments

Set in `platformio.ini`. All use the same board settings: 16 MB quad flash, 8 MB octal PSRAM.

| Environment | What it adds | Laptop link |
|---|---|---|
| `hub_s3_n16r8_usb` | LiDAR on the native USB socket | USB cable to the TTL socket, 460800 baud |
| `hub_s3_n16r8_wifi` | The `usb` build plus a Wi-Fi hotspot join and a TCP stream on port 8788 | Wi-Fi, and the cable still works |
| `hub_s3_n16r8_cloud` | The `wifi` build plus an HTTPS upload to the cloud once a second | Wi-Fi, and the cable still works |
| `hub_s3_n16r8_uart` | LiDAR wired to GPIO18 (LiDAR TX to GPIO18, common ground), no USB host | USB cable to the TTL socket |
| `hub_s3_n16r8` | LiDAR wired to GPIO18, JSON on the native USB socket | USB cable to the native socket |

The demo uses `hub_s3_n16r8_cloud`.

## Wiring

See [`hardware/README.md`](../../hardware/README.md). In short: power bank port 1 to the **TTL** socket, **OTG** socket to the LiDAR adapter's **Data** socket, nothing in the adapter's Power socket.

## Secrets

The Wi-Fi and cloud builds need `src/secrets.h`. It is git-ignored and never committed.

```bash
cp src/secrets.example.h src/secrets.h
```

Then fill in:

| Name | Meaning |
|---|---|
| `HUB_WIFI_SSID`, `HUB_WIFI_PASS` | The hotspot. 2.4 GHz only. The password is 8 to 63 characters; the hub refuses an open hotspot |
| `HUB_CLOUD_HOST` | Host name only, with no `https://` and no path, for example `presense-xyz.vercel.app` (cloud build only) |
| `HUB_CLOUD_TOKEN` | The ingest token, 32 to 512 characters, no spaces (cloud build only) |

The firmware never prints the hotspot name, the password or the token. Without the cloud values the cloud build prints `# cloud: ... upload off` and behaves as the wifi build.

## Build, upload, monitor

```bash
cd firmware/hub-s3
pio run -e hub_s3_n16r8_cloud                                           # compile
pio run -e hub_s3_n16r8_cloud -t upload --upload-port <serial port>     # flash (460800 baud)
pio device monitor -e hub_s3_n16r8_cloud                                # watch the lines
```

Always name the port. Flash through the **TTL** socket, because the OTG socket is the LiDAR's. The laptop link is 460800 baud (`HUB_SERIAL_BAUD`).

Host tests (no PlatformIO, no board):

```bash
cd firmware/hub-s3/test/host && make
```

The radar wire format is [`firmware/shared/radar_protocol.h`](../shared/radar_protocol.h), and the door format is [`firmware/shared/wth_door_protocol.h`](../shared/wth_door_protocol.h). Both are included with `-I../shared`.

## Output lines

Section A of [`docs/contract.md`](../../docs/contract.md) defines the lines. In short:

| Line | When | Holds |
|---|---|---|
| `status` | every second | LiDAR and radar state, door list, firmware version |
| `scan` | once per LiDAR turn | 720 distances, one per 0.5 degrees, in mm (0 = no return) |
| `radar` | about 4 a second | occupancy, heart and breathing rate, distance, position, motion |
| `door` | on each crossing | door id and running crossing count |

Missing data is `null`, never a made-up number. The `radar` line also carries `why`, a reason code 0 to 3 for the occupancy state.

## The `#` lines

```
# hub-s3 fw 0.5.0 env hub_s3_n16r8_cloud
# lidar: USB host on the native socket (CP210x adapter), host ready
# lidar: locked at 115200 baud
# radar: ESP-NOW ready, searching
# radar: paired node id 1
# door: 1 node(s) paired: [1]
# net: joined ip=172.20.10.3 channel=6 rssi=-48
# net: client connected
# cloud: first batch accepted
# diag lidar good=812 badcs=0 badlen=0 skipped=3 baud=115200 locked=1 switches=0 revs=58
# diag radar ready=1 state=2 telem=21 invalid=0 version=0 other=0 silent=0 jointimeout=0 rxoverflow=0 senderr=0 out_dropped=0
# diag door new=7 dup=1 invalid=0 version=0 conflicts=0 full=0 held=0 jointimeout=0 unknown_magic=0
# diag net joined=1 ip=172.20.10.3 channel=6 rssi=-48 client=1 net_dropped=0 reconnects=0 heap_min=151234
# diag cloud ok=42 fail=0 dropped_batches=0 dropped_lines=0 last_status=202 rtt_ms=180 batch_bytes=2440 heap_min=98000 stack_min=5200 reply_drops=0
```

(Example values.) A healthy hub shows `status` every second, `lidar_baud` not null, a `radar` line about 4 times a second once paired, and `out_dropped=0`.

## Wi-Fi link (`src/core/net_link.*`)

- The hub joins the hotspot as a station and sends the same lines it prints on serial to one TCP client on port 8788. It advertises itself by mDNS as `presense-hub.local` (service `_presense._tcp`).
- ESP-NOW starts at boot and never waits for the hotspot. Once joined, the radio sits on the hotspot's channel, and the radar and door sensors follow it by their own channel search.
- While not joined, the hub tries once every 15 s.
- One TCP client at a time. A new connection replaces the old one. Lines go through their own 32 KB ring, so a client always starts on a whole line.
- Modem sleep is off. Driver log output is silenced so no log text can land inside a JSON line.

## Cloud upload (`src/cloud_upload.*`)

Once a second the hub POSTs a batch to `https://<HUB_CLOUD_HOST>/api/ingest` with `Authorization: Bearer <HUB_CLOUD_TOKEN>`.

- A batch holds every `status`, `radar` and `door` line since the last batch (at most 39), then the latest LiDAR scan as `{"t":"scan","ms":..,"d64":"<base64 of 720 little-endian uint16 mm>"}`. `#` lines are never uploaded.
- Envelope: `{"v":1,"device":"hub-1","boot":"<8 random chars per boot>","seq":<0 at boot, +1 per batch>,"lines":[...]}`.
- The upload runs in its own task and never holds up the LiDAR loop. One TLS connection is kept alive between batches. A batch that does not go through is sent once more, then dropped.
- A refused token (401) pauses uploads for 60 s.
- Certificates are checked against the bundle built into the ESP-IDF core.

The endpoints are described in [`cloud/README.md`](../../cloud/README.md).

## Pairing the radar and door sensors

- **Radar.** The radar module pairs by itself. It sweeps the radio channels, finds the hub and is given node id 1. It stays bound to this hub across reboots. To free it, hold its BOOT button for 6 s.
- **Door sensors.** The hub gives a fresh door sensor the lowest free id from 1 to 8. For 10 s after the hub starts it does not answer fresh sensors, so sensors that are already bound can report their ids first. See [`firmware/door-node/README.md`](../door-node/README.md).
- Each received ESP-NOW frame goes to the radar link if its first byte is `0xA7`, or to the door link if it is `0xD7`.

## Files

- `platformio.ini`: the build environments
- `src/main.cpp`: Arduino glue (UART, USB host, ESP-NOW, output)
- `src/hub_config.h`: pins, buffer sizes, pins the build refuses
- `src/cloud_upload.*`: the upload task
- `src/core/x3_decoder.*`: X3 packet decoder
- `src/core/scan_assembler.*`: 720-bin revolution assembly
- `src/core/baud_probe.*`: LiDAR baud selection (115200, then 153600)
- `src/core/cp210x.*`: CP210x USB requests
- `src/core/radar_link.*`: radar pairing and telemetry decode
- `src/core/door_link.*`: ESP-NOW master for up to 8 door sensors
- `src/core/net_link.*`: hotspot join and retry decisions
- `src/core/cloud_batch.*`, `cloud_policy.*`: batch builder and reply handling
- `src/core/json_out.*`: the contract lines
- `src/core/out_queue.h`: non-blocking output ring
- `src/secrets.example.h`: placeholders for `src/secrets.h`
- `test/host/`: host tests
