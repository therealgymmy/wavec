#!/usr/bin/env bash
# WaveC verify: read-only checks against a deployed backend URL.
# Health/claim state, bootstrap + media-signing configuration flags,
# /setup reachable, unauthenticated requests refused, pairing endpoint
# sane (malformed redeem -> 4xx, consumes nothing).
# Never redeems a real code, never sends credentials.
# Exit: 0 all checks pass, 1 a check failed, 2 usage, 3 unreachable.
set -u
JSON=0; URL="${WAVEC_BACKEND_URL:-}"; TIMEOUT=15; EXPECT_CLAIMED=""
usage() { cat <<'EOF'
Usage: scripts/verify.sh --url https://<your-backend> [--json]
                         [--expect-claimed | --expect-unclaimed]
                         [--timeout SEC] [--help]
   or: WAVEC_BACKEND_URL=https://<your-backend> scripts/verify.sh [--json]
Checks: GET /v2/health (version, claimed, bootstrapConfigured,
mediaSigningConfigured), GET /setup, unauthenticated GET /v2/library
refused (401), malformed POST /v2/pair/redeem -> 4xx.
  --expect-unclaimed  gate right after deploy + bootstrap-secret setup,
                      before the admin phone claims the backend
  --expect-claimed    gate after the admin phone has claimed it
mediaSigningConfigured=false always fails (media routes return
media-signing-not-configured). bootstrapConfigured=false fails while
unclaimed (the human has not set OWNER_BOOTSTRAP_SECRET yet).
Exit: 0 pass, 1 check failed, 2 usage, 3 unreachable.
EOF
}
while [ $# -gt 0 ]; do case "$1" in
  --url) [ $# -ge 2 ] || { echo "--url needs a value" >&2; exit 2; }; URL="$2"; shift 2;;
  --timeout) [ $# -ge 2 ] || { echo "--timeout needs a value" >&2; exit 2; }; TIMEOUT="$2"; shift 2;;
  --expect-claimed) EXPECT_CLAIMED=true; shift;;
  --expect-unclaimed) EXPECT_CLAIMED=false; shift;;
  --json) JSON=1; shift;;
  --help|-h) usage; exit 0;;
  *) echo "unknown arg: $1" >&2; usage >&2; exit 2;;
esac; done
[ -n "$URL" ] || { echo "missing --url (or WAVEC_BACKEND_URL)" >&2; usage >&2; exit 2; }
URL="${URL%/}"
case "$URL" in
  https://*example.com*|https://*example.org*|*placeholder*)
    echo "refusing placeholder/preset backend URL: $URL" >&2; exit 2;;
  https://*) ;;
  http://localhost*|http://127.0.0.1*) ;;
  *) echo "backend URL must be https (http only for localhost): $URL" >&2; exit 2;;
esac
command -v curl >/dev/null 2>&1 || { echo "curl not found" >&2; exit 1; }

