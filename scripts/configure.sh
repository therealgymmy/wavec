#!/usr/bin/env bash
# WaveC configure: record household identity parameters (NO secrets) and
# patch component config files. Dry-run/check by default; --apply writes.
# Non-interactive, idempotent. Exit: 0 ok, 1 precondition unmet, 2 usage.
#
# --apply fully parameterizes every component or fails the gate:
#   backend/wrangler.toml        name, bucket_name, INSTANCE_NAME
#   apps/watch/project.yml       bundleIdPrefix, every bundle ID + app
#                                group (derived from the watch prefix),
#                                DEVELOPMENT_TEAM, display name
#   apps/phone/local.config.json appName, bundleId, androidPackage,
#                                appleTeamId; expoOwner/easProjectId only
#                                when provided (placeholders are removed,
#                                never carried through)
#   wavec.config.json            the recorded parameter set
# wrangler.toml and project.yml are TRACKED files: after --apply they
# contain this household's identity and are LOCAL-ONLY. Do not commit
# them (see the warning in the output and AGENTS.md §3).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPLY=0; JSON=0
usage() { cat <<'EOF'
Usage: scripts/configure.sh [--apply] [--json] [--help]
Env (no secrets, ever):
  WAVEC_APP_NAME              display name, e.g. WaveC (default WaveC)
  WAVEC_HOUSEHOLD_NAME        instance name shown at pairing (required)
  WAVEC_PHONE_BUNDLE_ID       e.g. com.yourdomain.wavec (required)
  WAVEC_WATCH_BUNDLE_PREFIX   e.g. com.yourdomain (required; watch bundle
                              IDs derive as <prefix>.wavecwatch[.watchkitapp
                              [.widget]] and group.<prefix>.wavecwatch)
  WAVEC_APPLE_TEAM_ID         10-character Apple developer team ID (required)
  WAVEC_WORKER_NAME           Cloudflare Worker name: lowercase letters,
                              digits, dashes (required)
  WAVEC_R2_BUCKET             R2 bucket name: 3-63 lowercase letters,
                              digits, dashes (required)
  WAVEC_BACKEND_URL           optional, after deploy; https only (http=localhost)
  WAVEC_EXPO_OWNER            optional; omit entirely if not using EAS
  WAVEC_EAS_PROJECT_ID        optional UUID; omit entirely if not using EAS
Default is check/dry-run. --apply writes wavec.config.json and
apps/phone/local.config.json (both gitignored) and patches the tracked
backend/wrangler.toml + apps/watch/project.yml. Patched tracked files
are local-only after --apply: do not commit them.
EOF
}
for a in "$@"; do case "$a" in
  --apply) APPLY=1;; --json) JSON=1;; --check) APPLY=0;;
  --help|-h) usage; exit 0;;
  *) echo "unknown arg: $a" >&2; usage >&2; exit 2;;
esac; done

APP_NAME="${WAVEC_APP_NAME:-WaveC}"
HOUSEHOLD="${WAVEC_HOUSEHOLD_NAME:-}"
PHONE_BUNDLE="${WAVEC_PHONE_BUNDLE_ID:-}"
WATCH_PREFIX="${WAVEC_WATCH_BUNDLE_PREFIX:-}"
TEAM_ID="${WAVEC_APPLE_TEAM_ID:-}"
WORKER="${WAVEC_WORKER_NAME:-}"
BUCKET="${WAVEC_R2_BUCKET:-}"
BACKEND_URL="${WAVEC_BACKEND_URL:-}"
EXPO_OWNER="${WAVEC_EXPO_OWNER:-}"
EAS_ID="${WAVEC_EAS_PROJECT_ID:-}"

PROBLEMS=(); PATCHED=(); SKIPPED=(); WARNINGS=()
is_placeholder() { case "$1" in
  com.example.*|*.example.*|example.*|your-*|YOUR_*|*placeholder*|00000000-0000-0000-0000-000000000000|"") return 0;; *) return 1;; esac; }
