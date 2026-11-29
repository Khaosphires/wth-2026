# @wth/tracker: person tracker, path predictor, habit model

Turns LiDAR `scan` lines (docs/contract.md section A) into the `room`, `person` and `habits` fields of section B.
Pure TypeScript. No hardware, network or timers: time comes from the hub's `ms`, so a replayed recording behaves exactly like live data.

## How it works, in plain words

1. **Learn the room.** For the first 10 s the room must be empty. For each of the 720 directions the tracker keeps the median distance it saw. That is the wall or furniture in that direction. `relearn()` starts this again.
2. **Find the person.** A return clearly nearer than the learned wall is "foreground". Neighbouring foreground returns form a blob. A blob counts as a person only if it is 0.1–0.8 m wide with at least 3 returns. That throws away single-return noise and big furniture changes.
3. **Follow one person.** A Kalman filter smooths the blob centre and estimates speed and direction. A new person must be seen 3 times before `present` turns true, and a known person is dropped only after 1.5 s with no sighting. One noisy scan cannot create a person and one missed scan cannot lose them.
4. **Predict the next 2 s.** Layer 1, always available: carry on at the same speed and direction. Layer 2, learned: a small neural network (20 inputs, 32 hidden units) corrects layer 1. It learned on simulated data that people slow down before they stop, curve when they turn, and stop before walls. It runs only when its inputs look like its training data. Otherwise layer 1 is used, and the tracker always says which layer produced the path.
5. **Learn habits (layer 3).** Every stop longer than 10 s becomes a visit to a place. A place is either a configured zone or a spot the model finds by itself (`place-1`, ...). For each place the model keeps how often the person stops there and how long they usually stay. It also counts which place they go to next.

## API

```ts
import { PersonTracker, HabitModel } from '@wth/tracker';
import { loadConfigFile, loadWeightsFile, loadHabitsFile, saveHabitsFile } from '@wth/tracker/node';

const config = loadConfigFile();                        // config.default.json (edit a copy for your room)
const { weights, error } = loadWeightsFile();           // weights/default.json; null => filter layer only
const { model: habits } = loadHabitsFile(config);       // config.habit_model_path; empty model if no file
const tracker = new PersonTracker({ config, weights, habits });

function onHubLine(line) {                              // a parsed contract-A line
  if (line.t !== 'scan') return;
  const u = tracker.onScan(line, Date.now());           // { room?, person?, habits? } without type/ts
  if (u.room) send({ type: 'room', ts: Date.now(), ...u.room });
  if (u.person) send({ type: 'person', ts: Date.now(), ...u.person });
  if (u.habits) send({ type: 'habits', ts: Date.now(), ...u.habits });   // at most every 5 s, on change
  log({ layer: tracker.predictionSource, model: tracker.weightsMeta?.data_source });
}
// relearn: tracker.relearn(Date.now()) -> { room: { status: 'learning', ... } }
// periodically: saveHabitsFile(habits, config.habit_model_path)
```

- `onScan(scan, nowMs)` / `relearn(nowMs)` match the seam in `apps/server/src/seams.ts`. `nowMs` is not used: the filter runs on hub time.
- While the room is learning, `onScan` returns no `person` at all. The tracker cannot tell yet, so it says nothing. That is different from `present: false`.
- `tracker.predictionSource` is `"filter"` or `"learned"`. `tracker.weightsMeta` is the weights metadata (data source, minutes, windows, date, seed, held-out error). `tracker.roomQuality` is `{coverage, disturbed_bins, scans}`. `tracker.frame` holds the internal state of the last scan, for logs.
- `habits.unusualStay(placeId, still_s)` returns `true`, `false` or `'not_enough_history'`. The server's alert engine uses it: a stay is a warning when it is unusually long for this person.
- `@wth/tracker/sim` exports the scan simulator, the room, walker and routine generators, and a seeded RNG, for the server's mock and for tests.

## Commands (run inside `packages/tracker/`)