NAMES=(); STATUSES=(); DETAILS=()
CLAIMED="unknown"; BOOTSTRAP="unknown"; MEDIA="unknown"; VERSION=""; INSTANCE=""
add() { NAMES+=("$1"); STATUSES+=("$2"); DETAILS+=("$3"); }
# req METHOD PATH [DATA] -> sets CODE, BODY; returns curl rc
req() {
  local tmp; tmp="$(mktemp)"
  if [ $# -ge 3 ]; then
    CODE="$(curl -sS -m "$TIMEOUT" -o "$tmp" -w '%{http_code}' -X "$1" \
      -H 'content-type: application/json' --data "$3" "$URL$2" 2>/dev/null)"
  else
    CODE="$(curl -sS -m "$TIMEOUT" -o "$tmp" -w '%{http_code}' -X "$1" "$URL$2" 2>/dev/null)"
  fi
  local rc=$?; BODY="$(cat "$tmp")"; rm -f "$tmp"; return $rc
}
# Parse the health JSON properly when python3 is available (version is a
# NUMBER, e.g. 2, not a string); fall back to tolerant sed/grep parsing.
parse_health() {
  if command -v python3 >/dev/null 2>&1; then
    parsed="$(printf '%s' "$BODY" | python3 -c '
import json, sys
try: h = json.load(sys.stdin)
except Exception: h = {}
def b(k):
    v = h.get(k)
    return "true" if v is True else "false" if v is False else "unknown"
print(b("claimed")); print(b("bootstrapConfigured")); print(b("mediaSigningConfigured"))
v = h.get("version")
print(v if isinstance(v, (int, float)) and not isinstance(v, bool) else (v or ""))
print(h.get("instanceName") or "")
' 2>/dev/null)"
    if [ -n "$parsed" ]; then
      CLAIMED="$(printf '%s\n' "$parsed" | sed -n 1p)"
      BOOTSTRAP="$(printf '%s\n' "$parsed" | sed -n 2p)"
      MEDIA="$(printf '%s\n' "$parsed" | sed -n 3p)"
      VERSION="$(printf '%s\n' "$parsed" | sed -n 4p)"
      INSTANCE="$(printf '%s\n' "$parsed" | sed -n 5p)"
      return
    fi
  fi
  case "$BODY" in *'"claimed":true'*|*'"claimed": true'*) CLAIMED=true;;
                  *'"claimed":false'*|*'"claimed": false'*) CLAIMED=false;; esac
  case "$BODY" in *'"bootstrapConfigured":true'*|*'"bootstrapConfigured": true'*) BOOTSTRAP=true;;
                  *'"bootstrapConfigured":false'*|*'"bootstrapConfigured": false'*) BOOTSTRAP=false;; esac
  case "$BODY" in *'"mediaSigningConfigured":true'*|*'"mediaSigningConfigured": true'*) MEDIA=true;;
                  *'"mediaSigningConfigured":false'*|*'"mediaSigningConfigured": false'*) MEDIA=false;; esac
  VERSION="$(printf '%s' "$BODY" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\?\([0-9][0-9.]*\)"\?.*/\1/p' | head -1)"
}

UNREACHABLE=0
if ! req GET /v2/health; then
  add backend-health fail "unreachable: $URL/v2/health"
  UNREACHABLE=1
else
  if [ "$CODE" = 200 ]; then add backend-health pass "GET /v2/health 200";
  else add backend-health fail "GET /v2/health -> $CODE"; fi
  parse_health

  if [ "$CLAIMED" = unknown ]; then
    add claim-state fail "health response has no claimed flag"
  elif [ -n "$EXPECT_CLAIMED" ] && [ "$CLAIMED" != "$EXPECT_CLAIMED" ]; then
    if [ "$EXPECT_CLAIMED" = false ]; then
      add claim-state fail "expected unclaimed (pre-claim gate) but claimed=true: this backend is already claimed; if that was not your admin phone, stop and investigate (AGENTS.md section 10)"
    else
      add claim-state fail "expected claimed (post-claim gate) but claimed=false: the admin phone has not claimed this backend yet (AGENTS.md claim step)"
    fi
  else
    add claim-state pass "claimed=$CLAIMED${EXPECT_CLAIMED:+ (expected $EXPECT_CLAIMED)}"
  fi

  if [ "$MEDIA" = true ]; then
    add media-signing-configured pass "mediaSigningConfigured=true"
  elif [ "$MEDIA" = false ]; then
    add media-signing-configured fail "mediaSigningConfigured=false: media/library routes will fail with media-signing-not-configured. Fix: re-run scripts/deploy-backend.sh --apply --i-own-this-backend (it sets MEDIA_SIGNING_SECRET by default after deploy), or set that secret in the Cloudflare dashboard."
  else
    add media-signing-configured fail "health response has no mediaSigningConfigured flag (old backend build? redeploy)"
  fi

  if [ "$BOOTSTRAP" = true ]; then
    add bootstrap-configured pass "bootstrapConfigured=true"
  elif [ "$BOOTSTRAP" = false ] && [ "$CLAIMED" = true ]; then
    add bootstrap-configured pass "bootstrapConfigured=false but backend is claimed (bootstrap is inert after claim; rotate it in the dashboard only for recovery, AGENTS.md section 10)"
  elif [ "$BOOTSTRAP" = false ]; then
    add bootstrap-configured fail "bootstrapConfigured=false and backend unclaimed: nobody can claim it yet. Human touchpoint: generate OWNER_BOOTSTRAP_SECRET (32+ characters; shorter is rejected as bootstrap-secret-too-weak) in the password manager and paste it into Cloudflare (Worker -> Settings -> Variables and Secrets), then re-verify."
  else
    add bootstrap-configured fail "health response has no bootstrapConfigured flag (old backend build? redeploy)"
  fi

  if req GET /setup && [ "$CODE" = 200 ]; then add setup-reachable pass "GET /setup 200";
  else add setup-reachable fail "GET /setup -> ${CODE:-no-response}"; fi

  if req GET /v2/library && [ "$CODE" = 401 ]; then add unauthenticated-refused pass "GET /v2/library without token -> 401";
  else add unauthenticated-refused fail "GET /v2/library without token -> ${CODE:-no-response} (want 401)"; fi

  if req POST /v2/pair/redeem '{"code":"invalid-verify-probe","name":"verify"}'; then
    case "$CODE" in
      4*) add pairing-endpoint-sane pass "malformed redeem -> $CODE (4xx, nothing consumed)";;
      *)  add pairing-endpoint-sane fail "malformed redeem -> $CODE (want 4xx)";;
    esac
  else add pairing-endpoint-sane fail "pairing endpoint unreachable"; fi
