-- Presense cloud schema. Idempotent: safe to run twice.
-- Run in the Supabase SQL editor (or psql) as the project owner.
--
-- Access model: every table has row-level security ON and NO policies, and
-- anon/authenticated have no privileges. The only way in is the three
-- functions below, executable by service_role only (used by the Vercel
-- functions with the service-role key).

-- Plain Postgres (local tests) has no Supabase roles: create them if missing.
-- On Supabase they already exist and this does nothing.
do $$
begin
  if not exists (select from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end
$$;

-- Registered devices: one hub (writes sensor batches) and one publisher (the
-- laptop server, writes the live state). Only the sha256 of a token is stored.
create table if not exists public.devices (
  id           text primary key,
  kind         text not null check (kind in ('hub', 'publisher')),
  name         text,
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  enabled      boolean not null default true,
  last_seen_at timestamptz,
  created_at   timestamptz not null default now()
);

-- Idempotency record: one row per (device, boot, seq) batch ever accepted.
create table if not exists public.batches (
  device_id   text   not null references public.devices (id),
  boot        text   not null,
  seq         bigint not null,
  received_at timestamptz not null default now(),
  lines       int    not null,
  primary key (device_id, boot, seq)
);

-- Every non-scan line of every accepted batch. idx is the 0-based position of
-- the line in its batch.
create table if not exists public.readings (
  id          bigserial primary key,
  device_id   text   not null,
  boot        text   not null,
  seq         bigint not null,
  idx         int    not null,
  t           text   not null,
  hub_ms      bigint,
  received_at timestamptz not null default now(),
  body        jsonb  not null
);
create index if not exists readings_received_at_idx on public.readings (received_at);
create index if not exists readings_device_t_received_idx on public.readings (device_id, t, received_at);

-- LiDAR scans: 720 millimetre values per row (0 = no return).
create table if not exists public.scans (
  id          bigserial primary key,
  device_id   text   not null,
  boot        text   not null,
  seq         bigint not null,
  hub_ms      bigint,
  received_at timestamptz not null default now(),
  mm          smallint[] not null check (array_length(mm, 1) = 720)
);
create index if not exists scans_received_at_idx on public.scans (received_at);

-- The latest message of each type published by the laptop server.
create table if not exists public.live_state (
  type       text primary key check (type in ('room', 'person', 'vitals', 'alert', 'habits', 'doors', 'health')),
  body       jsonb  not null,
  ts         bigint,
  updated_at timestamptz not null default now()
);

-- Lock the tables: RLS on, no policies, no grants for the API roles.
alter table public.devices    enable row level security;
alter table public.batches    enable row level security;
alter table public.readings   enable row level security;
alter table public.scans      enable row level security;
alter table public.live_state enable row level security;

revoke all on table public.devices, public.batches, public.readings, public.scans, public.live_state
  from anon, authenticated;
revoke all on sequence public.readings_id_seq, public.scans_id_seq from anon, authenticated;

-- ---------------------------------------------------------------------------
-- presense_ingest_batch: one hub batch, all in one transaction.
-- Errors: 28000 bad/unknown/disabled/wrong-kind credential; 22023 bad batch.
-- ---------------------------------------------------------------------------
create or replace function public.presense_ingest_batch(p_token_hash text, p_batch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  dev      public.devices%rowtype;
  v_boot   text;
  v_seq    bigint;
  v_n      int;
  v_rows   int;
  v_elem   jsonb;
  v_t      text;
  v_ms     bigint;
  v_mm     smallint[];
  i        int;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid device credential' using errcode = '28000';
  end if;

  -- NO KEY UPDATE serialises uploads of the same device without blocking the
  -- foreign-key check of the batches insert.
  select * into dev from public.devices
    where token_hash = p_token_hash and enabled and kind = 'hub'
    for no key update;
  if not found then
    raise exception 'Invalid device credential' using errcode = '28000';
  end if;

  -- Validate the whole batch before writing anything.
  if p_batch is null or jsonb_typeof(p_batch) <> 'object'
     or p_batch -> 'v' is distinct from '1'::jsonb
     or jsonb_typeof(p_batch -> 'device') is distinct from 'string'
     or p_batch ->> 'device' <> dev.id
     or jsonb_typeof(p_batch -> 'boot') is distinct from 'string'
     or p_batch ->> 'boot' !~ '^[A-Za-z0-9]{4,32}$'
     or jsonb_typeof(p_batch -> 'seq') is distinct from 'number'
     or p_batch ->> 'seq' !~ '^[0-9]{1,18}$'
     or jsonb_typeof(p_batch -> 'lines') is distinct from 'array' then
    raise exception 'Invalid batch' using errcode = '22023';
  end if;
  v_boot := p_batch ->> 'boot';
  v_seq  := (p_batch ->> 'seq')::bigint;
  v_n    := jsonb_array_length(p_batch -> 'lines');
  if v_n not between 1 and 40 then
    raise exception 'Invalid batch size' using errcode = '22023';
  end if;

  for i in 0 .. v_n - 1 loop
    v_elem := p_batch -> 'lines' -> i;
    if jsonb_typeof(v_elem) is distinct from 'object'
       or jsonb_typeof(v_elem -> 't') is distinct from 'string'
       or v_elem ->> 't' not in ('status', 'radar', 'door', 'scan')
       or jsonb_typeof(v_elem -> 'ms') is distinct from 'number'
       or v_elem ->> 'ms' !~ '^[0-9]{1,15}$' then
      raise exception 'Invalid line %', i using errcode = '22023';
    end if;
    if v_elem ->> 't' = 'scan' then
      if jsonb_typeof(v_elem -> 'mm') is distinct from 'array'
         or jsonb_array_length(v_elem -> 'mm') <> 720
         or jsonb_path_exists(v_elem -> 'mm',
              '$[*] ? (!(@.type() == "number") || @ < 0 || @ > 32767 || @ != @.floor())') then
        raise exception 'Invalid scan line %', i using errcode = '22023';
      end if;
    end if;
  end loop;

  -- A batch already stored (same device, boot and seq) is a repeat.
  insert into public.batches (device_id, boot, seq, lines)
    values (dev.id, v_boot, v_seq, v_n)
    on conflict do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    update public.devices set last_seen_at = now() where id = dev.id;
    return jsonb_build_object('ok', true, 'seq', v_seq, 'stored', 0, 'duplicate', true);
  end if;

  for i in 0 .. v_n - 1 loop
    v_elem := p_batch -> 'lines' -> i;
    v_t    := v_elem ->> 't';
    v_ms   := (v_elem ->> 'ms')::bigint;
    if v_t = 'scan' then
      select array_agg((e.x)::numeric::smallint order by e.ord) into v_mm
        from jsonb_array_elements_text(v_elem -> 'mm') with ordinality as e(x, ord);
      insert into public.scans (device_id, boot, seq, hub_ms, mm)
        values (dev.id, v_boot, v_seq, v_ms, v_mm);
    else
      insert into public.readings (device_id, boot, seq, idx, t, hub_ms, body)
        values (dev.id, v_boot, v_seq, i, v_t, v_ms, v_elem);
    end if;
  end loop;

  update public.devices set last_seen_at = now() where id = dev.id;
  return jsonb_build_object('ok', true, 'seq', v_seq, 'stored', v_n, 'duplicate', false);
end;
$$;

-- ---------------------------------------------------------------------------
-- presense_publish_state: the laptop server publishes the latest messages.
-- Errors: 28000 bad credential (kind must be 'publisher'); 22023 bad messages.
-- ---------------------------------------------------------------------------
create or replace function public.presense_publish_state(p_token_hash text, p_messages jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  dev     public.devices%rowtype;
  v_n     int;
  v_elem  jsonb;
  i       int;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid device credential' using errcode = '28000';
  end if;
  select * into dev from public.devices
    where token_hash = p_token_hash and enabled and kind = 'publisher'
    for no key update;
  if not found then
    raise exception 'Invalid device credential' using errcode = '28000';
  end if;

  if p_messages is null or jsonb_typeof(p_messages) <> 'array' then
    raise exception 'Invalid messages' using errcode = '22023';
  end if;
  v_n := jsonb_array_length(p_messages);
  if v_n not between 1 and 7 then
    raise exception 'Invalid message count' using errcode = '22023';
  end if;
  for i in 0 .. v_n - 1 loop
    v_elem := p_messages -> i;
    if jsonb_typeof(v_elem) is distinct from 'object'
       or jsonb_typeof(v_elem -> 'type') is distinct from 'string'
       or v_elem ->> 'type' not in ('room', 'person', 'vitals', 'alert', 'habits', 'doors', 'health')
       or jsonb_typeof(v_elem -> 'ts') is distinct from 'number'
       or v_elem ->> 'ts' !~ '^[0-9]{1,18}$' then
      raise exception 'Invalid message %', i using errcode = '22023';
    end if;
  end loop;

  -- One statement per message: if a type repeats, the later one wins.
  for i in 0 .. v_n - 1 loop
    v_elem := p_messages -> i;
    insert into public.live_state (type, body, ts, updated_at)
      values (v_elem ->> 'type', v_elem, (v_elem ->> 'ts')::bigint, now())
      on conflict (type) do update
        set body = excluded.body, ts = excluded.ts, updated_at = excluded.updated_at;
  end loop;

  update public.devices set last_seen_at = now() where id = dev.id;
  return jsonb_build_object('ok', true, 'stored', v_n);
end;
$$;

-- ---------------------------------------------------------------------------
-- presense_read_state: what the web app polls.
-- ---------------------------------------------------------------------------
create or replace function public.presense_read_state()
returns jsonb
language sql
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object(
    'messages', coalesce(
      (select jsonb_agg(body order by array_position(
          array['room', 'person', 'vitals', 'alert', 'habits', 'doors', 'health']::text[], type))
         from public.live_state), '[]'::jsonb),
    'updated', coalesce(
      (select jsonb_object_agg(type, floor(extract(epoch from updated_at) * 1000)::bigint)
         from public.live_state), '{}'::jsonb),
    'hub_last_seen_ms',
      (select floor(extract(epoch from max(last_seen_at)) * 1000)::bigint
         from public.devices where kind = 'hub' and enabled),
    'publisher_last_seen_ms',
      (select floor(extract(epoch from max(last_seen_at)) * 1000)::bigint
         from public.devices where kind = 'publisher' and enabled),
    'server_time', floor(extract(epoch from clock_timestamp()) * 1000)::bigint
  );
$$;

-- Only the service role may call them.
revoke all on function public.presense_ingest_batch(text, jsonb) from public, anon, authenticated;
revoke all on function public.presense_publish_state(text, jsonb) from public, anon, authenticated;
revoke all on function public.presense_read_state() from public, anon, authenticated;
grant execute on function public.presense_ingest_batch(text, jsonb) to service_role;
grant execute on function public.presense_publish_state(text, jsonb) to service_role;
grant execute on function public.presense_read_state() to service_role;
