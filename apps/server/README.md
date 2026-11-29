# apps/server

The laptop-side server. It speaks the message contract in [`docs/contract.md`](../../docs/contract.md) (types and validators in `packages/contract`). The web app connects to `ws://localhost:8787`.

Two modes, one WebSocket server (`src/server.ts`):

- **mock**: a scripted fake of the whole system, so the web app runs with no hardware.
- **serve**: reads the real hub over Wi-Fi (TCP), over USB serial, or from a recorded `.jsonl` file, and sends every contract message: `room`, `person`, `vitals`, `alert`, `habits`, `doors`, `health`. Behind it are the person tracker, path predictor and habit model (`@wth/tracker`), the experimental fall check (`@wth/fall`) and the alert engine (`src/alert/engine.ts`).

## Run

From the repo root (Node 22 or newer):

```bash
npm install
npm run mock                                              # the demo loop on ws://127.0.0.1:8787
npm run mock -- --speed 10                                # script 10x faster
npm run mock -- --scenario idle|offline|fall

npm run serve -- --tcp presense-hub.local                 # the hub over Wi-Fi (TCP port 8788), or --tcp 192.168.1.50:8788
npm run serve -- --port <serial port> --baud 460800       # the hub over a USB cable
npm run serve -- --tcp presense-hub.local --record recordings/walk-01.jsonl              # serve and record
npm run serve -- --tcp presense-hub.local --record recordings/walk-01.jsonl --record-only   # record only
npm run serve -- --replay recordings/walk-01.jsonl [--loop] [--replay-speed 2]           # play a recording back

npm run fake-hub -w apps/server -- recordings/walk-01.jsonl [--port 8788] [--speed 1] [--loop]   # stand-in hub for --tcp, no hardware
npm run sim-recording -w apps/server -- --kind demo       # write a simulated recording (apps/server/recordings/sim-demo.jsonl)
npm run serve -- --replay apps/server/recordings/sim-demo.jsonl     # rehearse with no hardware

npm run serve -- --tcp presense-hub.local --publish https://<site>.vercel.app   # also publish to the cloud

npm test -w apps/server
npm run typecheck -w apps/server
```

`recordings/` and `data/` are git-ignored.