fi

esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
bool_or_null() { [ "$1" = unknown ] && echo null || echo "$1"; }
FAIL=0; i=0
while [ "$i" -lt "${#NAMES[@]}" ]; do
  [ "${STATUSES[$i]}" = pass ] || FAIL=1; i=$((i+1)); done
OK=true; [ "$FAIL" = 1 ] && OK=false
if [ "$JSON" = 1 ]; then
  # version is numeric in the health payload; emit it as a JSON number.
  if printf '%s' "$VERSION" | grep -Eq '^[0-9]+(\.[0-9]+)?$'; then VERSION_JSON="$VERSION";
  elif [ -n "$VERSION" ]; then VERSION_JSON="\"$(esc "$VERSION")\"";
  else VERSION_JSON="null"; fi
  printf '{"script":"verify","url":"%s","ok":%s,"claimed":%s,"bootstrapConfigured":%s,"mediaSigningConfigured":%s,"version":%s,"instanceName":"%s","checks":[' \
    "$(esc "$URL")" "$OK" "$(bool_or_null "$CLAIMED")" "$(bool_or_null "$BOOTSTRAP")" \
    "$(bool_or_null "$MEDIA")" "$VERSION_JSON" "$(esc "$INSTANCE")"
  i=0; while [ "$i" -lt "${#NAMES[@]}" ]; do
    [ "$i" -gt 0 ] && printf ','
    printf '{"name":"%s","status":"%s","detail":"%s"}' \
      "$(esc "${NAMES[$i]}")" "${STATUSES[$i]}" "$(esc "${DETAILS[$i]}")"
    i=$((i+1)); done
  printf ']}\n'
else
  echo "verify $URL: ok=$OK claimed=$CLAIMED bootstrapConfigured=$BOOTSTRAP mediaSigningConfigured=$MEDIA version=${VERSION:-unknown}${INSTANCE:+ instance=$INSTANCE}"
  i=0; while [ "$i" -lt "${#NAMES[@]}" ]; do
    echo "  [${STATUSES[$i]}] ${NAMES[$i]}: ${DETAILS[$i]}"; i=$((i+1)); done
fi
[ "$UNREACHABLE" = 1 ] && exit 3
[ "$FAIL" = 1 ] && exit 1
exit 0
