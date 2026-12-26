#!/bin/zsh
# WaveC Watch UX functionality gate — REQUIRED before any
# TestFlight upload (see repo AGENTS.md ship rule and
# UX-TESTS.md for the full matrix this enforces).
#
# Runs, on the watch simulator:
#   1. Unit tests (pure logic: gesture arbitration rules,
#      quiet-mode gain, sync merge, telemetry).
#   2. UI gesture-injection tests (UITests/): real injected
#      tap / vertical drag scroll / row swipe / edge swipe
#      against the DEBUG mock seed, asserting visible
#      outcomes. Static screenshots alone NEVER pass this
#      gate — build 16 shipped broken scroll+swipe that way.
#   3. Screenshot matrix capture (mock screens) for visual
#      inspection; the operator must actually look at them.
#
# Exit 0 only if every stage passes. Any stage that cannot
# run is UNPROVEN and exits nonzero (fail-closed): shipping
# past an UNPROVEN gate requires the owner's explicit waiver,
# recorded in the ship report.
#
# Usage: scripts/ux-gate.sh [simulator-udid] [output-dir]
# Env:   WAVEC_SIM_UDID overrides the default simulator.
set -u
cd "$(dirname "$0")/.." || exit 2
UDID="${1:-${WAVEC_SIM_UDID:-872883DB-2C0F-450B-8095-B7A6A372D767}}"
OUT="${2:-$HOME/simtest/wavec-ux-gate}"
DD="$OUT/dd"
mkdir -p "$OUT"
FAIL=0
declare -a ROWS

row() { ROWS+=("$1|$2|$3"); [ "$2" = "PASS" ] || FAIL=1; }

command -v xcodegen >/dev/null || { echo "UNPROVEN: xcodegen missing"; exit 2; }
xcodegen generate > "$OUT/xcodegen.log" 2>&1 \
  || { echo "FAIL: xcodegen (see $OUT/xcodegen.log)"; exit 1; }
xcrun simctl boot "$UDID" 2>/dev/null
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 \
  || { echo "UNPROVEN: simulator $UDID did not boot"; exit 2; }

echo "== Stage 1: unit tests =="
xcodebuild test -project WaveCWatch.xcodeproj -scheme WaveCWatchApp \
  -configuration Debug \
  -destination "platform=watchOS Simulator,id=$UDID" \
  -derivedDataPath "$DD" \
  -only-testing:WaveCWatchTests CODE_SIGNING_ALLOWED=NO \
  > "$OUT/unit.log" 2>&1
if [ $? -eq 0 ]; then
  N=$(grep -oE "Executed [0-9]+ tests" "$OUT/unit.log" | tail -1)
  row "Unit tests (logic/arbitration/volume)" PASS "$N"
else
  row "Unit tests (logic/arbitration/volume)" FAIL "see unit.log"
fi

echo "== Stage 2: UI gesture injection =="
# Fresh app container before UI tests: played/download state
# persisted across gate runs flips Mark played/unplayed and
# makes the suite order-dependent (build 18 gate flake).
GATE_APP="$DD/Build/Products/Debug-watchsimulator/WaveC Watch App.app"
# A failed build can leave a stale bundle in DD / old app on
# the simulator; screenshots of that are not evidence.
if [ $FAIL -ne 0 ]; then
  row "Screenshot matrix captured" UNPROVEN \
    "earlier stage failed; stale-app screenshots not evidence"
  APP=""
fi
GATE_BUNDLE=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" \
  "$GATE_APP/Info.plist" 2>/dev/null)
[ -n "$GATE_BUNDLE" ] && xcrun simctl uninstall "$UDID" "$GATE_BUNDLE" >/dev/null 2>&1
rm -rf "$OUT/uitests.xcresult"
xcodebuild test -project WaveCWatch.xcodeproj -scheme WaveCWatchApp \
  -configuration Debug \
  -destination "platform=watchOS Simulator,id=$UDID" \
  -derivedDataPath "$DD" \
  -only-testing:WaveCWatchUITests CODE_SIGNING_ALLOWED=NO \
  -resultBundlePath "$OUT/uitests.xcresult" \
  > "$OUT/uitest.log" 2>&1
UI_RC=$?
# Per-test rows from the log so the table names each gesture.
grep -E "Test Case .* (passed|failed)" "$OUT/uitest.log" \
  | sed -E "s/.*\[(.*) (test[A-Za-z]+)\].* (passed|failed).*/\2 \3/" \
  | sort -u > "$OUT/uitest-rows.txt"
if [ -s "$OUT/uitest-rows.txt" ]; then
  while read -r name verdict; do
    if [ "$verdict" = "passed" ]; then
      row "UI gesture: $name" PASS "injected touch, visible outcome"
    else
      row "UI gesture: $name" FAIL "see uitest.log"
    fi
  done < "$OUT/uitest-rows.txt"
else
  row "UI gesture suite" UNPROVEN "no test results parsed; see uitest.log"
