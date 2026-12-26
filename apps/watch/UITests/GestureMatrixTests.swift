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
        let y = row.frame.midY / app.windows.firstMatch.frame.height
        drag(from: CGVector(dx: 0.72, dy: y),
             to: CGVector(dx: 0.22, dy: y))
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
        let row = element(containing: "Firelight Over the Bay")
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        let y = row.frame.midY / app.windows.firstMatch.frame.height
        drag(from: CGVector(dx: 0.72, dy: y),
             to: CGVector(dx: 0.22, dy: y))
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

    func testSettingsDiagnosticsReachable() {
        launch(screen: "settings-diag")
        sleep(1)
        attach("settings-diag")
        XCTAssertTrue(element(containing: "Telemetry")
            .waitForExistence(timeout: 5),
            "Diagnostics telemetry toggle not reachable")
    }
}