| Flag | Mode | Meaning |
|---|---|---|
| `--scenario demo\|idle\|offline\|fall` | mock | Default `demo` |
| `--speed N` | mock | Script speed-up, default 1 |
| `--port <path>` | serve | The serial port of the hub (not the WebSocket port) |
| `--tcp <host[:port]>` | serve | Read the hub over TCP (the laptop connects; the hub listens on port 8788). Host can be a name (`presense-hub.local`), an IPv4 address, or `[ipv6]:port`. Not with `--port` or `--replay`. A connection that is silent for 5 s is dropped and reopened; it reconnects every 1 s |
| `--baud N` | serve | Serial baud rate. The hub uses 460800 |
| `--replay <file>` | serve | Play a `.jsonl` file of hub lines (timing from each line's `rx` arrival time if it has one, else its hub `ms`) |
| `--replay-speed N`, `--loop` | serve | Replay speed, restart at the end |
| `--record <file>` | serve, with `--port` or `--tcp` | Write every accepted hub line with its arrival time to a new file (never overwrites) |
| `--record-only` | serve, with `--record` | Record only: no WebSocket server, no tracker |
| `--weights <file>` | serve | Predictor weights; default `packages/tracker/weights/default.json` |
| `--habits <file>` | serve | Habit file to load and save, overriding `habits.path`. With `--replay`, habits stay in memory unless this is given |
| `--publish <base URL>` | serve | Also send the latest messages to the cloud (below). `https://` only. The site's base URL only: no path, query or user name. Not with `--record-only` |
| `--seed-habits` | serve | Add the tracker's simulated routine to the habits first (labelled `synthetic`) |
| `--ws-port N` | both | WebSocket port, default 8787 |
| `--host H` | both | Bind address, default `127.0.0.1` |
| `--allow-origin URL` | both | Extra browser origin allowed to connect (repeatable). Localhost origins are always allowed |
| `--config path` | both | Default `apps/server/config.json` |

At startup serve prints which prediction layer is active and what its weights were trained on, what the habits were learned from, where habits are saved, and whether the fall check is running.

## Config: `apps/server/config.json`

| Key | Default | Meaning |
|---|---|---|
| `stillnessWarnS` | 20 | The fixed limit. Still at least this long, where the habits cannot judge the stay and not in a rest zone, is a warning |
| `escalationS` | 15 | A `still_too_long` or `sensor_offline` warning whose cause is still there this long after it began becomes an emergency |
| `hubOfflineAfterMs` | 3000 | No valid hub line for this long: hub offline |
| `radarOfflineAfterMs` | 3000 | Radar offline when the hub's `radar_age_ms` is over this |
| `doorOfflineAfterMs` | 5000 | A door sensor not heard for this long is offline |
| `doors` | `{"1": "Room door"}` | Door id (1 to 8, as a string) to its name |
| `zones` | chair (`rest`), doorway (`exit`) | `{id, name, kind, polygon}` in contract mm. Used by the tracker, the alert engine (rest zones) and the fall check (rest and exit zones; at most 8). Sent in `room` |
| `tracker.lidar_zero_offset_deg` | 0 | Contract bearing of LiDAR angle 0. Used by the tracker and the fall check |
| `tracker.lidar_clockwise` | true | LiDAR angles grow clockwise seen from above. Used by both |
| `tracker.<key>` | the tracker's defaults | Any key from `packages/tracker/README.md` ("Config"). `zones` come from the top-level `zones`, and the habit file path from `habits.path` |
| `habits.path` | `data/habits.json` | Habit model file, relative to `apps/server/` |
| `habits.saveEveryS` | 60 | Save interval (atomic write). Also saved on Ctrl+C |
| `habits.seedDays`, `habits.seedCyclesPerDay`, `habits.seedRandom` | 3, 5, 7 | For `--seed-habits`: simulated days, chair-table-door loops per day, random seed |
| `alerts.stillCarryRadiusMm` | 250 | After a gap in view, a person seen again within this of where they were still is on the same stop and the count continues |
| `alerts.personStaleMs` | 1000 | A `person` older than this is not an observation |
| `fallCheck.enabled` | true | Run the experimental fall check. Off: no `fall` or `possible_fall` alert |
| `mock.*` | | Settings for the mock only |

## What serve sends

| Message | When | From |
|---|---|---|
| `room` | At start (`learning`), when the tracker finishes learning (`ready`, outline of 720 points), on relearn | Tracker |
| `person` | Every scan | Tracker. While the room is learning, `present: false` with every field null. If no scan arrives for 1 s, the same "nothing known" person is sent once a second so a screen never keeps a stale position |
| `vitals` | 4 a second | Hub `radar` lines. Readings are null unless `occupied`; `unknown` with a growing `age_ms` when the radar goes quiet |
| `alert` | On every change, and once a second while not normal | Alert engine |
| `habits` | At start, then when it changes, at most once every 5 s | Habit model |
| `doors` | On connect, on every crossing, once a second | Hub `status.doors` and `door` lines |
| `health` | Once a second | Hub watchdog and `status` lines |

Client messages are listed in [`docs/contract.md`](../../docs/contract.md). `relearn` relearns the room (the room must be empty) and recreates the fall check. No client message acknowledges or dismisses an alert.

## Alert rules

1. **Still too long (warning).** If the habit model knows the place where the person stands still and has at least 5 past stays there, the stay is a warning when it is unusually long for this person (above their own 90th percentile). Otherwise the fixed limit applies: still for at least 20 s. The message says which, for example `Still for 45 s at the window. Usual stay here is about 15 s.` or `Still for 20 s. No usual pattern here yet.`
2. **Rest zones.** Inside a `rest` zone the fixed limit never applies. Only a stay unusually long for that person raises a warning.
3. **Escalation.** A warning whose cause is still there 15 s later becomes an emergency by itself. It returns to normal by itself as soon as the cause clears.
4. **Fall check.** `fall` is an emergency at once. `possible_fall` is a warning and never escalates by time.
5. **Precedence** when several causes hold: fall, then possible fall, then still too long, then sensor offline.
6. **Fully automatic.** An emergency clears by itself when its cause is gone. `history` keeps the last 20 level changes, newest first. There is no dismiss.
7. **Doors** never raise an alert.
8. **Sensor offline (warning)** when the hub, the LiDAR or the radar is offline. It escalates after 15 s like any warning.
9. **Precedence never lowers a level.** The level is the highest among the active causes.
10. **Unknown is never "all fine".** While the room is learning, the LiDAR or hub is offline, or the person is out of view, the stillness count is paused, not reset. An alert already up stays up and its message says why the person is not seen.
11. **Heart and breathing readings never raise or change an alert.**

## Publishing to the cloud (`--publish`)

`serve --publish https://<site>` keeps the local WebSocket exactly as it is and also posts the newest outgoing messages to `<site>/api/publish`, so the family link can show them. It works with `--port`, `--tcp` and `--replay`.

- **Token.** `PRESENSE_PUBLISH_TOKEN`, at least 32 characters, read from the environment. If a file `.env.local` exists at the repo root it is loaded first (a variable already set in the environment wins). Without a token the server refuses to start and names the variable, never the value. The token is sent only in the `Authorization: Bearer` header and is never logged.
- **What it sends.** Every 400 ms, in one request: `POST /api/publish`, body `{"v":1,"messages":[...]}`. `messages` holds the newest message of each type (`room`, `person`, `vitals`, `alert`, `habits`, `doors`, `health`) that changed since the last successful send. Nothing is sent when nothing changed.
- **One request at a time**, 3000 ms timeout. After a failure the next attempt waits at least 2000 ms, and the newest values go out then.
- **Redirects are refused**, so the token cannot follow a redirect to another host.
- Code: `src/cloud/publisher.ts`, tests `test/cloud-publisher.test.ts`.

## Recording, replaying, retraining

`--record <file>` writes every accepted hub line plus `rx`, the server's Unix ms when it arrived, one JSON object per line. Rejected lines and `#` diagnostics are not written. An existing file is never overwritten. The same file replays and trains.

Retrain on recordings (each file starts with the room empty for 10 s):

```bash
npm run train -w packages/tracker -- "$PWD/recordings/walk-01.jsonl" "$PWD/recordings/walk-02.jsonl" --out weights/bench.json
npm run serve -- --tcp presense-hub.local --weights packages/tracker/weights/bench.json
```

(`npm run ... -w packages/tracker` runs inside that folder, hence the absolute recording paths.) Compare with `npm run evaluate -w packages/tracker`.

## Habits

- Stored at `habits.path` (default `apps/server/data/habits.json`), loaded at start, updated as the tracker runs, and saved every `habits.saveEveryS` and on shutdown.
- A replay never touches the live file: it learns in memory unless `--habits <path>` is given.
- `learned_from.source` holds one word: `synthetic` if any simulated minutes are in the model, else `recorded` if any recorded, else `live`. The real split is logged at start and every minute.
- `--seed-habits` runs the tracker package's simulated routine (chair, table, door) into the model, labelled `synthetic`.
- An unfinished stop (the person still when the server stops) is not saved as a visit.

## The fall check

`@wth/fall` ([`packages/fall/README.md`](../../packages/fall/README.md)) is wired in behind `fallCheck.enabled` (default on). Serve feeds it every `scan` line and every `radar` line, the zones, and the same `lidar_zero_offset_deg` and `lidar_clockwise` as the tracker. It runs on the hub's clock and learns the empty room by itself in 6 s. A hub clock that jumps back by more than 5 s (hub restart) recreates it. Its state goes to the alert engine; the message is the fall package's own ("Check on them ...", never "fall detected").

## Door sensors

A door sensor reports that someone crossed the doorway. It does not know which way, so nothing in the server describes a crossing as entering or leaving. A door going offline shows in `doors` and never raises an alert.

The bridge keeps one state per door id, from hub `status.doors` and `door` lines:

- `name`: from `config.doors`, else `null`.
- `online`: false when the hub is offline, or the latest `status` does not list the sensor, or it was not heard within 5000 ms.
- `blocked`: from the latest status; false while offline.
- `crossings`: the hub's running count from the last `door` line.
- `last_crossing_ts`: the server clock when the last `door` line arrived.
- A door that drops out of the list stays in `doors` as offline, with its count.

## The mock

The mock does not use the alert engine. Its levels are scripted, and its wording follows the habits. The loop is about 114 s:

- The room learns for 3 s, then `ready` with a rest-zone chair and a doorway.
- A person steps in at the doorway (door crossing 1), walks to the chair and sits. Vitals appear after about 11 s of stillness.
- They get up, walk to a spot outside the rest zone and stop. A warning, then an emergency, follow.
- They move again and the alert clears by itself.
- A sudden movement, then they vanish from the LiDAR plane: a `fall` emergency 6 s later. They reappear and it clears after 10 s visible. On alternate loops they are lost beside furniture instead: a `possible_fall` warning.
- They walk out through the door (crossing 2). The radar goes offline for a while: a `sensor_offline` warning.

Scenarios: `idle` (nobody ever, everything online), `offline` (LiDAR, radar and door offline), `fall` (a short loop of just the fall).

## Try it from a browser console

```js
const ws = new WebSocket('ws://localhost:8787');
const counts = {};
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  counts[m.type] = (counts[m.type] ?? 0) + 1;
  if (m.type === 'alert' || m.type === 'habits') console.log(m.type, m);
};
ws.onopen = () => console.log('connected');
ws.onclose = () => console.log('closed', counts);
// ws.send(JSON.stringify({ type: 'relearn' }));  // only works while the room is empty
```

## Setting up a room

1. **Hub lines arriving.** Start serve with `--record recordings/room-01.jsonl`. The log says the hub is online, and `health` shows `hub`, `lidar` and `radar` online.
2. **Room learns.** Keep the room empty for the first 10 s. `room` goes from `learning` to `ready`. If someone was in view, send `relearn` from the app.
3. **Outline.** The floor plan shows walls and furniture where they are. If it is mirrored left to right, flip `tracker.lidar_clockwise`.
4. **Zero offset.** Stand straight in front of the device at about 2 m: `x_mm` is about 0, `y_mm` about 2000 and `bearing_deg` about 0. If the bearing reads 90, set `tracker.lidar_zero_offset_deg` to `-90` (current offset minus the reading) and restart.
5. **Zones.** Stand in the chair and the doorway and read `x_mm`, `y_mm`. Edit `zones` (rest for the chair or bed, exit for the doorway) and restart.
6. **Alerts.** Stand still outside every zone: a warning at 20 s, an emergency 15 s later, normal as soon as you move.

## Layout

```
src/main.ts               CLI (mock / serve / record)
src/server.ts             WebSocket server shared by mock and serve
src/serve.ts              serve wiring: tracker + habits + fall check + alert engine
src/bridge.ts             hub events -> health / vitals / doors / room / person / habits / alert
src/seams.ts              Tracker, AlertEngine, FallSignal and habit-judgement interfaces
src/alert/engine.ts       the alert rules
src/tracking/stack.ts     @wth/tracker: weights, habit file, place lookup
src/tracking/seed.ts      --seed-habits
src/tracking/fall-check.ts  @wth/fall on the hub clock
src/hub/                  TCP, serial and replay sources, recorder, line splitter, watchdog
src/cloud/                the publisher
src/sim/scenario.ts       simulated hub recordings for tests and rehearsal
src/mock/                 the mock source, its script and its room
scripts/                  fake hub, simulated recording writer
config.json               the one config file
test/                     alert rules, bridge, serve end to end, hub, publisher, mock
```
