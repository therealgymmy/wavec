#!/usr/bin/env bash
# WaveC backend deploy (wrangler). CHECK/dry-run by default: no network
# calls at all, so auth is reported as UNKNOWN in check mode - a green
# check means the local plan/preconditions are fine, not that Cloudflare
# auth or ownership was verified. --apply requires --i-own-this-backend,
# a real wavec.config.json from scripts/configure.sh, and wrangler auth
# as the household's own Cloudflare account (the human confirms the
# account from `wrangler whoami` output before apply; this script can
# only verify that *some* account is logged in).
#
# MEDIA_SIGNING_SECRET is set by default in --apply: generated and piped
# to Cloudflare via stdin (never printed/stored) AFTER the first deploy,
# because `wrangler secret put` needs the Worker to exist. If health
# shows it is already configured it is left alone (no silent rotation);
# --init-secrets forces generate+set (rotation), and
# --skip-media-signing-secret explicitly opts out (human sets it in the
# dashboard instead; verify.sh will fail until it exists).
# Never prints/stores OWNER_BOOTSTRAP_SECRET (human sets it in dashboard).
# Exit: 0 ok, 1 precondition/check failed, 2 usage.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPLY=0; JSON=0; OWN=0; INIT_SECRETS=0; SKIP_MEDIA=0
usage() { cat <<'EOF'
Usage: scripts/deploy-backend.sh [--apply --i-own-this-backend]
                                 [--init-secrets | --skip-media-signing-secret]
                                 [--json] [--help]
Default: check mode only (plan + local preconditions, no network calls,
auth reported as unknown - check mode does NOT verify wrangler auth).
  --apply                      create R2 bucket (idempotent), deploy the
                               Worker, then set MEDIA_SIGNING_SECRET if
                               health shows it missing (generated, piped
                               via stdin, never printed; set after deploy
                               because secret put needs the Worker to exist)
  --i-own-this-backend         required with --apply: confirms the Cloudflare
                               account wrangler is logged into is the
                               household's (human confirms via whoami first)
  --init-secrets               force generate+set MEDIA_SIGNING_SECRET even
                               if already configured (rotation: invalidates
                               outstanding signed URLs, <=12h life, and
                               outstanding pairing codes)
  --skip-media-signing-secret  do not set MEDIA_SIGNING_SECRET; the human
                               sets it in the Cloudflare dashboard instead.
                               Media/library routes return
                               media-signing-not-configured until it exists.
OWNER_BOOTSTRAP_SECRET is never handled here: the human generates it in
their password manager and pastes it into the Cloudflare dashboard.
EOF
}
for a in "$@"; do case "$a" in
  --apply) APPLY=1;; --json) JSON=1;; --check) APPLY=0;;
  --i-own-this-backend) OWN=1;; --init-secrets) INIT_SECRETS=1;;
  --skip-media-signing-secret) SKIP_MEDIA=1;;
  --help|-h) usage; exit 0;;
  *) echo "unknown arg: $a" >&2; usage >&2; exit 2;;
esac; done
if [ "$APPLY" = 1 ] && [ "$OWN" != 1 ]; then
  echo "refusing --apply without --i-own-this-backend" >&2; exit 2; fi
if [ "$INIT_SECRETS" = 1 ] && [ "$SKIP_MEDIA" = 1 ]; then
  echo "--init-secrets and --skip-media-signing-secret conflict" >&2; exit 2; fi
if [ -n "${OWNER_BOOTSTRAP_SECRET:-}" ]; then
  echo "refusing: OWNER_BOOTSTRAP_SECRET must not pass through scripts/env; set it in the Cloudflare dashboard" >&2; exit 1; fi

PROBLEMS=(); NOTES=(); WORKER=""; BUCKET=""; HOUSEHOLD=""; BACKEND_URL=""
AUTH="unknown"; MEDIA_STATE="planned-set-if-missing"
[ "$SKIP_MEDIA" = 1 ] && MEDIA_STATE="skipped-by-flag"
[ "$INIT_SECRETS" = 1 ] && MEDIA_STATE="planned-force-set"
esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
arr() { local out="" i; for i in "$@"; do [ -n "$out" ] && out="$out,"; out="$out\"$(esc "$i")\""; done; printf '[%s]' "$out"; }
emit() {
  if [ "$JSON" = 1 ]; then
    printf '{"script":"deploy-backend","mode":"%s","ok":%s,"auth":"%s","mediaSigningSecret":"%s","problems":%s,"notes":%s,"workerName":"%s","r2Bucket":"%s","backendUrl":"%s","setupUrl":"%s"}\n' \
      "$([ "$APPLY" = 1 ] && echo apply || echo check)" "$1" "$AUTH" "$MEDIA_STATE" \
      "$(arr "${PROBLEMS[@]+"${PROBLEMS[@]}"}")" "$(arr "${NOTES[@]+"${NOTES[@]}"}")" \
      "$(esc "$WORKER")" "$(esc "$BUCKET")" "$(esc "$BACKEND_URL")" \
      "$([ -n "$BACKEND_URL" ] && echo "$(esc "$BACKEND_URL")/setup" || echo "")"
  else
    echo "deploy-backend ($([ "$APPLY" = 1 ] && echo apply || echo check)): ok=$1 auth=$AUTH mediaSigningSecret=$MEDIA_STATE"
    for p in "${PROBLEMS[@]+"${PROBLEMS[@]}"}"; do echo "  problem: $p"; done
    for p in "${NOTES[@]+"${NOTES[@]}"}"; do echo "  note: $p"; done
    [ -n "$BACKEND_URL" ] && echo "  backend: $BACKEND_URL  setup: $BACKEND_URL/setup"
  fi
}

