import XCTest

/// UX functionality integration tests (build 17 gate).
///
/// These drive the REAL gesture stack in the watch simulator
/// with injected touches — tap, vertical drag scroll, row
/// swipe-left, edge swipe — against the DEBUG mock seed.
/// Build 16 shipped with Podcasts finger-scroll and row
/// swipe broken on-wrist because the only "proof" was static
/// screenshots + programmatic entry-point calls; no test ever
/// injected a gesture. Every ship must pass this suite via
/// scripts/ux-gate.sh (see AGENTS.md ship rule).
///
/// Assertions are on visible outcomes (element frames moving,
/// swipe actions appearing, Now Playing landing), never on
/// internal state alone.
final class GestureMatrixTests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    private func launch(screen: String) {
        app = XCUIApplication()
        app.launchArguments = ["--mock", "--mock-screen=\(screen)"]
        app.launch()
        // Mock seed renders synchronously; give SwiftUI a beat.
        _ = app.windows.firstMatch.waitForExistence(timeout: 10)
        sleep(2)
    }

    private func drag(from start: CGVector, to end: CGVector,
                      duration: TimeInterval = 0.45) {
        let window = app.windows.firstMatch
        let a = window.coordinate(withNormalizedOffset: start)
        let b = window.coordinate(withNormalizedOffset: end)
        a.press(forDuration: 0.08, thenDragTo: b,
                withVelocity: .default,
                thenHoldForDuration: 0.05)
        _ = duration
        sleep(1)
    }

    /// Slow drag for row swipe-actions: the fast press-drag
    /// can land as tap+page instead of a reveal.
    private func slowDrag(from start: CGVector, to end: CGVector) {
        let window = app.windows.firstMatch
        let a = window.coordinate(withNormalizedOffset: start)
        let b = window.coordinate(withNormalizedOffset: end)
        a.press(forDuration: 0.25, thenDragTo: b,
                withVelocity: .slow,
                thenHoldForDuration: 0.25)
        sleep(1)
    }

    private func attach(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let att = XCTAttachment(screenshot: shot)
        att.name = name
        att.lifetime = .keepAlways
        add(att)
    }

    private func element(containing text: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", text))
            .firstMatch
    }

    // MARK: Podcasts home

    /// Vertical finger drag on Podcasts home must scroll the
    /// list (parity with Music). Build 16: broken on-wrist.
    func testPodcastsVerticalDragScrolls() {
        launch(screen: "podcasts")
        let recent = element(containing: "Recent Episodes")
        XCTAssertTrue(recent.waitForExistence(timeout: 5),
                      "Podcasts home did not render")
        let beforeY = recent.frame.minY
        attach("podcasts-before-scroll")
        // Drag starting on a Recent Episode row (the exact
        // surface that was broken), upward.
        drag(from: CGVector(dx: 0.5, dy: 0.72),
             to: CGVector(dx: 0.5, dy: 0.28))
        attach("podcasts-after-scroll")
        let shows = element(containing: "Shows")
        let moved = !recent.exists
            || recent.frame.minY < beforeY - 30
            || shows.exists
        XCTAssertTrue(moved,
                      "Podcasts list did not scroll by finger drag "
                      + "(Recent header y \(beforeY) -> "
                      + "\(recent.exists ? recent.frame.minY : -1))")
    }

    /// Row swipe-left on a Recent Episode must reveal
    /// Download + Mark (and no Play action).
    func testRecentRowSwipeRevealsDownloadAndMark() {
        launch(screen: "podcasts")
        // Pick a Recent row that is fully on screen (the first
        // starts half under the bottom page indicator).
        drag(from: CGVector(dx: 0.5, dy: 0.62),
             to: CGVector(dx: 0.5, dy: 0.42))
        let window = app.windows.firstMatch
        var row: XCUIElement?
        var rowTitle = ""
        for title in ["AI Agents Get a Corner Office",
                      "Costco: The Membership Machine",
                      "The Year in Tech"] {
            let el = element(containing: title)
            if el.exists, el.frame.minY > 30,
               el.frame.maxY < window.frame.height - 16 {
                row = el
                rowTitle = title
                break
            }
        }
        let target = try! XCTUnwrap(row, "No on-screen Recent row")
        attach("podcasts-before-row-swipe")
        let y = target.frame.midY / window.frame.height
        slowDrag(from: CGVector(dx: 0.82, dy: y),
                 to: CGVector(dx: 0.12, dy: y))
        sleep(1)
        attach("podcasts-row-swipe")
        let download = app.buttons["Download"]
        let mark = app.buttons["Mark played"]
        XCTAssertTrue(download.waitForExistence(timeout: 3),
                      "Download swipe action did not reveal")
        XCTAssertTrue(mark.exists,
                      "Mark swipe action did not reveal")
        XCTAssertFalse(app.buttons["Play"].exists
                       && app.buttons["Play"].isHittable,
                       "Play swipe action must not exist")
        // Mark actually takes effect: tap it, re-swipe, the
        // action flips to Mark unplayed.
        // Coordinate tap at the visual Mark circle position:
        // accessibility frames for revealed swipe actions are
        // inconsistent (sometimes offset by the row width),
        // and element.tap() fails scrolling them visible.
        // Two icon actions: Mark center ~0.47 width, Download
        // ~0.82 width, at the row's vertical center.
        // Retry the coordinate tap: a single tap at 0.47
        // intermittently misses in the full suite (build 18
        // gate: failed twice in-suite, passed alone). Success
        // = swipe actions dismiss after Mark.
        for dx in [0.47, 0.42, 0.52] {
            app.windows.firstMatch.coordinate(
                withNormalizedOffset: CGVector(dx: dx, dy: y))
                .tap()
            sleep(1)
            if !app.buttons["Download"].exists { break }
        }
        // List can shift after Mark; re-query the same row
        // by title and swipe its current frame.
        for _ in 0..<3 {
            let again = app.buttons.matching(
                NSPredicate(format: "label CONTAINS %@", rowTitle))
                .firstMatch
            guard again.exists else { break }
            let y2 = again.frame.midY / window.frame.height
            slowDrag(from: CGVector(dx: 0.82, dy: y2),
                     to: CGVector(dx: 0.12, dy: y2))
            sleep(1)
            if app.buttons["Mark unplayed"].exists { break }
            if app.buttons["Download"].exists { break }
        }
        attach("podcasts-row-swipe-remark")
        XCTAssertTrue(app.buttons["Mark unplayed"]
            .waitForExistence(timeout: 3),
            "Mark played did not take effect")
        attach("podcasts-row-swipe-marked")
    }

    /// Plain row tap plays and lands on Now Playing.
    func testRecentRowTapPlays() {
        launch(screen: "podcasts")
        let row = element(containing: "AI Agents Get a Corner Office")
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
        sleep(2)
        attach("podcasts-rowtap-nowplaying")
        XCTAssertTrue(element(containing: "AI Agents Get a Corner")
            .waitForExistence(timeout: 5),
            "Row tap did not land on Now Playing")
        XCTAssertTrue(app.buttons["Pause"].exists
                      || app.buttons["Play"].exists,
                      "Now Playing transport missing after row tap")
    }

    /// Edge-origin swipe pages: left edge swipe-right ->
    /// Now Playing; right edge swipe-left -> Settings.
    func testEdgeSwipesPage() {
        launch(screen: "podcasts")
        XCTAssertTrue(element(containing: "Recent Episodes")
            .waitForExistence(timeout: 5))
        drag(from: CGVector(dx: 0.03, dy: 0.5),
             to: CGVector(dx: 0.85, dy: 0.5))
        attach("edge-swipe-nowplaying")
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 3)
                      || app.buttons["Play"].exists,
                      "Left-edge swipe did not page to Now Playing")
        // Return home: swipe left.
        drag(from: CGVector(dx: 0.8, dy: 0.5),
             to: CGVector(dx: 0.15, dy: 0.5))
        sleep(1)
        drag(from: CGVector(dx: 0.97, dy: 0.5),
             to: CGVector(dx: 0.15, dy: 0.5))
        attach("edge-swipe-settings")
        XCTAssertTrue(element(containing: "Settings")
            .waitForExistence(timeout: 3),
            "Right-edge swipe did not page to Settings")
    }

    /// Show detail episode rows: scroll + swipe actions.
    func testShowDetailScrollAndSwipe() {
        launch(screen: "show")
        let row = element(containing: "The Agents Are Coming")
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        let showRow = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@",
                        "The Agents Are Coming")).firstMatch
        NSLog("ROWHEIGHT show=%.1f", showRow.frame.height)
        XCTAssertLessThan(showRow.frame.height, 80,
                          "Show episode row not compact")
        attach("show-compact-rows")
        let y = row.frame.midY / app.windows.firstMatch.frame.height
        slowDrag(from: CGVector(dx: 0.82, dy: y),
                 to: CGVector(dx: 0.12, dy: y))
        attach("show-row-swipe")
        XCTAssertTrue(app.buttons["Download"]
            .waitForExistence(timeout: 3),
            "Show episode swipe actions did not reveal")
    }

    // MARK: Music

    func testMusicVerticalDragScrolls() {
        launch(screen: "music")
        XCTAssertTrue(element(containing: "All Songs")
            .waitForExistence(timeout: 5))
        drag(from: CGVector(dx: 0.5, dy: 0.75),
             to: CGVector(dx: 0.5, dy: 0.3))
        attach("music-after-scroll")
        // Playlists below the fold become reachable.
        XCTAssertTrue(element(containing: "Stage Mix").exists
                      || element(containing: "Evening Mix").exists,
                      "Music list did not scroll by finger drag")
    }

    func testPlaylistTrackTapAndSwipe() {
        launch(screen: "playlist")
        let row = element(containing: "Silver Morning Run")
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        let y = row.frame.midY / app.windows.firstMatch.frame.height
        slowDrag(from: CGVector(dx: 0.82, dy: y),
                 to: CGVector(dx: 0.12, dy: y))
        attach("playlist-row-swipe")
        let download = app.buttons["Download"]
        let remove = app.buttons["Remove download"]
        XCTAssertTrue(download.waitForExistence(timeout: 3)
                      || remove.exists,
                      "Track swipe action did not reveal")
        // Dismiss actions, tap row -> Now Playing.
        drag(from: CGVector(dx: 0.3, dy: y),
             to: CGVector(dx: 0.8, dy: y))
        row.tap()
        sleep(2)
        attach("playlist-rowtap-nowplaying")
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 3)
                      || app.buttons["Play"].exists,
                      "Track tap did not land on Now Playing")
    }

    /// Build 25: playlist header has Play AND Shuffle side
    /// by side; Shuffle tap starts shuffled playback (Now
    /// Playing shows Shuffle on). Song rows are compact
    /// like Recent episode rows (footnote title).
    func testPlaylistPlayAndShuffleButtons() {
        launch(screen: "playlist")
        let play = app.buttons["Play"]
        let shuffle = app.buttons["Shuffle play"]
        XCTAssertTrue(play.waitForExistence(timeout: 5),
                      "Playlist Play button missing")
        XCTAssertTrue(shuffle.exists,
                      "Playlist Shuffle button missing")
        XCTAssertGreaterThan(shuffle.frame.minX, play.frame.minX,
                             "Shuffle must sit beside Play")
        XCTAssertLessThan(abs(shuffle.frame.midY - play.frame.midY), 6,
                          "Play and Shuffle must share one row")
        let row = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@",
                        "Silver Morning Run")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        NSLog("ROWHEIGHT playlist=%.1f", row.frame.height)
        XCTAssertLessThan(row.frame.height, 72,
                          "Playlist song row not compact")
        attach("playlist-play-shuffle")
        shuffle.tap()
        sleep(2)
        attach("playlist-shuffle-nowplaying")
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 3)
                      || app.buttons["Play"].exists,
                      "Shuffle tap did not land on Now Playing")
        XCTAssertTrue(app.buttons["Shuffle on"]
                        .waitForExistence(timeout: 8),
                      "Shuffle tap did not turn shuffle on")
    }

    /// Build 25: Play tap starts ordered playback (shuffle
    /// off on Now Playing).
    func testPlaylistPlayButtonOrdered() {
        launch(screen: "playlist")
        let play = app.buttons["Play"]
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        play.tap()
        sleep(2)
        attach("playlist-play-nowplaying")
        XCTAssertTrue(element(containing: "Silver Morning Run")
            .waitForExistence(timeout: 5),
            "Play did not start at playlist top")
        XCTAssertTrue(app.buttons["Shuffle off"]
                        .waitForExistence(timeout: 8),
                      "Play tap did not turn shuffle off")
    }

    // MARK: Now Playing / Settings

    func testNowPlayingTransportTaps() {
        launch(screen: "nowplaying")
        let pause = app.buttons["Pause"]
        let play = app.buttons["Play"]
        XCTAssertTrue(pause.waitForExistence(timeout: 5)
                      || play.exists,
                      "Now Playing transport missing")
        if pause.exists {
            pause.tap()
            sleep(1)
            XCTAssertTrue(app.buttons["Play"]
                .waitForExistence(timeout: 3),
                "Pause tap did not flip to Play")
            app.buttons["Play"].tap()
            sleep(1)
            XCTAssertTrue(app.buttons["Pause"]
                .waitForExistence(timeout: 3),
                "Play tap did not flip to Pause")
        }
        attach("nowplaying-transport")
    }

    /// CORE (build 21): Crown on Now Playing moves the real
    /// system volume. XCUIDevice.rotateDigitalCrown injects
    /// Crown rotation in the simulator (Xcode 13+); the volume
    /// ring's accessibility label carries the true system %
    /// (outputVolume, polled 2x/s while Now Playing visible),
    /// so a label change after rotation proves the focused
    /// WKInterfaceVolumeControl received Crown input AND the
    /// system volume moved. Build 20 shipped this UNPROVEN
    /// and Crown was dead on-wrist — hard gate blocker.
    func testCrownOnNowPlayingMovesSystemVolume() {
        launch(screen: "nowplaying")
        let ring = element(containing: "Rotate Digital Crown")
        XCTAssertTrue(ring.waitForExistence(timeout: 5),
                      "System volume ring missing on Now Playing")
        // Let the refocus timer (0.35s + 0.7s) arm Crown focus.
        sleep(2)
        func percent() -> Int? {
            let label = ring.label
            // "System volume NN percent. Rotate Digital Crown..."
            let parts = label.split(separator: " ")
            guard parts.count > 2 else { return nil }
            return Int(parts[2])
        }
        let before = percent()
        attach("crown-volume-before")
        NSLog("CROWNTEST before=%@ label=%@",
              before.map(String.init) ?? "nil", ring.label)
        // Down first (before may be 100), then up past start.
        XCUIDevice.shared.rotateDigitalCrown(
            delta: -2.0, velocity: .fast)
        sleep(2)
        let afterDown = percent()
        attach("crown-volume-after-down")
        NSLog("CROWNTEST afterDown=%@ label=%@",
              afterDown.map(String.init) ?? "nil", ring.label)
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 2.0, velocity: .fast)
        sleep(2)
        let afterUp = percent()
        attach("crown-volume-after-up")
        NSLog("CROWNTEST afterUp=%@ label=%@",
              afterUp.map(String.init) ?? "nil", ring.label)
        let values = [before, afterDown, afterUp].compactMap { $0 }
        XCTAssertEqual(values.count, 3,
                       "Could not parse system % from ring label")
        XCTAssertTrue(
            Set(values).count > 1,
            "Crown rotation did not move system volume: "
            + "before=\(values[0]) down=\(values[1]) up=\(values[2])")
        if let b = before, let d = afterDown, b > 0 {
            XCTAssertLessThan(d, b,
                              "Crown down did not lower system %")
        }
        if let d = afterDown, let u = afterUp, d < 100 {
            XCTAssertGreaterThan(u, d,
                                 "Crown up did not raise system %")
        }
    }

    /// Crown input reaches the app at all (distinguishes
    /// "simulator Crown inert" from "volume control inert"):
    /// Crown on Settings scrolls rows via digitalCrownRotation.
    func testCrownScrollsSettings() {
        launch(screen: "settings")
        sleep(2)
        attach("crown-settings-before")
        let diagBefore = element(containing: "Diagnostics").exists
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 8.0, velocity: .fast)
        sleep(2)
        attach("crown-settings-after")
        // Diagnostics section header is not in the
        // accessibility tree and Crown delta 8 scrolls past
        // it to the bottom (build 21 screenshots: Pairing /
        // Unpair visible). Assert the bottom row instead.
        let diagAfter = element(containing: "Unpair watch")
        NSLog("CROWNTEST settings diagBefore=%@ unpairAfter=%@",
              diagBefore ? "yes" : "no",
              diagAfter.exists ? "yes" : "no")
        XCTAssertTrue(diagAfter.waitForExistence(timeout: 3),
                      "Crown rotation did not scroll Settings "
                      + "to bottom (Unpair)")
    }

    /// Diagnostic variant: Crown in the volume sheet (big
    /// system control, isActive always true) and after
    /// tapping the ring on Now Playing (tap = select).
    func testCrownInVolumeSheetMovesSystemVolume() {
        // Via long-press from Now Playing, NOT the
        // nowvolumesheet mock screen: that seed pins the
        // displayed % (seedMockVolume) so it cannot move.
        launch(screen: "nowplaying")
        let ring = element(containing: "Rotate Digital Crown")
        XCTAssertTrue(ring.waitForExistence(timeout: 5))
        ring.press(forDuration: 1.0)
        sleep(2)
        func sheetPercent() -> Int? {
            // Sheet shows "NN%" big text.
            let el = app.staticTexts.matching(
                NSPredicate(format: "label MATCHES %@",
                            "[0-9]+%")).firstMatch
            guard el.exists else { return nil }
            return Int(el.label.dropLast())
        }
        let before = sheetPercent()
        NSLog("CROWNTEST sheet before=%@",
              before.map(String.init) ?? "nil")
        XCUIDevice.shared.rotateDigitalCrown(
            delta: -2.0, velocity: .fast)
        sleep(2)
        let after = sheetPercent()
        attach("crown-sheet-after")
        NSLog("CROWNTEST sheet afterDown=%@",
              after.map(String.init) ?? "nil")
        XCTAssertNotNil(before)
        XCTAssertNotNil(after)
        XCTAssertNotEqual(before, after,
                          "Crown in volume sheet did not move "
                          + "system % (\(before ?? -1) -> "
                          + "\(after ?? -1))")
    }

    /// Diagnostic: tap-to-select first, then Crown. Apple
    /// docs: "After selecting the volume control, the user
    /// can increase or decrease the audio's volume using the
    /// crown." If this passes while the no-tap test fails,
    /// focus() alone is not selecting the control.
    func testCrownAfterTappingRingMovesSystemVolume() {
        launch(screen: "nowplaying")
        let ring = element(containing: "Rotate Digital Crown")
        XCTAssertTrue(ring.waitForExistence(timeout: 5))
        sleep(2)
        func percent() -> Int? {
            let parts = ring.label.split(separator: " ")
            guard parts.count > 2 else { return nil }
            return Int(parts[2])
        }
        let before = percent()
        ring.tap()
        sleep(2)
        // Slow single revolution (AutoMobile spike: tap to
        // focus first; fast multi-turn can be dropped).
        XCUIDevice.shared.rotateDigitalCrown(
            delta: -1.0, velocity: .slow)
        sleep(2)
        let after = percent()
        attach("crown-tap-ring-after")
        NSLog("CROWNTEST tapRing before=%@ afterDown=%@",
              before.map(String.init) ?? "nil",
              after.map(String.init) ?? "nil")
        XCTAssertNotNil(before)
        XCTAssertNotNil(after)
        XCTAssertNotEqual(before, after,
                          "Crown after tapping ring did not "
                          + "move system %")
    }

    /// Diagnostic: Crown reaches a minimal focused
    /// digitalCrownRotation with no pager mounted.
    func testCrownProbeMoves() {
        launch(screen: "crownprobe")
        let label = element(containing: "CrownProbe value")
        XCTAssertTrue(label.waitForExistence(timeout: 5))
        sleep(1)
        label.tap()
        sleep(1)
        let before = label.label
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 1.0, velocity: .fast)
        sleep(2)
        attach("crown-probe-after")
        NSLog("CROWNTEST probe before=%@ after=%@",
              before, label.label)
        XCTAssertNotEqual(before, label.label,
                          "Crown probe value did not move")
    }

    // No volprobe/npprobe tests in suite: Dec 26 2026 both
    // proved simulator system volume inert (60->60 with
    // real playback, volume control alone and system
    // NowPlayingView), while Crown input reaches the app
    // (testCrownProbeMoves 0->69, Settings scrolls).
    // Probe views remain DEBUG-only for wrist/sim retest.
    func testCrownScrollsSettingsProbe() {
        launch(screen: "settingsprobe")
        sleep(2)
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 8.0, velocity: .fast)
        sleep(2)
        attach("crown-settings-probe-after")
        let diag = element(containing: "Unpair watch")
        NSLog("CROWNTEST settingsprobe unpair=%@",
              diag.exists ? "yes" : "no")
        XCTAssertTrue(diag.waitForExistence(timeout: 3),
                      "Crown did not scroll Settings alone")
    }

    /// Build 22 escaped defect (owner Dec 27): first swipe
    /// Home -> Now Playing left Crown focus on Home's scroll
    /// view (right-edge scroll bar); volume needed a tap.
    /// Build 22 fix (unmount non-settled pages) REGRESSED
    /// on-wrist Dec 27: Crown dead in Settings AND Now
    /// Playing (remounted pages never reclaim Crown focus).
    /// Build 23: all pages stay mounted, volume focus arms
    /// after swipe settles, native indicators restored on
    /// Music/Podcasts/Settings. Assert Crown rotation does
    /// not page/scroll back, ring present.
    func testCrownFocusAfterSwipeToNowPlayingNoTap() {
        launch(screen: "podcasts")
        XCTAssertTrue(element(containing: "Recent Episodes")
            .waitForExistence(timeout: 5))
        drag(from: CGVector(dx: 0.03, dy: 0.5),
             to: CGVector(dx: 0.85, dy: 0.5))
        sleep(2)
        let ring = element(containing: "Rotate Digital Crown")
        XCTAssertTrue(ring.waitForExistence(timeout: 5),
                      "Volume ring missing after swipe")
        NSLog("CROWNTEST swipeFocus ringHasFocus=%@ label=%@",
              ring.hasFocus ? "yes" : "no", ring.label)
        attach("crown-swipe-focus-before")
        XCUIDevice.shared.rotateDigitalCrown(
            delta: -2.0, velocity: .fast)
        sleep(2)
        attach("crown-swipe-focus-after")
        NSLog("CROWNTEST swipeFocusAfter ringHasFocus=%@ label=%@",
              ring.hasFocus ? "yes" : "no", ring.label)
        XCTAssertTrue(app.buttons["Pause"].exists
                      || app.buttons["Play"].exists,
                      "Crown left Now Playing (scroll focus stole it)")
        // NOTE: XCUI hasFocus reflects nothing on watchOS
        // here (diagnostic dump Dec 27: no element reports
        // hasFocus even where Crown demonstrably scrolls
        // Settings). Ownership proof is behavioral, in
        // testCrownOnNowPlayingDoesNotScrollHome below.
    }

    /// Build 24 ownership proof for Now Playing: Crown
    /// rotation there must NOT scroll/page the mounted Home
    /// list behind it. Before the fix Home kept Crown
    /// ownership over Now Playing (scroll bar bleed, tap
    /// required for volume); rotating Crown on Now Playing
    /// scrolled/paged Home. System volume itself is inert
    /// in sim, so "Home untouched" + Settings/Home swipe
    /// tests are the sim-provable half; volume move is the
    /// wrist check.
    func testCrownOnNowPlayingDoesNotScrollHome() {
        launch(screen: "podcasts")
        let recent = element(containing: "Recent Episodes")
        XCTAssertTrue(recent.waitForExistence(timeout: 5))
        let recentY = recent.frame.minY
        drag(from: CGVector(dx: 0.03, dy: 0.5),
             to: CGVector(dx: 0.85, dy: 0.5))
        sleep(2)
        XCTAssertTrue(app.buttons["Pause"].exists
                      || app.buttons["Play"].exists,
                      "Swipe did not page to Now Playing")
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 8.0, velocity: .fast)
        sleep(2)
        attach("crown-nowplaying-rotate")
        drag(from: CGVector(dx: 0.8, dy: 0.5),
             to: CGVector(dx: 0.15, dy: 0.5))
        sleep(2)
        attach("crown-nowplaying-home-after")
        let recentAfter = element(containing: "Recent Episodes")
        let music = element(containing: "All Songs")
        NSLog("CROWNTEST npRotate recentY=%@ after=%@ music=%@",
              "\(recentY)",
              recentAfter.exists ? "\(recentAfter.frame.minY)" : "gone",
              music.exists ? "yes" : "no")
        XCTAssertTrue(recentAfter.exists,
                      "Crown on Now Playing paged Home to Music "
                      + "(Home kept Crown ownership)")
        XCTAssertEqual(recentAfter.frame.minY, recentY,
                       accuracy: 6,
                       "Crown on Now Playing scrolled Home list "
                       + "(Home kept Crown ownership)")
    }

    /// Build 24 (owner Dec 27, build 23): swipe Home ->
    /// Settings, Crown must scroll Settings by default, no
    /// tap. Prior gate launched directly on the settings
    /// mock screen, which never reproduced the swipe entry
    /// state (Home list kept Crown ownership).
    func testCrownScrollsSettingsAfterSwipeNoTap() {
        launch(screen: "podcasts")
        XCTAssertTrue(element(containing: "Recent Episodes")
            .waitForExistence(timeout: 5))
        drag(from: CGVector(dx: 0.97, dy: 0.5),
             to: CGVector(dx: 0.15, dy: 0.5))
        sleep(2)
        XCTAssertTrue(element(containing: "Settings")
            .waitForExistence(timeout: 3),
            "Swipe did not page to Settings")
        attach("crown-settings-swipe-before")
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 8.0, velocity: .fast)
        sleep(2)
        attach("crown-settings-swipe-after")
        let unpair = element(containing: "Unpair watch")
        NSLog("CROWNTEST settingsSwipe unpair=%@",
              unpair.exists ? "yes" : "no")
        XCTAssertTrue(unpair.waitForExistence(timeout: 3),
                      "Crown did not scroll Settings after "
                      + "swipe (no tap)")
    }

    /// Build 24: Crown focus must RETURN to Home after
    /// paging back from Now Playing / Settings (focus enum
    /// is a single source of truth, not a one-way steal).
    func testCrownScrollsHomeAfterReturnFromNowPlaying() {
        launch(screen: "podcasts")
        XCTAssertTrue(element(containing: "Recent Episodes")
            .waitForExistence(timeout: 5))
        drag(from: CGVector(dx: 0.03, dy: 0.5),
             to: CGVector(dx: 0.85, dy: 0.5))
        sleep(2)
        XCTAssertTrue(app.buttons["Pause"].exists
                      || app.buttons["Play"].exists,
                      "Swipe did not page to Now Playing")
        drag(from: CGVector(dx: 0.8, dy: 0.5),
             to: CGVector(dx: 0.15, dy: 0.5))
        sleep(2)
        attach("crown-home-return-before")
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 8.0, velocity: .fast)
        sleep(2)
        attach("crown-home-return-after")
        // Crown at the bottom boundary of Podcasts pages to
        // Music in the vertical TabView, or scrolls to Shows;
        // either proves Home owns Crown again. Still being on
        // an unscrolled Podcasts top proves it does not.
        let shows = element(containing: "Shows")
        let music = element(containing: "All Songs")
        NSLog("CROWNTEST homeReturn shows=%@ music=%@",
              shows.exists ? "yes" : "no",
              music.exists ? "yes" : "no")
        XCTAssertTrue(shows.exists || music.exists,
                      "Crown did not scroll/page Home after "
                      + "returning from Now Playing")
    }

    /// Diagnostic (build 24): which element actually has
    /// Crown focus after each swipe? Logs every focused
    /// element label; assertions live in the swipe tests.
    func testCrownFocusDiagnosticDump() {
        launch(screen: "podcasts")
        XCTAssertTrue(element(containing: "Recent Episodes")
            .waitForExistence(timeout: 5))
        func dump(_ stage: String) {
            let all = app.descendants(matching: .any)
                .allElementsBoundByIndex
            let focused = all.filter { $0.hasFocus }
                .map { "[\($0.elementType.rawValue)] \($0.label)" }
            NSLog("CROWNTEST dump %@ focused=%@",
                  stage, focused.joined(separator: " | "))
        }
        dump("home")
        attach("diag-home")
        drag(from: CGVector(dx: 0.03, dy: 0.5),
             to: CGVector(dx: 0.85, dy: 0.5))
        sleep(2)
        dump("nowplaying")
        attach("diag-nowplaying")
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 2.0, velocity: .fast)
        sleep(1)
        attach("diag-nowplaying-after-crown")
        drag(from: CGVector(dx: 0.8, dy: 0.5),
             to: CGVector(dx: 0.15, dy: 0.5))
        sleep(2)
        dump("home-again")
        drag(from: CGVector(dx: 0.97, dy: 0.5),
             to: CGVector(dx: 0.15, dy: 0.5))
        sleep(2)
        dump("settings")
        attach("diag-settings")
        XCUIDevice.shared.rotateDigitalCrown(
            delta: 2.0, velocity: .fast)
        sleep(1)
        attach("diag-settings-after-crown")
    }

    func testSettingsDiagnosticsReachable() {
        launch(screen: "settings-diag")
        sleep(1)
        attach("settings-diag")
        XCTAssertTrue(element(containing: "Telemetry")
            .waitForExistence(timeout: 5),
            "Diagnostics telemetry toggle not reachable")
    }
}