| Command | What it does |
|---|---|
| `npm test` | Unit tests on synthetic data (Vitest) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run train` | Rebuilds `weights/default.json` from synthetic data, seed 42 (about 14 s on a laptop) |
| `npm run train -- rec1.jsonl rec2.jsonl [--seed N] [--out path]` | Trains on real hub recordings |
| `npm run evaluate [-- --weights path]` | Filter vs learned on the synthetic held-out split |
| `npm run evaluate -- --recordings a.jsonl` | The same on recordings, measured against the tracker's own later positions |
| `npm run habit-experiment` | Checks whether habit inputs help the path model (they do not, see below) |
| `npm run seed-habits -- --days 5 --out data/habits.synthetic.json` | Builds a habit model from simulated routine days. It is labelled `synthetic` |

## Recording real data and retraining

1. Start with the room **empty** for at least 10 s (`learn_seconds`). Then walk naturally: straight lines, turns, stops, sitting, standing up, leaving. Aim for 20+ minutes over several recordings, and more than one person if possible.
2. Save the hub's lines (contract A, one JSON object per line) to a `.jsonl` file with the server's `--record` option (`npm run serve -- --tcp presense-hub.local --record recordings/walk-01.jsonl`). The server can replay such a file (`npm run serve -- --replay file.jsonl`). Lines that are not `scan` lines are ignored by training.
3. `npm run train -- rec*.jsonl --out weights/bench.json`. Each file is split by time: 70 % train, 10 % validation (early stopping), 20 % held out. Recordings have no ground truth, so the held-out error is measured against the tracker's own later positions, and the metadata says so.
4. Compare: `npm run evaluate -- --weights weights/bench.json --recordings held-out.jsonl`, then the same with `weights/default.json`. Only swap the default if the bench model wins on held-out recordings.

## Evaluation (synthetic data only)

`npm run evaluate`, held-out split: 24 simulated rooms and walkers (seeds 9001–9024) never used in training or early stopping. There are 8,343 windows. A window is one scan where the person is moving and stays tracked for the next 2 s. Errors are in mm against the simulator's ground truth. ADE is the mean over the 0.5/1/1.5/2 s points; FDE is the error at 2 s.

| Segment | Windows | Filter ADE | Learned ADE | Filter FDE (2 s) | Learned FDE (2 s) |
|---|---:|---:|---:|---:|---:|
| all | 8343 | 422 | **262** | 745 | **423** |
| straight walking | 2634 | **282** | 302 | **446** | 518 |
| turning (> 30° within 2 s) | 538 | 599 | **517** | 1054 | **896** |
| stopping (stops within 2 s) | 5171 | 474 | **214** | 864 | **326** |

- The learned layer is **worse on straight walking** (FDE 518 vs 446 mm). It has learned to expect a stop, because the simulated people stop often. On turns and stops it is better.
- Most windows are "stopping" (62 %) because the simulated walkers stop at every waypoint in small rooms. The "all" row is weighted by that mix. Real behaviour will have a different mix.
- Against the tracker's own later positions (the only reference real recordings will have), the numbers are within about 15 mm of these.
- The range check let the learned layer run on 100 % of these windows. That is expected, because the test data comes from the same simulator. On real data the fallback rate is something to watch.
- These numbers are on synthetic data. Re-measure on real recordings: the stop/turn/straight mix, how people really slow down, and how the torso blob looks to the X3.

**Habit inputs for the path model** (`npm run habit-experiment`): the same routine data (chair → table → door, 8 training days, 4 held-out days, same simulated room) was used with and without the direction, distance and probability of the likely next place. Held-out ADE was 155 mm without them and 156 mm with them. FDE was 236 and 232 mm. Straight walking got worse (FDE 256 → 268) and stopping got better (182 → 166). That is no clear gain, so **the default model does not use habit inputs**. The code path exists (`--habit-features`). Both models were trained and tested in the same room, so these numbers are optimistic.

## Habits (layer 3)

- **Data it has:** only what this tracker outputs, plus the `source` label you set: `live` by default, `recorded` for recordings, `synthetic` for simulated days. If any synthetic minutes are in the model, `learned_from.source` stays `"synthetic"` forever. Simulated habits are never relabelled.
- **Places:** a stop is still_s ≥ `habit_stop_min_s` (10 s). When it ends it becomes a visit at its mean position, with length = the last still_s. If the stop is inside a configured zone, the visit goes to that zone (id and name from the config). Otherwise it joins the nearest discovered place within `habit_place_radius_mm` (600 mm), or starts `place-N` with `name: null`. Places that drift within the radius of each other are merged, so one spot never appears twice. `usual_stay_s` is the median stay. "Unusually long" means above the person's own 90th percentile for that place, and is only judged with ≥ 5 past visits.
- **Transitions:** counts of the next *different* place. Probabilities use add-one smoothing over the other known places. `likely_next` is shown only with ≥ 3 observed departures from the current place (the place they are stopped at, else the last one they left).
- **Ready:** ≥ 10 visits in total and ≥ 2 places visited at least twice. One stop is an event, not a habit, and a transition needs at least two places that recur. With the defaults that is roughly 3–4 loops of a 3-place routine.
- **Tested** on a simulated routine run through the scan simulator and the tracker, 3 days × 5 loops. It finds the chair, table and door within 300 mm and no other places. Usual stays fall inside the generated ranges (chair 60–180 s, table 20–60 s, door 12–30 s). It predicts chair → table → door → chair.
- **Persistence:** `HabitModel.toJSON()` / `fromJSON()`, and `saveHabitsFile` / `loadHabitsFile` (atomic write). The model updates online as the tracker runs, and the caller decides when to save.

## Config (`config.default.json`; every key, defaults in brackets)

| Key | Meaning |
|---|---|
| `lidar_zero_offset_deg` [0] | Contract bearing of LiDAR angle 0. **Set for the room.** |
| `lidar_clockwise` [true] | LiDAR angles grow clockwise seen from above (X3 datasheet, per the contract) |
| `lidar_min_range_mm` / `lidar_max_range_mm` [120 / 8000] | Returns outside are ignored |
| `range_sigma_near_mm` / `range_sigma_near_limit_mm` / `range_sigma_far_frac` [20 / 1000 / 0.01] | Range noise model: 20 mm under 1 m, 1 % beyond |
| `scan_time_lag_ms` [83] | The hub stamps the end of a revolution (`firmware/hub-s3/src/core/scan_assembler.h`), so the scan's mid-time is earlier by about half a revolution |
| `learn_seconds` / `learn_min_scans` [10 / 30] | Learning window |
| `learn_min_returns_per_bin` [3] | Fewer returns while learning makes the direction "open" (any later return there is foreground) |
| `background_neighbour_bins` [1] | Background = nearest of ±1 bins, against edge flicker at 0.6–1° resolution |
| `fg_margin_floor_mm` / `fg_margin_sigma_k` [100 / 4] | Foreground if nearer than background − (100 + 4σ(r)): 180 mm at 2 m, 260 mm at 4 m |
| `cluster_max_bin_gap` / `cluster_join_mm` [4 / 200] | Blob may skip 4 empty bins; neighbours within 200 mm |
| `cluster_min_points` / `cluster_min_width_mm` / `cluster_max_width_mm` [3 / 100 / 800] | Person-sized gate |
| `surface_to_centre_mm` [120] | The LiDAR sees the front of the torso; the centre is this far behind it |
| `gate_mm` [800] | Association gate (+2σ of the prediction) |
| `confirm_hits` / `tentative_max_misses` / `absent_after_ms` [3 / 1 / 1500] | Presence hysteresis |
| `max_dt_ms` [2000] | Longer gap, or hub clock going backwards: the track restarts |
| `kf_accel_sigma_mms2` [1500] | Process noise: q = σ² × 1 s (white-noise acceleration) |
| `kf_meas_sigma_mm` / `kf_meas_sigma_range_frac` [60 / 0.01] | Centre measurement noise: hypot(60 mm, 1 % of range) |
| `kf_init_speed_sigma_mms` [1000] | Speed uncertainty of a new track |
| `heading_min_speed_mms` [150] | Below this: `heading_deg` null, predicted points = current position |
| `still_radius_mm` [250] | still_s = time since the filtered position last left a 250 mm circle |
| `learned_enabled` / `learned_history_s` / `learned_range_slack` [true / 2 / 0.05] | Learned layer on/off, history it needs, range-check slack |
| `habit_stop_min_s` / `habit_place_radius_mm` [10 / 600] | What counts as a visit, merge radius |
| `habit_ready_min_visits` / `habit_ready_min_places` [10 / 2] | When habits become "ready" |
| `habit_next_min_count` / `habit_next_smoothing` [3 / 1] | Evidence for `likely_next`, additive smoothing |
| `habit_unusual_min_visits` / `habit_unusual_percentile` [5 / 90] | `unusualStay` rule |
| `habit_model_path` ["data/habits.json"] | Relative to the server's working directory |
| `zones` [[]] | `{id, name, kind, polygon}`; zone lookup is point-in-polygon, first match wins |

## Precise definitions

- **still_s:** an anchor is set at the filtered position when the track starts. On every scan where the person is seen, if the filtered position is more than `still_radius_mm` from the anchor, the anchor moves there and its clock resets. still_s = seconds since that reset. While walking it stays under radius/speed (0.25 s at 1 m/s). Tested: within 1 s of the truth through a 30 s stand, and back near 0 within 2 s of walking off. If the person was already still when tracking began, it counts from the start of the track, so it is a lower bound.
- **predicted_path:** 4 points at +0.5/1/1.5/2 s from the scan's mid-revolution time. `null` exactly when `present` is false. Four copies of the current position when speed < 150 mm/s.

## Assumptions about the sensor and room

- X3 figures: range 0.12–8 m, about 2 cm accuracy under 1 m and about 1 % beyond (treated as 1σ Gaussian), angular resolution about 0.6–1°. The simulator uses 0.72° and 3 % random dropouts.
- The device stands on a table, so the scan plane is at table height. A standing or seated person shows as one torso blob 0.2–0.6 m wide, not two legs. A person lying on the floor is below the plane and is **not seen**. Glass, mirrors and black surfaces are not modelled.
- A torso is modelled as a disc of 140–200 mm radius. `surface_to_centre_mm` = 120 assumes the centre is about π·r/4 behind the visible surface.
- The hub keeps the nearest sample per bin and stamps `ms` at the end of a revolution.
- Walking speeds of 0.5–1.3 m/s, accelerations of 0.6–1.4 m/s², turn rates of 90–220°/s, and the stop-length mix all come from the synthetic walker.
- Single person. A second person is ignored while the first is tracked, and two people side by side (merged blob wider than 0.8 m) are missed for that scan.
- A moved chair or bag of person size looks like a still person until `relearn()`. LiDAR shape alone cannot tell them apart. Someone who keeps still through the whole learning window becomes background.

## Tuning, in order

1. `lidar_zero_offset_deg` (and `lidar_clockwise` if left and right come out swapped). Stand straight in front of the device at 2 m: expect x ≈ 0, y ≈ 2000 and bearing ≈ 0. Step to its right: x and bearing go positive.
2. Relearn with the room empty, then check `roomQuality`: coverage near 1 and few `disturbed_bins`.
3. Ghosts in the empty room: raise `fg_margin_floor_mm` or `cluster_min_points`. Missed person: lower them, or check `cluster_min_width_mm` against what a real torso gives.
4. `surface_to_centre_mm`: compare the reported distance with a tape measure to the person's centre.
5. `kf_meas_sigma_mm` / `kf_accel_sigma_mms2`: a jittery dot means more measurement sigma; lag in turns means more acceleration sigma.
6. `still_radius_mm`: a seated person fidgeting must stay inside it. Check still_s keeps counting while they sit.
7. Record 20+ minutes and retrain (above). Keep the default weights unless the new model wins on held-out recordings.