require() { # name value
  if [ -z "$2" ]; then PROBLEMS+=("$1 is not set");
  elif is_placeholder "$2"; then PROBLEMS+=("$1 is a placeholder: $2"); fi; }
require WAVEC_HOUSEHOLD_NAME "$HOUSEHOLD"
require WAVEC_PHONE_BUNDLE_ID "$PHONE_BUNDLE"
require WAVEC_WATCH_BUNDLE_PREFIX "$WATCH_PREFIX"
require WAVEC_APPLE_TEAM_ID "$TEAM_ID"
require WAVEC_WORKER_NAME "$WORKER"
require WAVEC_R2_BUCKET "$BUCKET"

# --- naming validation (only for values that are present) ---
SEG='[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?'
if [ -n "$PHONE_BUNDLE" ] && ! is_placeholder "$PHONE_BUNDLE"; then
  [[ "$PHONE_BUNDLE" =~ ^[A-Za-z][A-Za-z0-9-]*(\.$SEG)+$ ]] \
    || PROBLEMS+=("WAVEC_PHONE_BUNDLE_ID must be reverse-DNS (e.g. com.yourdomain.wavec): $PHONE_BUNDLE")
fi
if [ -n "$WATCH_PREFIX" ] && ! is_placeholder "$WATCH_PREFIX"; then
  [[ "$WATCH_PREFIX" =~ ^[A-Za-z][A-Za-z0-9-]*(\.$SEG)+$ ]] \
    || PROBLEMS+=("WAVEC_WATCH_BUNDLE_PREFIX must be a reverse-DNS namespace with at least two segments (e.g. com.yourdomain): $WATCH_PREFIX")
  case "$WATCH_PREFIX" in *.wavecwatch)
    PROBLEMS+=("WAVEC_WATCH_BUNDLE_PREFIX is the namespace only; .wavecwatch is appended for you (drop the suffix): $WATCH_PREFIX");; esac
