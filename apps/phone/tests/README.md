# Deterministic test audit
Run from the repo root: `npm --prefix apps/phone test` (node:test, no device/Mac). Gate `unit-tests` check
runs it on every check/OTA/build — FAIL blocks ship.

Suites:
- `behavior.test.ts` — pure UX logic (`src/logic/*`, shuffle): sidebar
  envelope/pop regressions, gesture arbitration, played/Recent 14d,
  seek hold, shuffle append-only. Forked from the predecessor app.
- `protocol.test.ts` — `shared/protocol.ts`: scoped/revocable/hash-only
  tokens, pairing one-time/expiry, signed-media binding, URL/payload
  validation, sync merge tombstones + field-stamp regression.
- `playlists.test.ts` — music playlists: manifest order authoritative
  (never re-sorted by publishedAt), chronological id building,
  resolve/dedupe/missing, PUT validation vs lenient sanitize,
  track provenance cleanup.
- `marquee.test.ts` — scrolling one-line titles: overflow-only
  scroll decision, distance/duration scaling, fitting names static.
- `waveform.test.ts` — manifest waveform peaks: real bars vs uniform
  fallback, corrupt-peak rejection, peaksFromSamples math, peaks
  surviving refresh merge/native snapshot sync.
- `player-header.test.ts` — Up Next scroll collapses art/waveform
  header proportionally, full size restored at top.
- `podcast-sync.test.ts` — diff/apply conversion: unchanged facts keep
  stamps, unsubscribe/un-play tombstones, first-sync union (fresh
  install cannot wipe the library), two-device convergence.

Backend contract (needs a running backend):
`BACKEND_URL=http://localhost:8787 BOOTSTRAP_SECRET=test-only-bootstrap-secret-0123456789 node apps/phone/scripts/test-backend.mjs`
(from the repo root) against `wrangler dev --local` with
`TELEMETRY_ENABLED=true` — 32 steps: claim, pairing, scopes,
sync, commands, signed media/range, revocation.

Not covered (device-verified): native audio/background, Keychain,
push wake delivery, frame timing, visual taste. Simulator screenshot
checklist + the user's phone remain those layers.
