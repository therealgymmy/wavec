#!/bin/sh
# Package app/ into a signed .wgt with the Tizen CLI.
#
# Prerequisites (see ../README.md):
#   - Tizen Studio / Tizen CLI installed
#   - a certificate profile created in Tizen Studio's Certificate
#     Manager (your own author + distributor certificates; passwords
#     stay in Tizen Studio, never in this repo)
#   - app/config.js created from app/config.example.js
#
# Usage:
#   CERT_PROFILE=my-profile ./scripts/package.sh
#   TIZEN_BIN=/path/to/tizen CERT_PROFILE=my-profile ./scripts/package.sh
set -eu
cd "$(dirname "$0")/.."

TIZEN_BIN="${TIZEN_BIN:-tizen}"
: "${CERT_PROFILE:?set CERT_PROFILE to your Tizen certificate profile name}"

if [ ! -f app/config.js ]; then
  echo "app/config.js missing: cp app/config.example.js app/config.js and set serverUrl" >&2
  exit 1
fi
if grep -q 'YOUR_MEDIA_SERVER_HOST' app/config.js; then
  echo "app/config.js still has the placeholder serverUrl; edit it first" >&2
  exit 1
fi

mkdir -p dist
"$TIZEN_BIN" package -t wgt -s "$CERT_PROFILE" -o "$PWD/dist" -- "$PWD/app"
echo "packaged into dist/"
