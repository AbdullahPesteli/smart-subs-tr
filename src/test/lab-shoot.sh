#!/bin/bash
# Headless render of the Subtitle Lab scenarios → PNGs for visual review / CI.
# Each shot uses an isolated Chrome profile + a hard timeout so a hung render
# can't block the batch. Usage: bash src/test/lab-shoot.sh [outdir]
# CHROME overridable for CI (Linux): pass CHROME=$(which chromium) etc.
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
# Resolve the lab path relative to this script + URL-encode spaces, so it works
# on macOS ("AI Coding Projects") and on CI runners alike.
LAB_FILE="$(cd "$(dirname "$0")/../.." && pwd)/public/subtitle-lab.html"
BASE="file://$(printf '%s' "$LAB_FILE" | sed 's/ /%20/g')"
OUT="${1:-/tmp/lab}"; mkdir -p "$OUT"

shoot(){ # $1=query  $2=name
  local UDD; UDD=$(mktemp -d "${TMPDIR:-/tmp}/sublab.XXXXXX")
  "$CHROME" --headless=new --disable-gpu --no-sandbox --no-first-run --no-default-browser-check \
    --hide-scrollbars --force-color-profile=srgb --user-data-dir="$UDD" \
    --window-size=1240,1040 --virtual-time-budget=2500 \
    --screenshot="$OUT/$2.png" "$BASE?$1" >/dev/null 2>&1 &
  local pid=$!
  ( sleep 25 && kill -9 "$pid" 2>/dev/null ) & local wpid=$!
  wait "$pid" 2>/dev/null; kill "$wpid" 2>/dev/null
  rm -rf "$UDD"
  echo "  $2: $([ -f "$OUT/$2.png" ] && echo "$(stat -f%z "$OUT/$2.png")B" || echo FAIL)"
}

echo "Rendering lab scenarios → $OUT"
shoot "sc=cat_ready&t=2"     cat_ready
shoot "sc=cat_tx&t=3"        cat_tx_ph
shoot "sc=em_ready&t=2"      em_ready
shoot "sc=em_tx&t=5"         em_tx_ph
shoot "sc=em_tx&t=2&ready=1" em_tx_inplace
shoot "sc=toobig&t=2"        toobig
shoot "sc=multi&t=2"         multi
echo "done → $OUT"