fi
[ $UI_RC -ne 0 ] && FAIL=1

echo "== Stage 3: screenshot matrix =="
APP="$DD/Build/Products/Debug-watchsimulator/WaveC Watch App.app"
# A failed build can leave a stale bundle in DD / old app on
# the simulator; screenshots of that are not evidence.
if [ $FAIL -ne 0 ]; then
  row "Screenshot matrix captured" UNPROVEN \
    "earlier stage failed; stale-app screenshots not evidence"
  APP=""
fi
BUNDLE=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" \
  "$APP/Info.plist" 2>/dev/null)
if [ -n "$APP" ] && [ -d "$APP" ] && [ -n "$BUNDLE" ]; then
  xcrun simctl install "$UDID" "$APP" >/dev/null 2>&1
  SHOTS=0
  for screen in music playlist podcasts podcasts-mid podcasts-shows \
      show nowplaying nowpaused nowpodcast nowvolume nowvolumesheet \
      nowquiet settings-quiet \
      settings settings-diag comp0 comp25 comp50 comp95 \
      comppaused compidle compaod comprect; do
    xcrun simctl terminate "$UDID" "$BUNDLE" 2>/dev/null; sleep 1
    xcrun simctl launch "$UDID" "$BUNDLE" --mock \
      --mock-screen=$screen >/dev/null 2>&1
    sleep 5
    if xcrun simctl io "$UDID" screenshot \
        "$OUT/shot-$screen.png" >/dev/null 2>&1; then
      SHOTS=$((SHOTS+1))
    fi
  done
  xcrun simctl terminate "$UDID" "$BUNDLE" 2>/dev/null
  if [ $SHOTS -ge 22 ]; then
    row "Screenshot matrix captured" PASS \
      "$SHOTS screens in $OUT — operator must inspect each"
  else
    row "Screenshot matrix captured" FAIL "only $SHOTS screens"
  fi
elif [ -n "$APP" ]; then
  row "Screenshot matrix captured" UNPROVEN "app bundle not found"
fi

echo "== Stage 4: volume structure =="
# Build 20: Crown must own the real system volume via
# WKInterfaceVolumeControl(.local); discrete app-gain levels
# must be gone. Crown rotation itself has no simulator
# injection API, so the wrist check (Crown moves system %,
# Control Center agrees) is operator/Jimmy proof, recorded
# in the ship report — this row proves structure only.
if grep -q "WKInterfaceVolumeControl(origin: .local)" \
     WatchApp/ViewsMusic.swift \
   && grep -q "quietMode" WatchApp/AudioEngine.swift \
   && ! grep -rq "appVolumeGain\|VolumePills\|gain(forLevel" \
        WatchApp/; then
  row "System volume control + Quiet mode" PASS \
    "WKInterfaceVolumeControl(.local); no app-gain levels; Crown wrist-proof in report"
else
  row "System volume control + Quiet mode" FAIL \
    "system control missing or app-gain levels remain"
fi

echo "== Stage 5: complication structure =="
# Build 14-17 bug: mock harness drew a bezel arc while the
# shipped widget drew a ring around the logo — progress
# invisible on-wrist, screenshots green. The shipped corner
# MUST be the system widgetLabel arc the harness mirrors.
# Build 18 root cause: WaveCAppGroup nested inside the widget
# Info.plist NSExtension dict -> widget read a wrong App Group
# suite -> snapshot always idle -> no progress arc. Both
# Info.plists must carry it at TOP level.
if /usr/libexec/PlistBuddy -c "Print :WaveCAppGroup" \
     Widget/Info.plist >/dev/null 2>&1 \
   && /usr/libexec/PlistBuddy -c "Print :WaveCAppGroup" \
     WatchApp/Info.plist >/dev/null 2>&1; then
  row "App Group key top-level in both plists" PASS \
    "widget + app read the same snapshot suite"
else
  row "App Group key top-level in both plists" FAIL \
    "WaveCAppGroup missing/nested in an Info.plist"
fi
if grep -q "widgetLabel" Widget/WaveCWidget.swift \
   && grep -q "timerInterval" Widget/WaveCWidget.swift; then
  row "Complication corner = system bezel arc" PASS \
    "widgetLabel + timerInterval in shipped widget"
else
  row "Complication corner = system bezel arc" FAIL \
    "widgetLabel/timerInterval missing in Widget/WaveCWidget.swift"
fi

echo ""
echo "================ UX GATE ================"
printf "%-52s %-9s %s\n" "CHECK" "VERDICT" "EVIDENCE"
for r in "${ROWS[@]}"; do
  IFS='|' read -r a b c <<< "$r"
  printf "%-52s %-9s %s\n" "$a" "$b" "$c"
done
echo "========================================="
if [ $FAIL -eq 0 ]; then
  echo "UX GATE: PASS"
else
  echo "UX GATE: FAIL — do not ship (UNPROVEN/FAIL is fail-closed;"
  echo "shipping past it needs the owner's explicit waiver)"
fi
exit $FAIL
