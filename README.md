# Presense

A camera-free room monitor for an older person living alone. The family sees what matters, and nobody has to press anything.

Built at What The Hack 2026 (SUTD), Human Intelligence track.

## How it works

A small device stands on a table in the room.

- **LiDAR** (YDLidar X3) draws the shape of the room and finds where the person is.
- **Radar module** (60 GHz) reads breathing and heart rate without touching the person.
- **Door sensor** (an IR sensor on its own ESP32-S3) tells the hub each time someone crosses a doorway. It does not know which way they went. The hub handles up to eight door sensors.
- **Hub** (ESP32-S3) reads the LiDAR over USB, receives the radar and door sensor by ESP-NOW (a direct radio link), and sends everything on over Wi-Fi.
- **Laptop server** finds the person, follows them, learns their habits, runs the fall check and decides the alerts.
- **Cloud** (Supabase and Vercel) holds the latest state so the family can look from anywhere.
- **Web app** shows a 2D floor plan with the person on it, the vital signs, and a warning and emergency panel.

```
radar module ──ESP-NOW──────┐
door sensor ──ESP-NOW───────┤
                            ▼
YDLidar X3 ──USB──▶ ESP32-S3 hub ──Wi-Fi, TCP 8788──▶ laptop server ──▶ web app (local)
                            │                              │
                            │ HTTPS, 1 batch a second      │ HTTPS
                            ▼                              ▼
                      cloud database ◀──────────────  cloud live state ──▶ family link
```

- The LiDAR turns about 12 times a second. The radar reports 4 times a second.
- The hub joins a phone hotspot. The laptop joins the same hotspot.
- The server and the web app talk over a WebSocket. Every message is written down in [`docs/contract.md`](docs/contract.md).
- The family link is a private web link with a view key.

## The AI

- **Tracking filter.** A learned background, blob detection and a Kalman filter follow one person through the LiDAR scans.
- **Learned model.** A small neural network predicts the next 2 seconds of movement.
- **Habits.** The model learns the person's usual places, how long they stay and where they go next.
- **Warnings follow what is unusual for this person.** Where a place has enough history, a stay is a warning when it is unusually long for that person. Elsewhere a fixed limit applies.

Details: [`packages/tracker/README.md`](packages/tracker/README.md).

## Alerts

Alerts are automatic. They rise and clear by themselves. There is no button to press.

| Level | When |
|---|---|
| Warning | Still for 20 s (demo value), or a possible fall, or a sensor offline |
| Emergency | A warning that is still there 15 s later (demo value), or a fall |

- When several causes hold, the order is: fall, possible fall, still too long, sensor offline.
- Inside a rest zone (a bed or a low chair) the fixed limit never applies. Only a stay that is unusually long for that person does.
- Every change is kept in a history.
- A switch on the laptop page can pause the still-too-long alert for the demo.
- A sensor that goes quiet shows as offline. It is never shown as "all fine".

## Privacy

- No camera and no audio.
- The readings go only to the family's private link.

## Repository layout

| Folder | What |
|---|---|
| `apps/server/` | Laptop server: tracking, habits, alerts, WebSocket, cloud publishing |
| `apps/web/` | The web app |
| `packages/contract/` | Message types and checks shared by the server and the web app |
| `packages/tracker/` | Person tracker, path predictor, habit model |
| `packages/fall/` | The fall check |
| `firmware/hub-s3/` | Hub firmware |
| `firmware/door-node/` | Door sensor firmware |
| `firmware/shared/` | Radio message formats shared by the firmware |
| `cloud/` | Supabase schema and the Vercel functions |
| `hardware/` | Parts, wiring and the printed housing |
| `docs/contract.md` | Every message between hub, server and web app |

## Running it

Needs Node 22 or newer.

**With fake data (no hardware):**

```bash
npm install
npm run mock                  # terminal 1: a scripted fake of the whole system
npm run dev -w apps/web       # terminal 2: the web app
```

Mock options: `--speed 5`, `--scenario idle`, `--scenario offline`, `--scenario fall`. See [`apps/server/README.md`](apps/server/README.md).

**With the live hub:**

```bash
npm run serve -- --tcp presense-hub.local
```

The laptop and the hub must be on the same hotspot. To use a USB cable instead: `npm run serve -- --port <serial port> --baud 460800`.

**Publishing to the cloud:**

```bash
npm run serve -- --tcp presense-hub.local --publish https://<site>
```

Put the token in `.env.local` at the repo root as `PRESENSE_PUBLISH_TOKEN` (at least 32 characters).

**Building the hub firmware:**

```bash
cd firmware/hub-s3
cp src/secrets.example.h src/secrets.h     # then fill in the hotspot and cloud values
pio run -e hub_s3_n16r8_cloud
```

See [`firmware/hub-s3/README.md`](firmware/hub-s3/README.md).

**The cloud backend:** see [`cloud/README.md`](cloud/README.md).

## Hardware

Parts, wiring and the printed housing: [`hardware/README.md`](hardware/README.md).

## Limitations

- This is not a medical device. Heart and breathing rates are readings, not a diagnosis.
- Vitals are read only within about 1.5 m of the radar.
- The fall check is experimental.
- One person is tracked at a time.
- The radar firmware is adapted from the team's earlier radar work and is not included in this repository.

## Team

| GitHub | Work |
|---|---|
| `Khaosphires` | Firmware, server, AI, printed housing |
| `aroranaman251006-hub` | Web app |
| `IsekaiMaouDiablo` | Hardware, fall check |
| `soultoufu` | Hardware, pitch |
