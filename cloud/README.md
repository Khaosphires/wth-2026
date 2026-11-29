# cloud/: Presense cloud backend

A small backend so the web app can be viewed from anywhere: **Supabase Postgres**
(storage) plus **three Vercel functions** (the only way in), served from one
Vercel project together with the static web app (same origin, so no CORS).

```
hub (ESP32-S3) --POST /api/ingest-->  Vercel --RPC--> Supabase (readings, scans)
laptop server  --POST /api/publish--> Vercel --RPC--> Supabase (live_state)
web app        --GET  /api/state----> Vercel --RPC--> Supabase (reads live_state)
```

The tables have row-level security on and no policies; the browser never talks
to Supabase. Only the Vercel functions do, with the service-role key, through
three database functions that only `service_role` may execute.

## Layout

| Path | What |
|---|---|
| `supabase/001_presense.sql` | Schema and the three functions. Idempotent (safe to run twice). |
| `supabase/register_tokens.example.sql` | Template for registering the hub and the laptop server (hashes only). |
| `site/api/ingest.ts`, `publish.ts`, `state.ts` | The three endpoints. |
| `site/api/_lib/` | Shared code (http helpers, database client, token hashing, validation, handlers). |
| `site/public/` | The built web app (build output, git-ignored). Filled by `deploy.sh`. |
| `site/test/` | Vitest tests with a fake database (no network). |
| `deploy.sh` | Copies a built web app `dist` into `site/public`. Does not run vercel. |

## Endpoints

All responses are JSON with `Cache-Control: no-store, max-age=0`. Other methods
answer `405` with an `Allow` header. Errors look like `{"ok":false,"error":"..."}`.
Tokens and the view key are never echoed or logged.

### `POST /api/ingest` (hub)

Header `Authorization: Bearer <hub token>` (header at most 500 characters, token
at least 32). Body at most 65536 bytes (`413` above).

```json
{"v":1,"device":"hub-1","boot":"a1B2c3D4","seq":17,
 "lines":[{"t":"status","ms":1000,"rssi":-50},
          {"t":"radar","ms":1100,"hr":70},
          {"t":"scan","ms":1200,"d64":"<base64 of 1440 bytes>"}]}
```

- `v` is `1`; `device` must equal the registered id of the token's device; `boot`
  is 4 to 32 letters or digits; `seq` a non-negative integer; `lines` 1 to 40
  objects, each with `t` of `status|radar|door|scan` and a non-negative integer
  `ms`.
- A scan line carries `d64`: base64 of exactly 1440 bytes, which is 720
  little-endian uint16 millimetre values (0 = no return; 1920 base64
  characters). The function decodes it and clamps each value to 0..32767. A scan
  line that already has `"mm":[720 integers]` is also accepted.
- A batch is identified by (`device`, `boot`, `seq`). Sending the same batch
  again is safe.

Success `202`:

```json
{"ok":true,"seq":17,"stored":3,"duplicate":false}
```

A repeat: `{"ok":true,"seq":17,"stored":0,"duplicate":true}` (also `202`).

Errors: `401` missing/short token, unknown or disabled token, or a token that is
not a hub token; `400` bad shape (including a wrong-length `d64`); `413` over
64 KB; `405`; `503` database not configured or not set up; `500` anything else.

### `POST /api/publish` (laptop server)

Header `Authorization: Bearer <publisher token>`. Body at most 262144 bytes.

```json
{"v":1,"messages":[{"type":"room","ts":1764400000000,"status":"ready"},
                   {"type":"person","ts":1764400000100}]}
```

1 to 7 messages; each has `type` of
`room|person|vitals|alert|habits|doors|health` and an integer `ts`. The whole
object is stored as the latest message of that type (a repeated type in one
request: the later wins). Success `202`: `{"ok":true,"stored":2}`. Errors as above
(a hub token here is `401`).

### `GET /api/state` (web app)

