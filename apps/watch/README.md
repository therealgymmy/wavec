# WaveC Watch

Standalone watchOS app (SwiftUI, XcodeGen project). It streams,
downloads, and plays music + podcasts from the household's own WaveC
backend with no phone present — including for a kid's watch with no
phone at all. There is **no preset backend**: first run, an adult
types the backend host once — by default the household's
**workers.dev host**, e.g. `<worker>.<subdomain>.workers.dev` (bare
hostname, no `https://` needed) — the watch shows a 6-digit code,
and the admin phone approves it and assigns a profile/role. Manual
pairing-code entry is the fallback. A custom domain is optional:
add it in Cloudflare (Worker → Settings → Domains & Routes) before
provisioning and type that hostname instead; already-paired devices
keep the old host until re-paired.

Setup as a whole is run from the repo root by
[`../../AGENTS.md`](../../AGENTS.md) — the one source of truth. This
page covers only building this component.

## Build (your own Apple team)

Prerequisite: XcodeGen (`brew install xcodegen`).

1. Parameterize from the repo root (once; re-runnable):

   ```sh
   scripts/configure.sh --apply --json
   ```

   This patches `project.yml` directly: `bundleIdPrefix`, every
   bundle ID (`<prefix>.wavecwatch`, `.watchkitapp`,
   `.watchkitapp.widget`, `.tests`), the app group
   (`group.<prefix>.wavecwatch`), `DEVELOPMENT_TEAM`, and the
   display name. There is **no Config.xcconfig** — what is in
   `project.yml` is what signs. The shipped `com.example.*` /
   `YOUR_TEAM_ID` placeholders will not sign; after configure the
   patched `project.yml` is local-only and must not be committed.
2. Generate and build, from this directory (same command everywhere:
   here, `AGENTS.md`, and `wavec.manifest.json`):

   ```sh
   cd apps/watch && xcodegen generate --spec project.yml
   open WaveCWatch.xcodeproj
   ```

   Build/Run the `WaveCWatchContainer` scheme (iOS container embeds
   the watch app + complication widget) to the paired iPhone; the
   watch app installs to the paired watch. Confirm signing shows
   your team and the configured bundle IDs.
3. Free personal teams: apps stop launching after 7 days until
   rebuilt/reinstalled from the Mac. Paid team: 1-year signing /
   90-day TestFlight.

Keychain service, background-download session IDs, and the App Group
derive from the bundle ID / `WAVEC_APP_GROUP` build setting — nothing
household-specific is hardcoded. Changing bundle IDs after install
creates a new app (re-pair required).

## Notes

- Device token lives in the Keychain (ThisDeviceOnly); backend host
  persists after pairing.
- Telemetry is on by default and goes only to the household's own
  backend (never a third party); Settings → Diagnostics toggles it
  off, and an explicit off persists across updates.
- DEBUG builds include a `--mock` screenshot seed with synthetic
  titles; it never networks and is excluded from Release.
- Tests: `Tests/` XCTest suites (Mac/Xcode); `Tools/test_pure_logic.py`
  mirrors the pure logic for VM verification.
