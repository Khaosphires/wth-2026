-- Template: register the two devices. Do NOT paste real tokens here and do not
-- commit a filled-in copy. Run the filled-in version in the Supabase SQL editor
-- only (the editor does not keep your tokens, only their hashes).
--
-- Make a token and its hash on your own machine:
--   TOKEN=$(openssl rand -hex 32)          # 64 characters; this goes on the device
--   printf '%s' "$TOKEN" | shasum -a 256   # first column = the hash to paste below
-- The hash is taken over the token exactly as it is sent after "Bearer ".
-- Use a different token for each device.

insert into public.devices (id, kind, name, token_hash) values
  ('hub-1',    'hub',       'Presense hub (ESP32-S3)',  '<SHA256_HEX_OF_HUB_TOKEN>'),
  ('server-1', 'publisher', 'Presense laptop server',   '<SHA256_HEX_OF_SERVER_TOKEN>')
on conflict (id) do update
  set token_hash = excluded.token_hash,
      kind       = excluded.kind,
      name       = excluded.name,
      enabled    = true;

-- To switch a device off: update public.devices set enabled = false where id = 'hub-1';