Header `x-presense-key: <view key>` only. The key is not accepted in the URL
(a query parameter would end up in the platform's request log).

```json
{"ok":true,
 "messages":[{"type":"room","ts":1,"...":"..."},{"type":"person","ts":2}],
 "updated":{"room":1764400000123,"person":1764400000456},
 "hub_last_seen_ms":1764400000789,
 "publisher_last_seen_ms":1764400000900,
 "server_time":1764400001000}
```

```
curl -s -H "x-presense-key: $PRESENSE_VIEW_KEY" https://<project>.vercel.app/api/state
```

`messages` are the stored bodies in the order room, person, vitals, alert,
habits, doors, health (only the types that exist). `updated` is when each type
was last written (epoch ms, server clock). `hub_last_seen_ms` and
`publisher_last_seen_ms` are epoch ms or `null` when never seen. Compare them
with `server_time` to tell the viewer the hub or the laptop is offline; do not
show old data as current. Errors: `401` wrong or missing key (including a key sent as `?k=`); `503` the key
is not configured on the server, is shorter than 32 characters, or the database
is not set up.

## Environment variables (Vercel project)

| Name | What |
|---|---|
| `SUPABASE_URL` | The Supabase project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | The service-role key. Secret: server-side only, never in the web app. |
| `PRESENSE_VIEW_KEY` | A random string of at least 32 characters (shorter counts as missing: 503) that the web app sends in the `x-presense-key` header. |

A missing variable gives a `503` JSON error naming it.

## Tests

```
cd cloud/site
npm install
npm test           # vitest with a fake database, no network
npm run typecheck
```

## Setup

1. **Supabase.** Create a project (a region near you). In the SQL editor run
   `cloud/supabase/001_presense.sql` (running it again is safe).
2. **Two tokens.** On your own machine, one for the hub and one for the laptop server:
   `TOKEN=$(openssl rand -hex 32); printf '%s' "$TOKEN" | shasum -a 256`.
   Keep the tokens somewhere private (for example `cloud/.local/`, which is
   git-ignored). Never commit them. A token is 64 characters.
3. **Register them.** Copy `cloud/supabase/register_tokens.example.sql`, paste the
   two hashes (not the tokens), and run it in the SQL editor. The device ids are
   `hub-1` and `server-1`; the hub sends `"device":"hub-1"`.
4. **View key.** Make another random string of at least 32 characters for
   `PRESENSE_VIEW_KEY`.
5. **Vercel project.** Create a project with root directory `cloud/site`
   (framework: Other; no build command; output directory `public`; the
   `vercel.json` already says so). Set the three environment variables for
   Production.
6. **Build and assemble the web app.** Build `apps/web`, then
   `cloud/deploy.sh apps/web/dist` (use the real path of the built folder; the
   script needs the build output with an `assets/` folder and deletes `*.map` files).
   Run `vercel --prod` from `cloud/site` (or deploy through the dashboard).
7. **Hand out the secrets.** The hub token goes in the hub firmware's
   `src/secrets.h` (`HUB_CLOUD_TOKEN`), the server token in `.env.local` at the
   repo root (`PRESENSE_PUBLISH_TOKEN`), and the view key in the family link. None of
   them is committed.
8. **Smoke test:**
   `curl -s -H "x-presense-key: $VIEW" https://<project>.vercel.app/api/state`.

## Optional: `supabase/002_hardening.sql`

Optional and independent of the site. Run it in the SQL editor on top of the
applied `001_presense.sql` (idempotent, one transaction). It adds one function
and changes nothing that exists:

`presense_prune(p_keep interval)` deletes rows of `readings`, `scans` and
`batches` whose `received_at` is older than `now() - p_keep` and returns
`{"readings":n,"scans":n,"batches":n}`. Service role only. Nothing schedules or
calls it; run it by hand, for example `select public.presense_prune('7 days');`.
Pruning old `batches` also forgets their repeat protection.

Read-only size checks:

```sql
select pg_size_pretty(pg_database_size(current_database()));
select count(*), min(received_at), max(received_at) from public.scans;
select count(*), min(received_at), max(received_at) from public.readings;
select count(*) from public.batches;
```
