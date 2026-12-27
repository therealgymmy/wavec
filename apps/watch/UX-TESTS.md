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

### Crown / system volume (build 20/21)
- [x] HARD BLOCKER: Crown on Now Playing moves the REAL
      system volume. UNPROVEN = gate FAIL, no upload, no
      waiver (owner, Dec 26 2026: build 20 shipped on
      structural proof alone and Crown was dead on-wrist).
      Crown injection DOES exist (XCUIDevice
      rotateDigitalCrown; Device Hub pointer-over-Crown +
      scroll) — the earlier "no injection" claim was wrong.
      Dec 26 2026 sim runs (load-normal): Crown input
      PROVEN reaching app — minimal focused probe
      0 -> 69, Settings native List scroll to bottom
      (testCrownProbeMoves / testCrownScrollsSettings
      PASS; earlier Settings assertion targeted the
      Diagnostics header, absent from a11y tree).
      Simulator system volume PROVEN inert: Now Playing
      60 -> 60 -> 60, tap-ring 60 -> 60, volume sheet
      60 -> 60, volume control alone + real playback
      60 -> 60, system NowPlayingView + real playback
      60 -> 60 (DEBUG volprobe/npprobe screens).
      testCrownOnNowPlayingMovesSystemVolume /
      testCrownInVolumeSheetMovesSystemVolume /
      testCrownAfterTappingRingMovesSystemVolume encode
      this and FAIL in sim by design. Proof = those tests
      passing (future sim), or
      direct dev install to owner's watch: Crown moves HUD %,
      Control Center slider agrees, telemetry
      volume.system_changed lands. Only then flip
      CORE_PROOF in scripts/ux-gate.sh to PROVEN (date +
      method) in the shipping commit.
      WAIVER (build 21 only): owner explicitly waived this
      gate Dec 26 2026 5:22 PM PT ("waive this gate and
      deploy to test flight i will validate") after the
      simulator-inert proof above. Build 21 shipped to
      TestFlight Internal under that waiver with Crown
      system volume still UNPROVEN pending owner's
      on-wrist validation. Validation landed Dec 26 2026
      6:40 PM PT: owner confirmed Crown fixed on-wrist
      in build 21. CORE_PROOF flipped to PROVEN
      (date + method) in scripts/ux-gate.sh. The waiver
      does not waive future builds; the hard blocker
      stands for any new UNPROVEN core interaction.
- [ ] Build 23: swipe Home -> Now Playing, Crown volume
      NO tap (focus arms after swipe settles, pages stay
      mounted); Crown scrolls Settings. Build 22 unmount
      REGRESSED both on-wrist Dec 27. Native Apple scroll
      indicator ON Music/Podcasts/Settings (owner Dec 27:
      nice to see); custom pink Settings bar stays removed;
      Now Playing no competing scrollbar.
      testCrownFocusAfterSwipeToNowPlayingNoTap +
      testCrownScrollsSettings. FAILED on-wrist Dec 27 8:20
      AM: scrollbar back on Now Playing, no volume focus,
      Settings no default Crown scroll. Delayed arming was
      not the mechanism.
- [ ] Build 24 root cause (reproduced in sim Dec 27 on
      build-23 code): custom ZStack pager keeps all pages
      mounted offset offscreen; watchOS binds Crown to ONE
      scrollable and does not transfer ownership on offset/
      .disabled/delayed-arm/unmount-remount. Home list kept
      ownership over Now Playing (ring.hasFocus=no after
      swipe) and Settings (Crown after swipe did not
      scroll); Home-after-return passed because Home never
      lost it. Prior gate launched directly on settings/
      nowplaying mock screens — never the swipe entry state.
      Fix: single @FocusState CrownTarget enum at pager
      level; Music/Podcasts/Settings lists + volume ring
      .focused(equals:); RootView assigns on every page/
      section change (+ settle re-claim); crown.focus_changed
      telemetry. Proof required in sim, NO tap:
      testCrownFocusAfterSwipeToNowPlayingNoTap (ring
      hasFocus=yes), testCrownScrollsSettingsAfterSwipeNoTap,
      testCrownScrollsHomeAfterReturnFromNowPlaying.
      Native indicator ON Music/Podcasts/Settings, none on
      Now Playing, no pink custom bar. System-volume move
      itself remains sim-inert; wrist confirm required.
- [ ] Build 25: playlist header Play + Shuffle side by
      side (Play = ordered from top, shuffle off; Shuffle =
      shuffle on, random opener); row tap keeps mode.
      testPlaylistPlayAndShuffleButtons +
      testPlaylistPlayButtonOrdered. Playlist song rows and
      podcast show episode rows compact like Recent
      episodes (footnote-bold title, 2 lines, 32pt art).
- [ ] Focus path: refocus timer while Now Playing active,
      resignFocus when inactive, no tap overlay over ring
      (build 20 root causes), focus_attempt telemetry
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