[ -d "$ROOT/backend" ] || PROBLEMS+=("backend/ not present")
[ -f "$ROOT/backend/wrangler.toml" ] || PROBLEMS+=("backend/wrangler.toml not present")
command -v node >/dev/null 2>&1 || PROBLEMS+=("node not found (install Node LTS)")
WRANGLER=""
if [ -x "$ROOT/backend/node_modules/.bin/wrangler" ]; then WRANGLER="$ROOT/backend/node_modules/.bin/wrangler";
elif command -v wrangler >/dev/null 2>&1; then WRANGLER="wrangler";
else PROBLEMS+=("wrangler not installed (run: npm --prefix backend install)"); fi

if [ -f "$ROOT/wavec.config.json" ] && command -v python3 >/dev/null 2>&1; then
  WORKER="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("workerName",""))' "$ROOT/wavec.config.json" 2>/dev/null)"
  BUCKET="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("r2Bucket",""))' "$ROOT/wavec.config.json" 2>/dev/null)"
  HOUSEHOLD="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("householdName",""))' "$ROOT/wavec.config.json" 2>/dev/null)"
else
  PROBLEMS+=("wavec.config.json missing: run scripts/configure.sh --apply first")
fi
case "$WORKER" in ""|*example*|*placeholder*) [ -n "$WORKER" ] && PROBLEMS+=("workerName is a placeholder");; esac
case "$BUCKET" in ""|*example*|*placeholder*) [ -n "$BUCKET" ] && PROBLEMS+=("r2Bucket is a placeholder");; esac
# Anti-preset: wrangler.toml must match the household config, proving
# configure ran for THIS household rather than shipping defaults.
if [ -n "$WORKER" ] && [ -f "$ROOT/backend/wrangler.toml" ]; then
  grep -Eq "^name[[:space:]]*=[[:space:]]*\"$WORKER\"" "$ROOT/backend/wrangler.toml" \
    || PROBLEMS+=("backend/wrangler.toml name does not match wavec.config.json workerName (run configure --apply)")
  grep -Eq "^bucket_name[[:space:]]*=[[:space:]]*\"$BUCKET\"" "$ROOT/backend/wrangler.toml" \
    || PROBLEMS+=("backend/wrangler.toml bucket_name does not match wavec.config.json r2Bucket (run configure --apply)")
  if [ -n "$HOUSEHOLD" ]; then
    ESC_HOUSEHOLD="$(printf '%s' "$HOUSEHOLD" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    grep -Fq "INSTANCE_NAME = \"$ESC_HOUSEHOLD\"" "$ROOT/backend/wrangler.toml" \
      || PROBLEMS+=("backend/wrangler.toml INSTANCE_NAME does not match wavec.config.json householdName (run configure --apply)")
  fi
fi
if [ "$SKIP_MEDIA" = 1 ]; then
  NOTES+=("plan: verify wrangler auth -> create R2 bucket '$BUCKET' if absent -> wrangler deploy -> MEDIA_SIGNING_SECRET SKIPPED by flag (human must set it in the dashboard; media routes fail media-signing-not-configured until then) -> verify health")
elif [ "$INIT_SECRETS" = 1 ]; then
  NOTES+=("plan: verify wrangler auth -> create R2 bucket '$BUCKET' if absent -> wrangler deploy -> force-set MEDIA_SIGNING_SECRET after deploy (generated, piped, never printed; rotation) -> verify health")
else
  NOTES+=("plan: verify wrangler auth -> create R2 bucket '$BUCKET' if absent -> wrangler deploy -> set MEDIA_SIGNING_SECRET after deploy if health shows it missing (generated, piped, never printed; left alone if already configured) -> verify health")
fi
NOTES+=("human then sets OWNER_BOOTSTRAP_SECRET in Cloudflare dashboard and claims via /setup")

if [ "${#PROBLEMS[@]}" -gt 0 ]; then emit false; exit 1; fi
if [ "$APPLY" = 0 ]; then
  NOTES+=("check mode: auth UNKNOWN (no network calls made; whoami not run). A green check validates the local plan only - before --apply, the human confirms the account shown by 'npx --prefix backend wrangler whoami' is theirs.")
  emit true; exit 0
fi

