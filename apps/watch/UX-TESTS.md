# WaveC Watch — UX functionality integration tests

The ship gate. **No TestFlight upload without `scripts/ux-gate.sh`
PASS** (repo `AGENTS.md` ship rule). Build 16 shipped with Podcasts
finger-scroll and row swipe broken on-wrist because the only proof
was static screenshots and programmatic entry-point calls — nobody
injected a gesture. This list exists so the owner is never QA again.

Verdicts: **PASS** (driven, visible outcome asserted), **FAIL**,
**UNPROVEN** (simulator cannot drive it; fail-closed — shipping past
UNPROVEN needs the owner's explicit waiver, recorded in the report).
Crown rotation has no XCUITest injection API on watchOS, so Crown
rows are proven by unit tests on the accumulation logic + pill-tap
UI tests, and marked as such — never silently "passed".

## Matrix (screen × gesture × state)

### Launch / pairing
- [ ] Paired launch lands home (or Now Playing with live queue)
- [ ] Unpaired launch shows reverse-pair code, no typing of long URLs
- [ ] Upgrade install over previous build: pairing + downloads intact

### Music
- [ ] Home: playlists render with artwork (present + missing fallback)
- [ ] Vertical finger drag scrolls home list
- [ ] Playlist tap opens track list; long titles truncate cleanly
- [ ] Track row tap plays + lands Now Playing
- [ ] Track row swipe-left reveals Download/Remove; action takes effect
- [ ] Empty library / refresh error states render honestly

### Podcasts
- [ ] Home order: Continue Listening → Recent Episodes → Shows
- [ ] Vertical finger drag scrolls home (starting on a Recent row)
- [ ] Continue Listening tap resumes loaded-paused episode
- [ ] Recent row tap plays/resumes (fresh + loaded-paused) → Now Playing
- [ ] Recent row swipe-left reveals Download + Mark only (no Play);
      Mark flips played state; Download starts/cancels
- [ ] Show tap opens episodes; episode row tap plays
- [ ] Show episode swipe-left reveals Download + Mark; actions work
- [ ] Empty recent / no shows / feed error + Retry states

### Pager (Now Playing | Home | Settings)
- [ ] Left-edge swipe-right pages to Now Playing (incl. over Recent rows)
- [ ] Right-edge swipe-left pages to Settings (incl. over Recent rows)
- [ ] Row-content swipe never drags the page
- [ ] Vertical scroll never pages; tap never pages
- [ ] Detail lists: pager inert (native back + row actions own swipes)

### Now Playing (music + podcast, playing + paused)
- [ ] Play/pause tap flips state both ways
- [ ] Next/prev, seek drag, shuffle/repeat indicators match state
- [ ] Podcast speed control; progress/resume position correct
- [ ] Artwork present; missing-artwork fallback deliberate

### Crown / system volume (build 20)
- [ ] Crown on Now Playing moves the REAL system volume via
      WKInterfaceVolumeControl(.local); HUD % = system %
      (wrist proof: Control Center slider agrees; simulator
      has no Crown injection — structural gate + unit tests
      only, never faked as driven)
- [ ] No app-gain levels/pills/bump-decay anywhere; player
      gain 1.0 normally (unit-proven)
- [ ] Quiet mode ON: gain exactly 0.5, moon badge on artwork,
      HUD/sheet show effective %; OFF: gain 1.0 (unit-proven
      values, screenshot states nowquiet/settings-quiet)
- [ ] Volume sheet: system ring + % + route + Quiet toggle;
      Crown works there too
- [ ] Crown focus follows visible page only (home paging /
      Settings scrolling never stolen)

### Settings / Diagnostics
- [ ] Crown scrolls Settings rows; finger drag scrolls too
- [ ] Quiet mode toggle visible (Playback), default off, persists
- [ ] Telemetry toggle visible, default on, explicit off persists
- [ ] Download/artwork stats, clear cache, unpair confirmation

### Complication
- [ ] Logo only, purple bezel arc (system widgetLabel), no title/badge;
      gate greps shipped widget for widgetLabel+timerInterval
      (build 14–17 self-drawn ring shipped invisible progress
      while mock screenshots showed a bezel arc — never again)
- [ ] Arc fraction correct at 0/25/50/95%, paused/idle/AOD states,
      rectangular family bar (screenshot matrix, inspected)
- [ ] Snapshot republished when duration becomes known and on
      launch (duration-0 snapshot reads idle = no arc)
- [ ] Tap lands Now Playing only with a real queue, else home

### Offline / downloads
- [ ] Downloaded track/episode plays offline; streaming failure is honest
- [ ] Download progress, delete download, storage stats agree

## How it runs

`scripts/ux-gate.sh [simulator-udid] [output-dir]` — unit tests,
UI gesture-injection tests (`UITests/GestureMatrixTests.swift`,
DEBUG mock seed), screenshot matrix capture, pass/fail table,
nonzero exit on any FAIL/UNPROVEN. The operator inspects every
screenshot at real size before reporting; a green script with
unlooked-at screenshots is not a pass.

Phone reuse: same structure (screen × gesture × state, injected
gestures, fail-closed UNPROVEN) when the phone gate is built.
