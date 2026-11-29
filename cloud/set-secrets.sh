#!/usr/bin/env bash
# Presense: put the Supabase secrets where they belong, typed by you, seen by nobody else.
#
# Run it yourself in a terminal:   ./cloud/set-secrets.sh
#
# What it does:
#   1. Asks for the Supabase project URL and its service key (the key is hidden as you type).
#   2. Stores both in the Vercel project "presense" (Production), replacing any old value.
#   3. Optional: asks for the database connection string and runs the two SQL files for you,
#      so you do not need the SQL editor. Press Enter to skip that part.
#
# It never prints a secret, writes none to disk, and does not deploy.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SITE="$HERE/site"
SCHEMA_SQL="$HERE/supabase/001_presense.sql"
TOKENS_SQL="$HERE/.local/register_tokens.sql"

die() { printf '\nStopped: %s\n' "$1" >&2; exit 1; }

command -v vercel >/dev/null 2>&1 || die "the vercel command is not installed."
[ -d "$SITE/.vercel" ] || die "cloud/site is not linked to a Vercel project yet."
[ -t 0 ] || die "run this in a terminal, so it can ask you questions."

cd "$SITE"

# Store one value in Vercel (Production). The value arrives on stdin and is never printed.
set_vercel_env() {
  local name="$1" value="$2"
  vercel env rm "$name" production --yes >/dev/null 2>&1 || true
  if printf '%s' "$value" | vercel env add "$name" production >/dev/null 2>&1; then
    printf '  %s: stored in Vercel (Production)\n' "$name"
  else
    die "Vercel refused $name. Run 'vercel whoami' and try again."
  fi
}

printf 'Presense: Supabase secrets\n\n'

# --- 1. project URL -------------------------------------------------------------------------
printf 'Supabase project URL (looks like https://abcdefgh.supabase.co)\n'
read -r -p '> ' SB_URL
SB_URL="${SB_URL%/}"
[[ "$SB_URL" =~ ^https://[a-z0-9-]+\.supabase\.co$ ]] || die "that does not look like a Supabase project URL."

# --- 2. service key (hidden) ----------------------------------------------------------------
printf '\nSupabase service key: the "service_role" key, or the "secret" key (sb_secret_...).\n'
printf 'NOT the anon or publishable key. Typing is hidden.\n'
read -r -s -p '> ' SB_KEY
printf '\n'
[ "${#SB_KEY}" -ge 30 ] || die "that key is too short to be a service key."
case "$SB_KEY" in
  sb_publishable_*) die "that is the publishable key. The service or secret key is needed." ;;
esac
if [[ "$SB_KEY" == eyJ* ]]; then
  KEY_KIND="service_role (JWT)"
elif [[ "$SB_KEY" == sb_secret_* ]]; then
  KEY_KIND="secret key (sb_secret_)"
else
  KEY_KIND="unrecognised shape"
fi

printf '\nStoring in Vercel...\n'
set_vercel_env SUPABASE_URL "$SB_URL"
set_vercel_env SUPABASE_SERVICE_ROLE_KEY "$SB_KEY"
unset SB_KEY

# --- 3. optional: run the SQL ----------------------------------------------------------------
SQL_STATE="skipped (run the two files in the SQL editor instead)"
if command -v psql >/dev/null 2>&1; then
  printf '\nOptional: run the two SQL files now.\n'
  printf 'Paste the database connection string (Supabase: Connect > Connection string > URI,\n'
  printf 'with your database password in it). Typing is hidden. Press Enter to skip.\n'
  read -r -s -p '> ' DB_URL
  printf '\n'
  if [ -n "$DB_URL" ]; then
    [[ "$DB_URL" =~ ^postgres(ql)?:// ]] || die "that is not a postgres:// connection string."
    [ -f "$SCHEMA_SQL" ] || die "missing $SCHEMA_SQL"
    [ -f "$TOKENS_SQL" ] || die "missing $TOKENS_SQL (generate it first)."
    printf 'Running 001_presense.sql...\n'
    psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$SCHEMA_SQL" >/dev/null 2>"$HERE/.local/sql-errors.txt" \
      || die "the schema failed. Details (no secrets) are in cloud/.local/sql-errors.txt"
    printf 'Running register_tokens.sql...\n'
    psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$TOKENS_SQL" >/dev/null 2>>"$HERE/.local/sql-errors.txt" \
      || die "registering the tokens failed. Details are in cloud/.local/sql-errors.txt"
    DEVICES="$(psql "$DB_URL" -At -c 'select count(*) from public.devices where enabled' 2>/dev/null || echo '?')"
    SQL_STATE="done; enabled devices in the database: $DEVICES (2 expected)"
    unset DB_URL
  fi
else
  SQL_STATE="skipped (psql is not installed)"
fi

# --- summary: names only ---------------------------------------------------------------------
printf '\nDone.\n'
printf '  Project URL:  %s\n' "$SB_URL"
printf '  Service key:  stored, kind: %s\n' "$KEY_KIND"
printf '  SQL:          %s\n' "$SQL_STATE"
printf '\nVercel (Production) now has:\n'
vercel env ls production 2>/dev/null | awk '/SUPABASE_|PRESENSE_/ {print "  " $1}'
printf '\nNothing is live until the site is redeployed. Then redeploy the site.\n'