# health_field FIELD -> prints true/false/unknown from $BACKEND_URL/v2/health
health_field() {
  [ -n "$BACKEND_URL" ] || { echo unknown; return; }
  command -v curl >/dev/null 2>&1 || { echo unknown; return; }
  body="$(curl -sS -m 15 "$BACKEND_URL/v2/health" 2>/dev/null)" || { echo unknown; return; }
  case "$body" in
    *"\"$1\":true"*|*"\"$1\": true"*) echo true;;
    *"\"$1\":false"*|*"\"$1\": false"*) echo false;;
    *) echo unknown;;
  esac
}
set_media_secret() {
  # Generate + pipe; value never printed, stored, or placed in argv.
  if command -v openssl >/dev/null 2>&1; then gen() { openssl rand -base64 48; };
  else gen() { head -c 48 /dev/urandom | base64; }; fi
  gen | "$WRANGLER" secret put MEDIA_SIGNING_SECRET >/dev/null 2>&1
}

cd "$ROOT/backend" || { PROBLEMS+=("cannot cd backend"); emit false; exit 1; }
if ! "$WRANGLER" whoami >/dev/null 2>&1; then
  AUTH="failed"
  PROBLEMS+=("wrangler not authenticated: human runs 'npx wrangler login' (in backend/) and confirms the account is theirs"); emit false; exit 1; fi
AUTH="verified"
NOTES+=("wrangler auth verified (an account is logged in; ownership was confirmed by the human via whoami before apply)")
out="$("$WRANGLER" r2 bucket create "$BUCKET" 2>&1)" || case "$out" in
  *already*exists*|*AlreadyExists*) NOTES+=("R2 bucket already exists (idempotent)") ;;
  *) PROBLEMS+=("R2 bucket create failed: $(printf '%s' "$out" | tail -1)"); emit false; exit 1;;
esac
# Deploy BEFORE secret put: `wrangler secret put` needs the Worker to exist.
deploy_out="$("$WRANGLER" deploy 2>&1)" || {
  PROBLEMS+=("wrangler deploy failed: $(printf '%s' "$deploy_out" | tail -3 | tr '\n' ' ')"); emit false; exit 1; }
BACKEND_URL="$(printf '%s' "$deploy_out" | grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' | head -1)"
[ -n "$BACKEND_URL" ] || NOTES+=("deploy succeeded but URL not parsed; check wrangler output / dashboard, then run scripts/verify.sh against the real URL")

MEDIA_CONFIGURED="$(health_field mediaSigningConfigured)"
if [ "$SKIP_MEDIA" = 1 ]; then
  MEDIA_STATE="skipped-by-flag"
  if [ "$MEDIA_CONFIGURED" = false ]; then
    PROBLEMS+=("MEDIA_SIGNING_SECRET is not configured and was skipped by flag: media/library routes will fail with media-signing-not-configured. Fix: re-run deploy --apply without the skip flag, or set the secret in the Cloudflare dashboard (Worker -> Settings -> Variables and Secrets).")
    emit false; exit 1
  fi
  NOTES+=("MEDIA_SIGNING_SECRET skipped by flag (health reports configured=$MEDIA_CONFIGURED; verify.sh is the gate)")
elif [ "$INIT_SECRETS" = 0 ] && [ "$MEDIA_CONFIGURED" = true ]; then
  MEDIA_STATE="already-configured"
  NOTES+=("MEDIA_SIGNING_SECRET already configured; left unchanged (use --init-secrets to rotate deliberately)")
else
  if ! set_media_secret; then
    MEDIA_STATE="set-failed"
    PROBLEMS+=("setting MEDIA_SIGNING_SECRET failed (Worker deployed, but media routes will fail media-signing-not-configured). Fix: re-run deploy --apply, or set the secret in the Cloudflare dashboard.")
    emit false; exit 1
  fi
  MEDIA_STATE="set"
  NOTES+=("MEDIA_SIGNING_SECRET set after deploy (value never printed)")
  # Confirm it took effect (allow brief propagation).
  tries=0
  while [ "$tries" -lt 5 ]; do
    MEDIA_CONFIGURED="$(health_field mediaSigningConfigured)"
    [ "$MEDIA_CONFIGURED" = true ] && break
    [ "$MEDIA_CONFIGURED" = unknown ] && break
    tries=$((tries+1)); sleep 2
  done
  if [ "$MEDIA_CONFIGURED" = false ]; then
    PROBLEMS+=("MEDIA_SIGNING_SECRET was put but health still reports mediaSigningConfigured=false; wait a minute and run scripts/verify.sh, or check the secret in the Cloudflare dashboard")
    emit false; exit 1
  fi
  [ "$MEDIA_CONFIGURED" = unknown ] && NOTES+=("health not reachable from here to confirm mediaSigningConfigured; scripts/verify.sh is the gate")
fi
BOOTSTRAP_CONFIGURED="$(health_field bootstrapConfigured)"
[ "$BOOTSTRAP_CONFIGURED" = false ] && NOTES+=("bootstrapConfigured=false as expected before claim: human sets OWNER_BOOTSTRAP_SECRET in the dashboard next, then claims via /setup")
NOTES+=("backend deployed UNCLAIMED (or already claimed on redeploy); next: human sets bootstrap secret if needed, then claims via /setup")
emit true; exit 0