fi
if [ -n "$TEAM_ID" ] && ! is_placeholder "$TEAM_ID"; then
  [[ "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] \
    || PROBLEMS+=("WAVEC_APPLE_TEAM_ID must be the 10-character uppercase Apple team ID: $TEAM_ID")
fi
if [ -n "$WORKER" ] && ! is_placeholder "$WORKER"; then
  [[ "$WORKER" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] \
    || PROBLEMS+=("WAVEC_WORKER_NAME must be 1-63 chars of lowercase letters/digits/dashes, not starting or ending with a dash: $WORKER")
fi
if [ -n "$BUCKET" ] && ! is_placeholder "$BUCKET"; then
  [[ "$BUCKET" =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] \
    || PROBLEMS+=("WAVEC_R2_BUCKET must be 3-63 chars of lowercase letters/digits/dashes, starting and ending alphanumeric: $BUCKET")
fi
for pair in "WAVEC_APP_NAME:$APP_NAME" "WAVEC_HOUSEHOLD_NAME:$HOUSEHOLD"; do
  v="${pair#*:}"
  if [ "${#v}" -gt 80 ]; then PROBLEMS+=("${pair%%:*} must be at most 80 characters"); fi
  if printf '%s' "$v" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    PROBLEMS+=("${pair%%:*} must not contain control characters"); fi
done
if [ -n "$EXPO_OWNER" ]; then
  if is_placeholder "$EXPO_OWNER"; then PROBLEMS+=("WAVEC_EXPO_OWNER is a placeholder: $EXPO_OWNER (omit it entirely if not using EAS)");
  elif ! [[ "$EXPO_OWNER" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]; then
    PROBLEMS+=("WAVEC_EXPO_OWNER has invalid characters: $EXPO_OWNER"); fi
fi
if [ -n "$EAS_ID" ]; then
  if is_placeholder "$EAS_ID"; then PROBLEMS+=("WAVEC_EAS_PROJECT_ID is a placeholder: $EAS_ID (omit it entirely if not using EAS)");
  elif ! [[ "$EAS_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    PROBLEMS+=("WAVEC_EAS_PROJECT_ID must be a UUID: $EAS_ID"); fi
fi
if [ -n "$BACKEND_URL" ]; then
  case "$BACKEND_URL" in
    https://*example.com*|https://*example.org*|*placeholder*|*"<"*|*">"*)
      PROBLEMS+=("WAVEC_BACKEND_URL is a placeholder host");;
    https://[A-Za-z0-9.-]*) ;;
    http://localhost*|http://127.0.0.1*) ;;
    *) PROBLEMS+=("WAVEC_BACKEND_URL must be https (http only for localhost)");;
  esac
fi

WARNINGS+=("backend/wrangler.toml and apps/watch/project.yml are tracked files; after --apply they hold this household's identity and are LOCAL-ONLY - do not commit them (consider: git update-index --skip-worktree backend/wrangler.toml apps/watch/project.yml)")

esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
arr() { local out="" i; for i in "$@"; do [ -n "$out" ] && out="$out,"; out="$out\"$(esc "$i")\""; done; printf '[%s]' "$out"; }
emit() { # ok
  if [ "$JSON" = 1 ]; then
    printf '{"script":"configure","mode":"%s","ok":%s,"problems":%s,"patched":%s,"skipped":%s,"warnings":%s,"config":{"appName":"%s","householdName":"%s","phoneBundleId":"%s","watchBundlePrefix":"%s","watchContainerBundleId":"%s","appleTeamId":"%s","workerName":"%s","r2Bucket":"%s","backendUrl":"%s","expoOwner":"%s","easProjectId":"%s"}}\n' \
      "$([ "$APPLY" = 1 ] && echo apply || echo check)" "$1" \
      "$(arr "${PROBLEMS[@]+"${PROBLEMS[@]}"}")" "$(arr "${PATCHED[@]+"${PATCHED[@]}"}")" \
      "$(arr "${SKIPPED[@]+"${SKIPPED[@]}"}")" "$(arr "${WARNINGS[@]+"${WARNINGS[@]}"}")" \
      "$(esc "$APP_NAME")" "$(esc "$HOUSEHOLD")" "$(esc "$PHONE_BUNDLE")" "$(esc "$WATCH_PREFIX")" \
      "$([ -n "$WATCH_PREFIX" ] && esc "$WATCH_PREFIX.wavecwatch" || echo "")" \
      "$(esc "$TEAM_ID")" "$(esc "$WORKER")" "$(esc "$BUCKET")" "$(esc "$BACKEND_URL")" \
      "$(esc "$EXPO_OWNER")" "$(esc "$EAS_ID")"
  else
    echo "configure ($([ "$APPLY" = 1 ] && echo apply || echo check)): ok=$1"
    for p in "${PROBLEMS[@]+"${PROBLEMS[@]}"}"; do echo "  problem: $p"; done
    for p in "${PATCHED[@]+"${PATCHED[@]}"}"; do echo "  patched: $p"; done
    for p in "${SKIPPED[@]+"${SKIPPED[@]}"}"; do echo "  skipped: $p"; done
    for p in "${WARNINGS[@]+"${WARNINGS[@]}"}"; do echo "  warning: $p"; done
  fi
}

if [ "${#PROBLEMS[@]}" -gt 0 ]; then emit false; exit 1; fi
if [ "$APPLY" = 0 ]; then emit true; exit 0; fi

command -v python3 >/dev/null 2>&1 || { PROBLEMS+=("python3 required for --apply"); emit false; exit 1; }
TMPOUT="$(mktemp)"
WAVEC_ROOT="$ROOT" WAVEC_APP_NAME="$APP_NAME" WAVEC_HOUSEHOLD_NAME="$HOUSEHOLD" \
WAVEC_PHONE_BUNDLE_ID="$PHONE_BUNDLE" WAVEC_WATCH_BUNDLE_PREFIX="$WATCH_PREFIX" \
WAVEC_APPLE_TEAM_ID="$TEAM_ID" WAVEC_WORKER_NAME="$WORKER" WAVEC_R2_BUCKET="$BUCKET" \
WAVEC_BACKEND_URL="$BACKEND_URL" WAVEC_EXPO_OWNER="$EXPO_OWNER" WAVEC_EAS_PROJECT_ID="$EAS_ID" \
python3 - > "$TMPOUT" <<'PY'
import json, os, re, sys
root = os.environ["WAVEC_ROOT"]; e = os.environ
prefix = e["WAVEC_WATCH_BUNDLE_PREFIX"]
container = prefix + ".wavecwatch"
cfg = {"appName": e["WAVEC_APP_NAME"], "householdName": e["WAVEC_HOUSEHOLD_NAME"],
       "phoneBundleId": e["WAVEC_PHONE_BUNDLE_ID"], "watchBundlePrefix": prefix,
       "watchContainerBundleId": container,
       "appleTeamId": e["WAVEC_APPLE_TEAM_ID"], "workerName": e["WAVEC_WORKER_NAME"],
       "r2Bucket": e["WAVEC_R2_BUCKET"], "backendUrl": e["WAVEC_BACKEND_URL"]}
if e.get("WAVEC_EXPO_OWNER"): cfg["expoOwner"] = e["WAVEC_EXPO_OWNER"]
if e.get("WAVEC_EAS_PROJECT_ID"): cfg["easProjectId"] = e["WAVEC_EAS_PROJECT_ID"]

PLACEHOLDERS = ["com.example", "YOUR_TEAM_ID", "your-expo-account",
                "00000000-0000-0000-0000-000000000000", "$(WAVEC_APPLE_TEAM_ID)"]
def fail(msg):
    print(f"error {msg}"); sys.exit(1)
def read(rel):
    p = os.path.join(root, rel)
    if not os.path.exists(p): fail(f"{rel} not present; cannot fully parameterize")
    return open(p).read()
def subn(pattern, repl, s, rel, what, count=1):
    s2, n = re.subn(pattern, repl, s, count=count, flags=re.M)
    if n == 0: fail(f"{rel}: no {what} line found to patch")
    return s2

# --- backend/wrangler.toml: worker, bucket, instance name ---
toml = read("backend/wrangler.toml")
toml = subn(r'^name\s*=\s*"[^"]*"', f'name = "{cfg["workerName"]}"', toml,
            "backend/wrangler.toml", "name")
toml = subn(r'^bucket_name\s*=\s*"[^"]*"', f'bucket_name = "{cfg["r2Bucket"]}"', toml,
            "backend/wrangler.toml", "bucket_name")
inst = json.dumps(cfg["householdName"])  # JSON string == TOML basic string here
toml = subn(r'^INSTANCE_NAME\s*=\s*"[^"]*"', f'INSTANCE_NAME = {inst}', toml,
            "backend/wrangler.toml", "INSTANCE_NAME")

# --- apps/watch/project.yml: every derived bundle ID, group, team, name ---
yml = read("apps/watch/project.yml")
yml = subn(r'^(\s*bundleIdPrefix:\s*)\S+', r'\g<1>' + prefix, yml,
           "apps/watch/project.yml", "bundleIdPrefix")
yml = subn(r'^(\s*WAVEC_CONTAINER_BUNDLE_ID:\s*)\S+', r'\g<1>' + container, yml,
           "apps/watch/project.yml", "WAVEC_CONTAINER_BUNDLE_ID")
yml = subn(r'^(\s*WAVEC_APP_GROUP:\s*)\S+', r'\g<1>group.' + container, yml,
           "apps/watch/project.yml", "WAVEC_APP_GROUP")
yml = subn(r'^(\s*WAVEC_APP_DISPLAY_NAME:\s*).*$',
           lambda m: m.group(1) + json.dumps(cfg["appName"]), yml,
           "apps/watch/project.yml", "WAVEC_APP_DISPLAY_NAME")
yml = subn(r'^(\s*DEVELOPMENT_TEAM:\s*).*$',
           lambda m: m.group(1) + json.dumps(cfg["appleTeamId"]), yml,
           "apps/watch/project.yml", "DEVELOPMENT_TEAM")
def bundle_id(m):
    old = m.group(2).strip('"\'')
    for suffix in (".watchkitapp.widget", ".watchkitapp", ".tests"):
        if old.endswith(suffix):
            return m.group(1) + container + suffix
    return m.group(1) + container
yml, n = re.subn(r'^(\s*PRODUCT_BUNDLE_IDENTIFIER:\s*)(\S+)', bundle_id, yml, flags=re.M)
if n < 4: fail(f"apps/watch/project.yml: expected 4 PRODUCT_BUNDLE_IDENTIFIER lines, found {n}")

# --- apps/phone/local.config.json: resolved or removed, never placeholder ---
rel = "apps/phone/local.config.json"; p = os.path.join(root, rel)
existing = {}
if os.path.exists(p):
    try: existing = json.load(open(p))
    except Exception: fail(f"{rel} exists but is not valid JSON; fix or delete it")
def real(v):
    return isinstance(v, str) and v and not any(ph in v for ph in PLACEHOLDERS) \
        and not v.startswith("your-") and set(v) != {"0"}
local = {"_comment": "Generated by scripts/configure.sh. Gitignored, local-only. "
                     "No backend URL or secret belongs here: the app learns the "
                     "backend at pairing.",
         "appName": cfg["appName"],
         "scheme": existing.get("scheme") if real(existing.get("scheme")) else "wavec",
         "bundleId": cfg["phoneBundleId"],
         "androidPackage": cfg["phoneBundleId"],
         "appleTeamId": cfg["appleTeamId"]}
expo = e.get("WAVEC_EXPO_OWNER") or (existing.get("expoOwner") if real(existing.get("expoOwner")) else "")
eas = e.get("WAVEC_EAS_PROJECT_ID") or (existing.get("easProjectId") if real(existing.get("easProjectId")) else "")
if expo: local["expoOwner"] = expo
if eas: local["easProjectId"] = eas
if real(existing.get("ascAppId")): local["ascAppId"] = existing["ascAppId"]

# --- gate: no placeholder survives anywhere we write ---
for rel2, content in [("backend/wrangler.toml", toml),
                      ("apps/watch/project.yml", yml),
                      (rel, json.dumps(local))]:
    for ph in PLACEHOLDERS:
        if ph in content:
            fail(f"{rel2} would still contain placeholder {ph!r} after patching")

# --- write everything (only after all gates pass) ---
with open(os.path.join(root, "wavec.config.json"), "w") as f:
    json.dump(cfg, f, indent=2); f.write("\n")
print("patched wavec.config.json (gitignored)")
open(os.path.join(root, "backend/wrangler.toml"), "w").write(toml)
print("patched backend/wrangler.toml (tracked file - local-only now, do not commit)")
open(os.path.join(root, "apps/watch/project.yml"), "w").write(yml)
print("patched apps/watch/project.yml (tracked file - local-only now, do not commit)")
with open(p, "w") as f: json.dump(local, f, indent=2); f.write("\n")
print(f"patched {rel} (gitignored)")
PY
rc=$?
while IFS= read -r line; do case "$line" in
  patched\ *) PATCHED+=("${line#patched }");;
  skipped\ *) SKIPPED+=("${line#skipped }");;
  error\ *) PROBLEMS+=("${line#error }");;
esac; done < "$TMPOUT"
rm -f "$TMPOUT"
[ "$rc" = 0 ] || { [ "${#PROBLEMS[@]}" -gt 0 ] || PROBLEMS+=("patch step failed"); emit false; exit 1; }
emit true; exit 0
