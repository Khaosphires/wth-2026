#!/usr/bin/env bash
# Assemble the Presense site: copy a built web app into cloud/site/public.
# Does NOT run vercel; it prints the next manual step.
set -euo pipefail

if [ "$#" -ne 1 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
  cat <<USAGE
Usage: cloud/deploy.sh <path-to-built-web-app-dist>

Copies the built web app (the folder that holds index.html, for example
apps/web/dist) into cloud/site/public, replacing what was there (rsync
--delete, keeping .gitkeep), then deletes any *.map file from public.
The folder must have index.html and an assets/ folder, and must not contain
package.json or node_modules (that would be the source, not a build).
Nothing is uploaded and vercel is not run.
USAGE
  [ "$#" -eq 1 ] && exit 0
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SITE="$HERE/site"
DEST="$SITE/public"

if [ ! -d "$1" ]; then
  echo "error: '$1' is not a directory" >&2
  exit 1
fi
SRC="$(cd "$1" && pwd)"

if [ ! -f "$SRC/index.html" ]; then
  echo "error: '$SRC' has no index.html; build the web app first" >&2
  exit 1
fi
if [ ! -d "$SRC/assets" ]; then
  echo "error: '$SRC' has no assets/ folder; this does not look like a built web app" >&2
  exit 1
fi
if [ -e "$SRC/package.json" ] || [ -e "$SRC/node_modules" ]; then
  echo "error: '$SRC' contains package.json or node_modules; that is a source folder, pass the built dist" >&2
  exit 1
fi
case "$SRC/" in
  "$DEST"/*) echo "error: the source is inside cloud/site/public" >&2; exit 1 ;;
esac
case "$DEST/" in
  "$SRC"/*) echo "error: cloud/site/public is inside the source folder" >&2; exit 1 ;;
esac

mkdir -p "$DEST"
rsync -a --delete --exclude '.gitkeep' "$SRC"/ "$DEST"/
touch "$DEST/.gitkeep"
# Source maps must not be published.
find "$DEST" -type f -name '*.map' -delete

COUNT="$(find "$DEST" -type f ! -name .gitkeep | wc -l | tr -d ' ')"
echo "Copied $COUNT files from $SRC to $DEST"
echo
echo "Next (manual, not run by this script):"
echo "  cd \"$SITE\" && vercel --prod"
echo "  (first time only: link or create the Vercel project and set the three"
echo "   environment variables; see cloud/README.md)"
