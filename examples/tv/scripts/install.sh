#!/bin/sh
# Install a packaged .wgt on a Samsung TV in Developer Mode via sdb.
#
# Prerequisites (see ../README.md):
#   - TV Developer Mode enabled, with this computer's IP allowed
#   - sdb from Tizen Studio (on PATH or via SDB_BIN)
#
# Usage:
#   TV_HOST=<tv-lan-ip> ./scripts/install.sh dist/WaveC.wgt
set -eu

SDB_BIN="${SDB_BIN:-sdb}"
APP_ID="${APP_ID:-WaveCExamp.WaveC}"
: "${TV_HOST:?set TV_HOST to the TV's LAN IP}"
WGT="${1:?usage: TV_HOST=<tv-lan-ip> ./scripts/install.sh <file.wgt>}"

"$SDB_BIN" connect "$TV_HOST:26101"
"$SDB_BIN" -s "$TV_HOST:26101" install "$WGT"
"$SDB_BIN" -s "$TV_HOST:26101" shell 0 vd_applaunch "$APP_ID" || true
echo "installed $WGT on $TV_HOST (launch attempted for $APP_ID)"
