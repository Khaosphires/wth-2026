-- OPTIONAL hardening. Run on top of 001_presense.sql (which must already be
-- applied). Idempotent. Nothing in the site depends on this file; the site works
-- the same with or without it.
--
-- It adds one function: presense_prune(p_keep), which deletes old rows from
-- readings, scans and batches. Not scheduled; nothing calls it. Run it by hand
-- if the tables grow.
--
-- Deliberately NOT here: an ordering guard on presense_publish_state (ignore a
-- message whose ts is older than the stored one). ts has no upper bound tied to
-- the clock, so one far-future ts (a token holder, or a laptop clock that
-- stepped) would freeze that type for good, survive a token revoke, and keep a
-- stale alert showing while newer real ones are silently dropped. That is worse
-- than the small race it would close, so 001's last-write-wins stays in force.

begin;

-- Prune old rows. Example (by hand, as the project owner or service role):
--   select public.presense_prune('7 days');
-- Deleting old batches also forgets their idempotency records: a repeat of a
-- batch older than p_keep would be stored again (a hub only repeats recent ones).
create or replace function public.presense_prune(p_keep interval)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_cutoff   timestamptz;
  v_readings int;
  v_scans    int;
  v_batches  int;
begin
  if p_keep is null or p_keep < interval '0 seconds' then
    raise exception 'p_keep must be a non-negative interval' using errcode = '22023';
  end if;
  v_cutoff := now() - p_keep;

  delete from public.scans    where received_at < v_cutoff;
  get diagnostics v_scans = row_count;
  delete from public.readings where received_at < v_cutoff;
  get diagnostics v_readings = row_count;
  delete from public.batches  where received_at < v_cutoff;
  get diagnostics v_batches = row_count;

  return jsonb_build_object('readings', v_readings, 'scans', v_scans, 'batches', v_batches);
end;
$$;

revoke all on function public.presense_prune(interval) from public, anon, authenticated;
grant execute on function public.presense_prune(interval) to service_role;

commit;
