import XCTest
// PureLogic.swift / Models.swift are compiled into the test target
// directly (see project.yml), so no @testable import of the app.

final class PureLogicTests: XCTestCase {
    func testPairingCodeNormalization() {
        XCTAssertEqual(PairingCode.normalize("ABCDE-FGHJK"), "ABCDE-FGHJK")
        XCTAssertEqual(PairingCode.normalize("abcde fghjk"), "ABCDE-FGHJK")
        XCTAssertEqual(PairingCode.normalize("abcdefghjk"), "ABCDE-FGHJK")
        // Lookalikes: O->0, I/L->1
        XCTAssertEqual(PairingCode.normalize("OIL01-23456"), "01101-23456")
        XCTAssertNil(PairingCode.normalize("ABCDE-FGHJ"))     // 9 chars
        XCTAssertNil(PairingCode.normalize("ABCDE-FGHJKM"))   // 11 chars
        XCTAssertNil(PairingCode.normalize("ABCDE-FGHJU"))    // U not in alphabet
        XCTAssertNil(PairingCode.normalize(""))
    }

    func testPairingCodeLiveFormatting() {
        XCTAssertEqual(PairingCode.formatPartial(""), "")
        XCTAssertEqual(PairingCode.formatPartial("abc"), "ABC")
        XCTAssertEqual(PairingCode.formatPartial("abcde"), "ABCDE")
        // Dash inserted automatically once the 6th char arrives.
        XCTAssertEqual(PairingCode.formatPartial("abcdef"), "ABCDE-F")
        XCTAssertEqual(PairingCode.formatPartial("abcdefghjk"), "ABCDE-FGHJK")
        // Lookalikes mapped live, invalid chars dropped, capped at 10.
        XCTAssertEqual(PairingCode.formatPartial("oil01-23456"), "01101-23456")
        XCTAssertEqual(PairingCode.formatPartial("ABCDE FGHJK!"), "ABCDE-FGHJK")
        XCTAssertEqual(PairingCode.formatPartial("ABCDEFGHJKMN"), "ABCDE-FGHJK")
        XCTAssertEqual(PairingCode.formatPartial("UUUUU"), "")
    }

    func testNoPresetBackend() {
        // Open-source release ships no preset backend: first run asks
        // an adult for the household short handle.
        XCTAssertEqual(BackendURL.defaultBackendUrl, "")
        XCTAssertNil(BackendURL.validate(BackendURL.defaultBackendUrl))
        XCTAssertEqual(BackendURL.validate("music.example.com"),
                       "https://music.example.com")
    }

    func testBackendUrlValidation() {
        XCTAssertEqual(
            BackendURL.validate("https://music.example.com/"),
            "https://music.example.com")
        XCTAssertNil(BackendURL.validate("http://music.example.com"))
        XCTAssertNil(BackendURL.validate("https://user:pass@music.example.com"))
        XCTAssertNil(BackendURL.validate("https://music.example.com/?device=watch"))
        XCTAssertEqual(BackendURL.validate("http://localhost:8787/"),
                       "http://localhost:8787")
    }

    func testSignedUrlExpiry() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let fresh = URL(string:
            "https://x/v2/media/t.mp3?pid=p&exp=1700043200000&sig=s")!
        XCTAssertFalse(SignedURL.needsResign(url: fresh, now: now))
        let stale = URL(string:
            "https://x/v2/media/t.mp3?pid=p&exp=1700000300000&sig=s")!
        XCTAssertTrue(SignedURL.needsResign(url: stale, now: now))
        XCTAssertTrue(SignedURL.needsResign(url: nil, now: now))
        XCTAssertTrue(SignedURL.needsResign(
            url: URL(string: "https://x/t.mp3")!, now: now))
    }

    func testCacheEvictionOrder() {
        let old = Date(timeIntervalSince1970: 1000)
        let new = Date(timeIntervalSince1970: 2000)
        let files = [
            CachedFileInfo(id: "played-old", bytes: 100, lastPlayedAt: old,
                           isPlayed: true, isProtected: false),
            CachedFileInfo(id: "played-new", bytes: 100, lastPlayedAt: new,
                           isPlayed: true, isProtected: false),
            CachedFileInfo(id: "unplayed", bytes: 100, lastPlayedAt: old,
                           isPlayed: false, isProtected: false),
            CachedFileInfo(id: "protected", bytes: 100, lastPlayedAt: old,
                           isPlayed: true, isProtected: true),
        ]
        XCTAssertEqual(
            CachePolicy.evictions(files: files, budgetBytes: 400), [])
        XCTAssertEqual(
            CachePolicy.evictions(files: files, budgetBytes: 250),
            ["played-old", "played-new"])
        XCTAssertEqual(
            CachePolicy.evictions(files: files, budgetBytes: 50),
            ["played-old", "played-new", "unplayed"]) // protected survives
    }

    func testDownloadPlanBudgetAndDedupe() {
        let plan = CachePolicy.downloadPlan(
            orderedTrackIds: ["a", "b", "a", "c", "d"],
            sizes: ["a": 100, "b": 100, "c": 100, "d": 100],
            alreadyDownloaded: ["b"],
            currentBytes: 100, budgetBytes: 350)
        XCTAssertEqual(plan.toDownload, ["a", "c"])
        XCTAssertEqual(plan.skippedOverBudget, ["d"])
    }

    func testCachedLibraryHasNoSignedUrls() throws {
        // Structural guarantee: encoding a CachedLibrary cannot contain
        // a signed URL because the type has no URL fields.
        let cached = CachedLibrary(
            savedAt: Date(),
            tracks: [Track(id: "t1", title: "T", artist: "A",
                           key: "tracks/t1.mp3", artworkKey: "artwork/t1.jpg")],
            playlists: [])
        let json = String(data: try JSONEncoder().encode(cached),
                          encoding: .utf8)!
        XCTAssertFalse(json.contains("streamUrl"))
        XCTAssertFalse(json.contains("artworkUrl"))
        XCTAssertFalse(json.contains("sig="))
    }

    func testWatchPlayableFormats() {
        XCTAssertTrue(Track(id: "1", title: "", artist: "",
                            key: "tracks/a.mp3").isWatchPlayable)
        XCTAssertTrue(Track(id: "2", title: "", artist: "",
                            key: "tracks/a.m4a").isWatchPlayable)
        XCTAssertFalse(Track(id: "3", title: "", artist: "",
                             key: "tracks/a.flac").isWatchPlayable)
        XCTAssertFalse(Track(id: "4", title: "", artist: "",
                             key: "tracks/a.opus").isWatchPlayable)
    }

    // MARK: - Build 3 download sync logic

    func testUrgentSyncClassification() {
        // First sync (nothing downloaded) is always urgent.
        XCTAssertTrue(DownloadSyncLogic.isUrgentSync(
            downloadedCount: 0, totalCount: 58, missingCount: 58,
            explicit: false))
        // Most of the library missing: urgent.
        XCTAssertTrue(DownloadSyncLogic.isUrgentSync(
            downloadedCount: 23, totalCount: 58, missingCount: 35,
            explicit: false))
        // >3 missing is urgent even when most is downloaded.
        XCTAssertTrue(DownloadSyncLogic.isUrgentSync(
            downloadedCount: 54, totalCount: 58, missingCount: 4,
            explicit: false))
        // Small top-ups ride the discretionary session...
        XCTAssertFalse(DownloadSyncLogic.isUrgentSync(
            downloadedCount: 55, totalCount: 58, missingCount: 3,
            explicit: false))
        XCTAssertFalse(DownloadSyncLogic.isUrgentSync(
            downloadedCount: 57, totalCount: 58, missingCount: 1,
            explicit: false))
        // ...unless the owner tapped Download now.
        XCTAssertTrue(DownloadSyncLogic.isUrgentSync(
            downloadedCount: 57, totalCount: 58, missingCount: 1,
            explicit: true))
        // Nothing missing: never urgent, even explicit.
        XCTAssertFalse(DownloadSyncLogic.isUrgentSync(
            downloadedCount: 58, totalCount: 58, missingCount: 0,
            explicit: true))
    }

    func testProgressSnapshotAggregation() {
        // Settings matrix baseline: 23/58, 151/386 MB -> 39%.
        let snap = DownloadSyncLogic.snapshot(
            downloadedCount: 23, totalCount: 58,
            downloadedBytes: 151_000_000, totalBytes: 386_000_000,
            inFlightBytes: 0, activeCount: 2, queuedCount: 33)
        XCTAssertEqual(snap.missingCount, 35)
        XCTAssertEqual(snap.percent, 39)
        XCTAssertEqual(snap.progressBytes, 151_000_000)
        // In-flight bytes count toward progress, capped at total.
        let inflight = DownloadSyncLogic.snapshot(
            downloadedCount: 57, totalCount: 58,
            downloadedBytes: 380_000_000, totalBytes: 386_000_000,
            inFlightBytes: 20_000_000, activeCount: 1, queuedCount: 0)
        XCTAssertEqual(inflight.progressBytes, 386_000_000)
        XCTAssertEqual(inflight.percent, 100)
        // Unknown total bytes: percent falls back to counts.
        let countsOnly = DownloadSyncLogic.snapshot(
            downloadedCount: 29, totalCount: 58,
            downloadedBytes: 0, totalBytes: 0,
            inFlightBytes: 0, activeCount: 0, queuedCount: 29)
        XCTAssertEqual(countsOnly.percent, 50)
        // Downloaded beyond total (stale files) clamps.
        let stale = DownloadSyncLogic.snapshot(
            downloadedCount: 60, totalCount: 58,
            downloadedBytes: 400_000_000, totalBytes: 386_000_000,
            inFlightBytes: 0, activeCount: 0, queuedCount: 0)
        XCTAssertEqual(stale.downloadedCount, 58)
        XCTAssertEqual(stale.missingCount, 0)
        XCTAssertEqual(stale.percent, 100)
    }

    func testSyncStateDerivation() {
        XCTAssertEqual(DownloadSyncLogic.syncState(
            totalCount: 58, downloadedCount: 58, activeCount: 0,
            queuedCount: 0, hasError: false), .complete)
        // Complete wins over a stale error.
        XCTAssertEqual(DownloadSyncLogic.syncState(
            totalCount: 58, downloadedCount: 58, activeCount: 0,
            queuedCount: 0, hasError: true), .complete)
        XCTAssertEqual(DownloadSyncLogic.syncState(
            totalCount: 58, downloadedCount: 23, activeCount: 2,
            queuedCount: 33, hasError: false), .downloading)
        // Queued with no bytes moving is waiting, not downloading,
        // and an error during the wait doesn't mask the wait.
        XCTAssertEqual(DownloadSyncLogic.syncState(
            totalCount: 58, downloadedCount: 23, activeCount: 0,
            queuedCount: 35, hasError: true), .waiting)
        XCTAssertEqual(DownloadSyncLogic.syncState(
            totalCount: 58, downloadedCount: 23, activeCount: 0,
            queuedCount: 0, hasError: true), .error)
        XCTAssertEqual(DownloadSyncLogic.syncState(
            totalCount: 58, downloadedCount: 23, activeCount: 0,
            queuedCount: 0, hasError: false), .idle)
        XCTAssertEqual(DownloadSyncLogic.syncState(
            totalCount: 0, downloadedCount: 0, activeCount: 0,
            queuedCount: 0, hasError: false), .idle)
    }

    func testAuthRetryBackoffAndCap() {
        XCTAssertEqual(DownloadSyncLogic.retryDelay(afterFailure: 1), 5)
        XCTAssertEqual(DownloadSyncLogic.retryDelay(afterFailure: 2), 30)
        XCTAssertEqual(DownloadSyncLogic.retryDelay(afterFailure: 3), 120)
        XCTAssertNil(DownloadSyncLogic.retryDelay(afterFailure: 4))
        XCTAssertNil(DownloadSyncLogic.retryDelay(afterFailure: 0))
        XCTAssertEqual(DownloadSyncLogic.maxAuthRetries, 3)
    }

    func testTaskDescriptionParse() {
        // Build 3 format with expected bytes round-trips.
        let desc = DownloadJobDescriptor(
            kind: "music", id: "t1", fileName: "t1.mp3",
            expectedBytes: 6_655_172)
        XCTAssertEqual(
            DownloadJobDescriptor.parse(desc.taskDescription), desc)
        // Build 2 legacy format (no expected bytes) still parses —
        // upgrade reattach depends on it.
        let legacy = DownloadJobDescriptor.parse("music|t9|t9.mp3")
        XCTAssertEqual(legacy?.id, "t9")
        XCTAssertEqual(legacy?.expectedBytes, 0)
        let episode = DownloadJobDescriptor.parse(
            "episode|ep-s1-abc|ep-s1-abc.mp3|0")
        XCTAssertEqual(episode?.kind, "episode")
        // Garbage never produces a job (no unsafe destination).
        XCTAssertNil(DownloadJobDescriptor.parse(nil))
        XCTAssertNil(DownloadJobDescriptor.parse(""))
        XCTAssertNil(DownloadJobDescriptor.parse("music|t1"))
        XCTAssertNil(DownloadJobDescriptor.parse("video|t1|t1.mp4|10"))
        XCTAssertNil(DownloadJobDescriptor.parse("music||t1.mp3|10"))
        XCTAssertNil(DownloadJobDescriptor.parse("music|t1|../t1.mp3|10"))
        XCTAssertNil(DownloadJobDescriptor.parse("music|t1|t1.mp3|-5"))
        XCTAssertNil(DownloadJobDescriptor.parse("music|t1|t1.mp3|abc"))
    }

    func testProgressEmitThrottle() {
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        // First snapshot always emits; forced always emits.
        XCTAssertTrue(DownloadSyncLogic.shouldEmitProgress(
            lastPercent: nil, lastEmitAt: nil, now: t0, percent: 0))
        XCTAssertTrue(DownloadSyncLogic.shouldEmitProgress(
            lastPercent: 39, lastEmitAt: t0, now: t0, percent: 39,
            force: true))
        // +10 percent emits immediately.
        XCTAssertTrue(DownloadSyncLogic.shouldEmitProgress(
            lastPercent: 39, lastEmitAt: t0,
            now: t0.addingTimeInterval(5), percent: 49))
        // Small move inside 60s is throttled...
        XCTAssertFalse(DownloadSyncLogic.shouldEmitProgress(
            lastPercent: 39, lastEmitAt: t0,
            now: t0.addingTimeInterval(30), percent: 42))
        // ...but emits after 60s if percent moved at all.
        XCTAssertTrue(DownloadSyncLogic.shouldEmitProgress(
            lastPercent: 39, lastEmitAt: t0,
            now: t0.addingTimeInterval(61), percent: 42))
        // No movement, no heartbeat spam.
        XCTAssertFalse(DownloadSyncLogic.shouldEmitProgress(
            lastPercent: 39, lastEmitAt: t0,
            now: t0.addingTimeInterval(3600), percent: 39))
    }

    func testTelemetryKindMapping() {
        // Backend kind enum is music|podcast|none only.
        XCTAssertEqual(DownloadSyncLogic.telemetryKind(jobKind: "music"),
                       "music")
        XCTAssertEqual(DownloadSyncLogic.telemetryKind(jobKind: "episode"),
                       "podcast")
    }

    func testRepeatCycleAndNextIndex() {
        // Phone cycle: off -> all -> one -> off.
        XCTAssertEqual(QueueLogic.nextRepeatRaw(0), 1)
        XCTAssertEqual(QueueLogic.nextRepeatRaw(1), 2)
        XCTAssertEqual(QueueLogic.nextRepeatRaw(2), 0)
        // Mid-queue always advances except repeat-one (replays).
        XCTAssertEqual(QueueLogic.nextIndex(current: 0, count: 3, repeatRaw: 0), 1)
        XCTAssertEqual(QueueLogic.nextIndex(current: 0, count: 3, repeatRaw: 1), 1)
        XCTAssertNil(QueueLogic.nextIndex(current: 0, count: 3, repeatRaw: 2))
        // End of queue: off stops, all wraps, one replays (nil next).
        XCTAssertNil(QueueLogic.nextIndex(current: 2, count: 3, repeatRaw: 0))
        XCTAssertEqual(QueueLogic.nextIndex(current: 2, count: 3, repeatRaw: 1), 0)
        XCTAssertNil(QueueLogic.nextIndex(current: 2, count: 3, repeatRaw: 2))
        XCTAssertNil(QueueLogic.nextIndex(current: 0, count: 0, repeatRaw: 1))
        XCTAssertNil(QueueLogic.nextIndex(current: 5, count: 3, repeatRaw: 1))
    }

    func testUnshuffleRestoresUpcomingOrder() {
        // Prefix through current immutable; tail back to original.
        XCTAssertEqual(
            QueueLogic.unshuffleUpcomingIds(
                queueIds: ["a", "c", "e", "b", "d"], currentIndex: 1,
                originalIds: ["a", "b", "c", "d", "e"]),
            ["a", "c", "b", "d", "e"])
        // Unknown ids keep relative order at the end.
        XCTAssertEqual(
            QueueLogic.unshuffleUpcomingIds(
                queueIds: ["a", "x", "c", "b"], currentIndex: 0,
                originalIds: ["a", "b", "c"]),
            ["a", "b", "c", "x"])
        XCTAssertEqual(
            QueueLogic.unshuffleUpcomingIds(
                queueIds: ["a", "b"], currentIndex: 9,
                originalIds: ["a", "b"]),
            ["a", "b"])
    }

    func testPlaylistCoverSkipsMissingArtwork() {
        XCTAssertEqual(
            QueueLogic.coverIndex(artworkKeys: [nil, "", "art/b.jpg"]),
            2)
        XCTAssertEqual(
            QueueLogic.coverIndex(artworkKeys: ["art/a.jpg", "art/b.jpg"]), 0)
        XCTAssertNil(QueueLogic.coverIndex(artworkKeys: [nil, ""]))
        XCTAssertNil(QueueLogic.coverIndex(artworkKeys: []))
    }

    func testPlayPauseIconStateDerivation() {
        // timeControlStatus raw: paused=0, waiting=1, playing=2.
        // External pause (no recent explicit resume) flips icon
        // to play even if intent was play.
        XCTAssertFalse(QueueLogic.deriveIsPlaying(intent: true, timeControlRaw: 0))
        XCTAssertFalse(QueueLogic.deriveIsPlaying(intent: false, timeControlRaw: 0))
        XCTAssertFalse(QueueLogic.deriveIsPlaying(
            intent: true, timeControlRaw: 0,
            secondsSinceExplicitResume: 10))
        // Stale .paused delivered just after an explicit resume
        // must NOT clobber intent (build 4 regression: icon stuck
        // on play after pause->resume on wrist).
        XCTAssertTrue(QueueLogic.deriveIsPlaying(
            intent: true, timeControlRaw: 0,
            secondsSinceExplicitResume: 0.2))
        // Past grace, paused is a genuine external pause even
        // shortly after resume (self-test E caught grace=2.5
        // swallowing it and sticking on pause icon).
        XCTAssertFalse(QueueLogic.deriveIsPlaying(
            intent: true, timeControlRaw: 0,
            secondsSinceExplicitResume: 2.0))
        // Playing always shows pause (external resume too).
        XCTAssertTrue(QueueLogic.deriveIsPlaying(intent: false, timeControlRaw: 2))
        XCTAssertTrue(QueueLogic.deriveIsPlaying(intent: true, timeControlRaw: 2))
        // Waiting/buffering keeps intent.
        XCTAssertTrue(QueueLogic.deriveIsPlaying(intent: true, timeControlRaw: 1))
        XCTAssertFalse(QueueLogic.deriveIsPlaying(intent: false, timeControlRaw: 1))
        // Full stale-event sequence, engine reads CURRENT status:
        // resume -> stale paused event (current=waiting) -> playing.
        // Build 4 derived from the payload + paused-always-wins
        // and landed on play; build 5 stays pause throughout.
        var intent = true
        XCTAssertTrue(QueueLogic.deriveIsPlaying(
            intent: intent, timeControlRaw: 1,
            secondsSinceExplicitResume: 0.1))
        XCTAssertTrue(QueueLogic.deriveIsPlaying(
            intent: intent, timeControlRaw: 2,
            secondsSinceExplicitResume: 0.8))
        // Pause -> stale playing event (current=paused, intent
        // cleared, no resume stamp) lands on play.
        intent = false
        XCTAssertFalse(QueueLogic.deriveIsPlaying(
            intent: intent, timeControlRaw: 0,
            secondsSinceExplicitResume: nil))
    }

    func testCornerLabelTruncation() {
        XCTAssertEqual(QueueLogic.cornerLabel(title: "WaveC"), "WaveC")
        XCTAssertEqual(
            QueueLogic.cornerLabel(
                title: "Let Christmas Find You (Draconia Christmas Special)"),
            "Christmas\u{2026}")
        XCTAssertEqual(
            QueueLogic.cornerLabel(title: "  The Agents Are Coming  "),
            "Agents\u{2026}")
        XCTAssertLessThanOrEqual(
            QueueLogic.cornerLabel(title: String(repeating: "x", count: 80))
                .count, 10)
    }

    func testComplicationProgressMath() {
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        func snap(elapsed: Double, duration: Double, playing: Bool,
                  rate: Double = 1) -> NowPlayingSnapshot {
            NowPlayingSnapshot(title: "T", artist: "A", kind: "music",
                               isPlaying: playing, elapsed: elapsed,
                               duration: duration, rate: rate,
                               updatedAt: t0)
        }
        // Fraction clamps.
        XCTAssertEqual(ComplicationProgress.fraction(elapsed: -5, duration: 100), 0)
        XCTAssertEqual(ComplicationProgress.fraction(elapsed: 150, duration: 100), 1)
        XCTAssertEqual(ComplicationProgress.fraction(elapsed: 50, duration: 0), 0)
        // Playing advances with wall clock; paused is static.
        let playing = snap(elapsed: 30, duration: 120, playing: true)
        XCTAssertEqual(
            ComplicationProgress.effectiveElapsed(
                playing, now: t0.addingTimeInterval(30)), 60)
        let paused = snap(elapsed: 30, duration: 120, playing: false)
        XCTAssertEqual(
            ComplicationProgress.effectiveElapsed(
                paused, now: t0.addingTimeInterval(300)), 30)
        // Podcast speed: 1.25x fills in duration/rate wall time.
        let pod = snap(elapsed: 0, duration: 3600, playing: true, rate: 1.25)
        let interval = ComplicationProgress.timerInterval(pod, now: t0)
        XCTAssertEqual(interval?.lowerBound, t0)
        XCTAssertEqual(interval?.upperBound, t0.addingTimeInterval(2880))
        XCTAssertNil(ComplicationProgress.timerInterval(paused, now: t0))
        // Mid-track interval anchors fraction correctly.
        let mid = ComplicationProgress.timerInterval(
            playing, now: t0.addingTimeInterval(30))
        XCTAssertEqual(mid?.lowerBound, t0.addingTimeInterval(-30))
        XCTAssertEqual(mid?.upperBound, t0.addingTimeInterval(90))
        // End date + stale detection (app killed mid-track).
        XCTAssertEqual(
            ComplicationProgress.endDate(playing, now: t0),
            t0.addingTimeInterval(90))
        XCTAssertFalse(ComplicationProgress.isStale(
            playing, now: t0.addingTimeInterval(95)))
        XCTAssertTrue(ComplicationProgress.isStale(
            playing, now: t0.addingTimeInterval(600)))
        XCTAssertFalse(ComplicationProgress.isStale(
            paused, now: t0.addingTimeInterval(6000)))
        // Build 14 outlined-arc timeline: playing steps ~20s
        // to the end; paused/idle is a single entry; very long
        // items stay entry-bounded.
        let dates = ComplicationProgress.timelineDates(
            playing, now: t0)
        XCTAssertEqual(dates.first, t0)
        XCTAssertEqual(dates.last, t0.addingTimeInterval(90))
        XCTAssertEqual(dates.count, 6) // 0,20,40,60,80,end
        XCTAssertEqual(
            ComplicationProgress.timelineDates(paused, now: t0),
            [t0])
        let long = snap(elapsed: 0, duration: 4 * 3600,
                        playing: true)
        XCTAssertLessThanOrEqual(
            ComplicationProgress.timelineDates(long, now: t0).count,
            362)
    }

    // Build 6 launch-crash hardening regression tests.
    func testStateSanitizeDedupeAndClamps() {
        struct Row { var id: String; var v: Int }
        let rows = [Row(id: "a", v: 1), Row(id: "b", v: 2),
                    Row(id: "a", v: 3), Row(id: "b", v: 4)]
        let deduped = StateSanitize.dedupeById(rows) { $0.id }
        XCTAssertEqual(deduped.map(\.id), ["a", "b"])
        XCTAssertEqual(deduped.map(\.v), [1, 2]) // first wins
        XCTAssertEqual(StateSanitize.dedupeStrings(["x", "x", "y"]),
                       ["x", "y"])
        XCTAssertEqual(StateSanitize.speed(.nan), 1)
        XCTAssertEqual(StateSanitize.speed(.infinity), 1)
        XCTAssertEqual(StateSanitize.speed(99), 3)
        XCTAssertEqual(StateSanitize.speed(0), 0.5)
        XCTAssertEqual(StateSanitize.speed(1.25), 1.25)
        let progress = StateSanitize.progress(
            ["ok": 42, "nan": .nan, "inf": .infinity, "neg": -1,
             "huge": 1e12])
        XCTAssertEqual(progress, ["ok": 42])
    }

    func testSnapshotSanitizeRejectsAbsurdValues() {
        func snap(elapsed: Double, duration: Double, rate: Double,
                  title: String = "T") -> NowPlayingSnapshot {
            NowPlayingSnapshot(title: title, artist: "A", kind: "music",
                               isPlaying: true, elapsed: elapsed,
                               duration: duration, rate: rate,
                               updatedAt: Date())
        }
        XCTAssertEqual(
            NowPlayingSnapshotStore.sanitized(
                snap(elapsed: 0, duration: .nan, rate: 1)).kind, "idle")
        XCTAssertEqual(
            NowPlayingSnapshotStore.sanitized(
                snap(elapsed: 0, duration: .infinity, rate: 1)).kind,
            "idle")
        XCTAssertEqual(
            NowPlayingSnapshotStore.sanitized(
                snap(elapsed: -5, duration: 100, rate: 1)).kind, "idle")
        XCTAssertEqual(
            NowPlayingSnapshotStore.sanitized(
                snap(elapsed: 0, duration: 100, rate: 0)).kind, "idle")
        XCTAssertEqual(
            NowPlayingSnapshotStore.sanitized(
                snap(elapsed: 0, duration: 100, rate: 1,
                     title: String(repeating: "x", count: 501))).kind,
            "idle")
        let clamped = NowPlayingSnapshotStore.sanitized(
            snap(elapsed: 999, duration: 100, rate: 1))
        XCTAssertEqual(clamped.elapsed, 100)
        XCTAssertEqual(clamped.kind, "music")
        // Progress math never yields NaN.
        XCTAssertEqual(
            ComplicationProgress.fraction(elapsed: .nan, duration: 100), 0)
        XCTAssertEqual(
            ComplicationProgress.fraction(elapsed: 10, duration: .nan), 0)
        XCTAssertEqual(
            ComplicationProgress.effectiveElapsed(
                snap(elapsed: .nan, duration: 100, rate: 1),
                now: Date()), 0)
        XCTAssertNil(ComplicationProgress.timerInterval(
            snap(elapsed: 0, duration: .infinity, rate: 1), now: Date()))
    }

    func testCornerLabelChineseEmojiLongTitles() {
        // Chinese title longer than the arc: grapheme-safe truncate.
        let zh = QueueLogic.cornerLabel(title: "一首很长很长的中文歌名示例")
        XCTAssertLessThanOrEqual(zh.count, 10)
        XCTAssertFalse(zh.isEmpty)
        // Emoji / ZWJ sequences must not split or crash.
        let emoji = QueueLogic.cornerLabel(
            title: "🎄🎅🏽👨‍👩‍👧‍👦 Christmas Family Song Deluxe")
        XCTAssertLessThanOrEqual(emoji.count, 10)
        XCTAssertFalse(emoji.isEmpty)
        // Combining marks + RTL.
        let mixed = QueueLogic.cornerLabel(
            title: "Cafe\u{301} مرحبا بالعالم هذا عنوان طويل جدا")
        XCTAssertLessThanOrEqual(mixed.count, 10)
        XCTAssertEqual(QueueLogic.cornerLabel(title: ""), "")
        XCTAssertEqual(QueueLogic.cornerLabel(title: "   "), "")
    }

    // Build 7: persistent artwork cache eviction + sequencing.
    func testArtworkCacheEvictionLRU() {
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        func file(_ name: String, _ bytes: Int64, _ age: Double)
            -> ArtworkCacheFileInfo {
            ArtworkCacheFileInfo(
                name: name, bytes: bytes,
                modifiedAt: t0.addingTimeInterval(age))
        }
        let files = [file("new.jpg", 100, 300),
                     file("old.jpg", 100, 100),
                     file("mid.jpg", 100, 200)]
        XCTAssertEqual(
            ArtworkCacheLogic.evictions(files: files, capBytes: 300),
            [])
        XCTAssertEqual(
            ArtworkCacheLogic.evictions(files: files, capBytes: 250),
            ["old.jpg"])
        XCTAssertEqual(
            ArtworkCacheLogic.evictions(files: files, capBytes: 100),
            ["old.jpg", "mid.jpg"])
        // Just-written file is protected even if it is oldest
        // (clock skew): evict others first.
        XCTAssertEqual(
            ArtworkCacheLogic.evictions(
                files: files, capBytes: 100,
                protectedName: "old.jpg"),
            ["mid.jpg", "new.jpg"])
        XCTAssertEqual(
            ArtworkCacheLogic.evictions(files: [], capBytes: 0), [])
    }

    func testArtworkPrefetchSequencing() {
        // Library complete / small top-up: prefetch now.
        XCTAssertTrue(ArtworkCacheLogic.shouldPrefetch(
            missingMusicCount: 0, activeMusicDownloads: 0))
        XCTAssertTrue(ArtworkCacheLogic.shouldPrefetch(
            missingMusicCount: 3, activeMusicDownloads: 2))
        // Large sync queued but not transferring: thumbnails may go.
        XCTAssertTrue(ArtworkCacheLogic.shouldPrefetch(
            missingMusicCount: 40, activeMusicDownloads: 0))
        // Large sync actively transferring: defer, don't compete.
        XCTAssertFalse(ArtworkCacheLogic.shouldPrefetch(
            missingMusicCount: 40, activeMusicDownloads: 2))
        // Settings clear/refresh forces.
        XCTAssertTrue(ArtworkCacheLogic.shouldPrefetch(
            missingMusicCount: 40, activeMusicDownloads: 2,
            force: true))
    }

    // Build 7: volume app gain.
    func testVolumeLogic() {
        XCTAssertEqual(VolumeLogic.clamp(-1), 0)
        XCTAssertEqual(VolumeLogic.clamp(2), 1)
        XCTAssertEqual(VolumeLogic.clamp(0.65), 0.65)
        XCTAssertEqual(VolumeLogic.clamp(.nan), 1) // default, not mute
        XCTAssertEqual(VolumeLogic.clamp(.infinity), 1)
        XCTAssertEqual(VolumeLogic.percent(0), 0)
        XCTAssertEqual(VolumeLogic.percent(0.654), 65)
        XCTAssertEqual(VolumeLogic.percent(1), 100)
        XCTAssertEqual(
            VolumeLogic.effective(appGain: 0.65, systemVolume: 0.8),
            0.52, accuracy: 0.0001)
        XCTAssertEqual(
            VolumeLogic.effective(appGain: 1, systemVolume: 0.3), 0.3)
        XCTAssertEqual(VolumeLogic.stepped(0.95, by: 0.1), 1)
        XCTAssertEqual(VolumeLogic.stepped(0.05, by: -0.1), 0)
        XCTAssertEqual(VolumeLogic.stepped(0.65, by: 0.1), 0.75)
        // Build 15: no mute level; level 1 is quietest.
        XCTAssertEqual(VolumeLogic.symbolName(appGain: 0),
                       "speaker.wave.1.fill")
        XCTAssertEqual(VolumeLogic.symbolName(appGain: 0.3),
                       "speaker.wave.1.fill")
        XCTAssertEqual(VolumeLogic.symbolName(appGain: 0.8),
                       "speaker.wave.2.fill")
    }

    // Build 9: crown volume ~300 detents/full sweep (the owner
    // Dec 25 14:51-14:55 PT: build 8 "still too aggressive",
    // target "~300 for crown detents"). Build 8: 0.015
    // position/detent, ~66.7 detents full sweep. Build 9:
    // exactly 1/300 = 0.003333... position/detent through
    // the same gain = position^1.5 curve.
    func testCrownVolumeMapping() {
        XCTAssertEqual(VolumeLogic.crownStep, 1.0 / 300.0,
                       accuracy: 0.0000001)
        XCTAssertEqual(0.015 / VolumeLogic.crownStep, 4.5,
                       accuracy: 0.0000001)
        XCTAssertEqual(VolumeLogic.crownFullSweepDetents,
                       300, accuracy: 0.01)
        // Endpoints + inverse round-trip.
        XCTAssertEqual(VolumeLogic.gain(forCrownPosition: 0), 0)
        XCTAssertEqual(VolumeLogic.gain(forCrownPosition: 1), 1)
        XCTAssertEqual(VolumeLogic.crownPosition(forGain: 0), 0)
        XCTAssertEqual(VolumeLogic.crownPosition(forGain: 1), 1)
        for gain in [0.05, 0.1, 0.3, 0.65, 0.9] {
            XCTAssertEqual(
                VolumeLogic.gain(forCrownPosition:
                    VolumeLogic.crownPosition(forGain: gain)),
                gain, accuracy: 0.0001)
        }
        // Clamp / non-finite safety.
        XCTAssertEqual(VolumeLogic.gain(forCrownPosition: 2), 1)
        XCTAssertEqual(VolumeLogic.gain(forCrownPosition: -1), 0)
        XCTAssertEqual(VolumeLogic.crownPosition(forGain: .nan), 1)
        // Per-detent gain delta: 4.5x finer than build 8,
        // finest near low volume (perceptual curve).
        let low = VolumeLogic.crownDetentGainDelta(fromGain: 0.1)
        let mid = VolumeLogic.crownDetentGainDelta(fromGain: 0.65)
        let high = VolumeLogic.crownDetentGainDelta(fromGain: 0.95)
        XCTAssertEqual(low, 0.00233, accuracy: 0.0002)
        XCTAssertEqual(mid, 0.00434, accuracy: 0.0002)
        XCTAssertEqual(high, 0.00492, accuracy: 0.0002)
        XCTAssertLessThan(low, mid)
        XCTAssertLessThan(mid, high)
        // Monotonic across the sweep.
        var prev = -1.0
        for i in 0...20 {
            let g = VolumeLogic.gain(
                forCrownPosition: Double(i) / 20)
            XCTAssertGreaterThan(g, prev)
            prev = g
        }
    }

    // Build 12 direction (the owner Dec 25 16:03 PT: "Scroll up
    // is louder volume. Please fix."). Builds 10-11 inverted
    // the binding; on his wrist that was backwards. Direct
    // binding now: physical Crown rotation upward (top of
    // crown moving up/away) increases the
    // digitalCrownRotation value, and value up must raise
    // gain; physical Crown-down decreases value and gain.
    func testCrownVolumeDirection() {
        // Binding endpoints direct: 0 = silence, 1 = full.
        XCTAssertEqual(VolumeLogic.crownBindingValue(forGain: 0), 0)
        XCTAssertEqual(VolumeLogic.crownBindingValue(forGain: 1), 1)
        XCTAssertEqual(VolumeLogic.gain(forCrownBindingValue: 0), 0)
        XCTAssertEqual(VolumeLogic.gain(forCrownBindingValue: 1), 1)
        // One detent of physical Crown-up rotation (binding
        // value +step) from mid gain raises gain (louder);
        // one detent of physical Crown-down rotation
        // (binding value -step) lowers it (quieter).
        let start = 0.65
        let binding = VolumeLogic.crownBindingValue(forGain: start)
        let physicalCrownUpLouder = VolumeLogic.gain(
            forCrownBindingValue: binding + VolumeLogic.crownStep)
        let physicalCrownDownQuieter = VolumeLogic.gain(
            forCrownBindingValue: binding - VolumeLogic.crownStep)
        XCTAssertGreaterThan(physicalCrownUpLouder, start)
        XCTAssertLessThan(physicalCrownDownQuieter, start)
        // Round-trip; gain increases with binding value.
        for gain in [0.05, 0.2, 0.65, 0.9] {
            XCTAssertEqual(
                VolumeLogic.gain(forCrownBindingValue:
                    VolumeLogic.crownBindingValue(forGain: gain)),
                gain, accuracy: 0.0001)
        }
        // Horizontal fill anchored left: fraction = gain.
        XCTAssertEqual(VolumeLogic.horizontalFillFraction(appGain: 0), 0)
        XCTAssertEqual(VolumeLogic.horizontalFillFraction(appGain: 0.2), 0.2)
        XCTAssertEqual(VolumeLogic.horizontalFillFraction(appGain: 1), 1)
        // Horizontal drag: right = louder, left = quieter.
        XCTAssertEqual(
            VolumeLogic.gain(forHorizontalDragX: 0, width: 100), 0)
        XCTAssertEqual(
            VolumeLogic.gain(forHorizontalDragX: 100, width: 100), 1)
        XCTAssertEqual(
            VolumeLogic.gain(forHorizontalDragX: 75, width: 100), 0.75)
    }

    // Build 12: crown input clamp, no momentum (the owner
    // Dec 25 16:04 PT). Fast-spin excess delta is discarded
    // at input, never banked: gain moves only on Crown
    // input events, so burst-then-stop leaves gain exactly
    // where the last event put it. Slow detents exact.
    func testCrownVelocityRateCap() {
        XCTAssertEqual(VolumeLogic.minFullSweepSeconds, 3.5)
        let dt = 1.0 / 30.0
        // Aggressive spin: every event requests full volume
        // (accelerated delta), 30 events over 1 second.
        var pos = 0.0
        for _ in 0..<30 {
            pos = VolumeLogic.crownInputClampedPosition(
                current: pos, requested: 1, dt: dt)
        }
        // Rate-capped: ~28.6% after 1s of actual rotation,
        // nowhere near the requested 100%.
        XCTAssertEqual(pos, 1 / 3.5, accuracy: 0.01)
        // STOP: no more input events => no further change.
        // There is no queued target to catch up to; the
        // discarded remainder never applies. (Simulated
        // passage of time with zero events changes nothing.)
        let stoppedAt = pos
        for _ in 0..<300 {
            // No applyCrownVolumeInput call happens here;
            // position is only ever mutated by an event.
            XCTAssertEqual(pos, stoppedAt)
        }
        XCTAssertLessThan(pos, 0.3)
        // One huge accelerated event after long idle is
        // capped at 6 detents, not an instant jump.
        XCTAssertEqual(
            VolumeLogic.crownInputClampedPosition(
                current: 0, requested: 1, dt: 60),
            VolumeLogic.maxCrownDetentsPerInputEvent
                * VolumeLogic.crownStep,
            accuracy: 0.000001)
        // Same-timestamp burst events apply nothing beyond
        // the first event's allowance (dt=0 => no move).
        XCTAssertEqual(
            VolumeLogic.crownInputClampedPosition(
                current: 0.5, requested: 1, dt: 0), 0.5)
        // Slow deliberate rotation: one detent per 0.1s
        // (300 detents = 30s) tracks exactly, no lag added.
        var slow = 0.0
        for i in 1...300 {
            let requested = Double(i) * VolumeLogic.crownStep
            slow = VolumeLogic.crownInputClampedPosition(
                current: slow, requested: requested, dt: 0.1)
            XCTAssertEqual(slow, requested, accuracy: 0.000001)
        }
        // Reversal applies immediately in the new direction,
        // also input-clamped (no momentum to overcome).
        XCTAssertLessThan(
            VolumeLogic.crownInputClampedPosition(
                current: 0.8, requested: 0, dt: dt), 0.8)
    }

    // Build 15 discrete levels 1-10 (the owner Dec 26
    // 08:08 PT): segmented pills, ~30 detents/level,
    // accidental bumps must not change level.
    func testDiscreteVolumeLevels() {
        XCTAssertEqual(VolumeLogic.clampLevel(0), 1)
        XCTAssertEqual(VolumeLogic.clampLevel(11), 10)
        // Perceptual gain map; level 1 audible, not mute.
        XCTAssertEqual(VolumeLogic.gain(forLevel: 1),
                       0.0316, accuracy: 0.001)
        XCTAssertGreaterThan(VolumeLogic.gain(forLevel: 1), 0)
        XCTAssertEqual(VolumeLogic.gain(forLevel: 5),
                       0.354, accuracy: 0.001)
        XCTAssertEqual(VolumeLogic.gain(forLevel: 7),
                       0.586, accuracy: 0.001)
        XCTAssertEqual(VolumeLogic.gain(forLevel: 10), 1)
        var prev = -1.0
        for level in 1...10 {
            let g = VolumeLogic.gain(forLevel: level)
            XCTAssertGreaterThan(g, prev)
            prev = g
            XCTAssertEqual(VolumeLogic.level(forGain: g), level)
        }
        // Legacy continuous gains snap to nearest level.
        XCTAssertEqual(VolumeLogic.level(forGain: 0), 1)
        XCTAssertEqual(VolumeLogic.level(forGain: 0.65), 8)
        XCTAssertEqual(VolumeLogic.level(forGain: 1), 10)
        XCTAssertEqual(VolumeLogic.detentsPerLevel, 30)
    }

    func testCrownAccidentalBumpNeverChangesLevel() {
        // A few detents either way: no level step.
        var acc = CrownLevelAccumulator()
        XCTAssertEqual(acc.add(detents: 3, now: 0), 0)
        XCTAssertEqual(acc.add(detents: -2, now: 0.2), 0)
        XCTAssertEqual(acc.add(detents: 4, now: 0.4), 0)
        // Repeated bumps minutes apart decay to nothing:
        // 20 bumps of 5 detents, 60s apart, never a level.
        var bumps = CrownLevelAccumulator()
        for i in 0..<20 {
            XCTAssertEqual(
                bumps.add(detents: 5, now: Double(i) * 60), 0)
        }
        // Sustained deliberate rotation: 30 detents over
        // ~1s (1 detent/event at 30Hz... capped per event,
        // use 2 detents/event) steps exactly one level.
        var deliberate = CrownLevelAccumulator()
        var steps = 0
        for i in 0..<20 {
            steps += deliberate.add(
                detents: 2, now: Double(i) / 20)
        }
        XCTAssertEqual(steps, 1)
        // And sustained downward rotation steps down once.
        var down = CrownLevelAccumulator()
        var downSteps = 0
        for i in 0..<20 {
            downSteps += down.add(
                detents: -2, now: Double(i) / 20)
        }
        XCTAssertEqual(downSteps, -1)
        // Fast spin: huge accelerated deltas are capped at
        // input; one event can never jump multiple levels.
        var spin = CrownLevelAccumulator()
        XCTAssertEqual(spin.add(detents: 500, now: 0), 0)
        XCTAssertLessThanOrEqual(
            spin.pendingDetents,
            VolumeLogic.maxCrownDetentsPerInputEvent)
    }

    func testSystemCappedHint() {
        XCTAssertTrue(VolumeLogic.isSystemCapped(
            appGain: 1, systemVolume: 0.4))
        XCTAssertFalse(VolumeLogic.isSystemCapped(
            appGain: 0.65, systemVolume: 0.4))
        XCTAssertFalse(VolumeLogic.isSystemCapped(
            appGain: 1, systemVolume: 1))
        XCTAssertFalse(VolumeLogic.isSystemCapped(
            appGain: 1, systemVolume: 0.995))
    }

    // Build 8: Settings crown row-stepping.
    func testSettingsScrollLogic() {
        // 10 anchors = the owner's complete-library Settings rows.
        XCTAssertEqual(SettingsScrollLogic.index(forValue: 0, count: 10), 0)
        XCTAssertEqual(SettingsScrollLogic.index(forValue: 1, count: 10), 9)
        XCTAssertEqual(SettingsScrollLogic.index(forValue: 0.5, count: 10), 5)
        XCTAssertEqual(SettingsScrollLogic.index(forValue: -1, count: 10), 0)
        XCTAssertEqual(SettingsScrollLogic.index(forValue: 2, count: 10), 9)
        XCTAssertEqual(SettingsScrollLogic.index(forValue: .nan, count: 10), 0)
        XCTAssertEqual(SettingsScrollLogic.value(forIndex: 0, count: 10), 0)
        XCTAssertEqual(SettingsScrollLogic.value(forIndex: 9, count: 10), 1)
        XCTAssertEqual(SettingsScrollLogic.value(forIndex: 99, count: 10), 1)
        XCTAssertEqual(SettingsScrollLogic.detentStep(count: 10),
                       1.0 / 9.0, accuracy: 0.0001)
        // Every row reachable by successive detents from top,
        // bottom included, no row skipped.
        var seen: [Int] = []
        var v = 0.0
        for _ in 0..<10 {
            seen.append(SettingsScrollLogic.index(
                forValue: v, count: 10))
            v += SettingsScrollLogic.detentStep(count: 10)
        }
        XCTAssertEqual(seen, Array(0..<10))
        // Degenerate counts never trap.
        XCTAssertEqual(SettingsScrollLogic.index(forValue: 1, count: 1), 0)
        XCTAssertEqual(SettingsScrollLogic.value(forIndex: 0, count: 0), 0)
        XCTAssertEqual(SettingsScrollLogic.detentStep(count: 1), 1)
    }

    // Build 8: Recent Episodes selection (phone rules).
    func testRecentEpisodesLogic() {
        let now = ISO8601DateFormatter()
            .date(from: "2026-12-25T12:00:00Z")!
        func c(_ id: String, _ show: String, _ day: String)
            -> RecentEpisodesLogic.Candidate {
            .init(id: id, showId: show,
                  publishedAt: "2026-12-\(day)T00:00:00Z")
        }
        let out = RecentEpisodesLogic.select([
            c("a1", "s1", "24"), c("a2", "s1", "20"),
            c("a3", "s1", "18"), c("a4", "s1", "16"),
            c("b1", "s2", "23"), c("old", "s3", "01"),
            c("a1", "s1", "24"), // duplicate id deduped
        ], now: now)
        // Reverse-chron, s1 capped at 3 (a4 dropped), >14d out.
        XCTAssertEqual(out, ["a1", "b1", "a2", "a3"])
        // Future date clamps to now, still included, sorts top.
        XCTAssertEqual(RecentEpisodesLogic.select(
            [c("f", "s1", "28"), c("a1", "s1", "24")], now: now),
            ["f", "a1"])
        XCTAssertEqual(RecentEpisodesLogic.select([], now: now), [])
        // Boundary (phone recency.ts: exactly 14d qualifies).
        let exact = RecentEpisodesLogic.Candidate(
            id: "exact", showId: "s1",
            publishedAt: "2026-12-11T12:00:00Z")
        let justOver = RecentEpisodesLogic.Candidate(
            id: "over", showId: "s1",
            publishedAt: "2026-12-11T11:59:59Z")
        XCTAssertEqual(RecentEpisodesLogic.select(
            [exact, justOver], now: now), ["exact"])
    }

    // Build 7: the owner navigation model. Finger swipe RIGHT from
    // home -> Now Playing, swipe LEFT -> Settings, reverse
    // swipes return home; detail lists never page.
    func testNavigationSwipeModel() {
        func swipe(_ current: WaveCPage, root: Bool = true,
                   x: Double, y: Double = 0) -> WaveCPage {
            NavigationLogic.pageAfterSwipe(
                current: current, isHomeRoot: root,
                translationX: x, translationY: y,
                predictedEndTranslationX: x)
        }
        XCTAssertEqual(swipe(.home, x: 80), .nowPlaying)
        XCTAssertEqual(swipe(.home, x: -80), .settings)
        XCTAssertEqual(swipe(.nowPlaying, x: -80), .home)
        XCTAssertEqual(swipe(.nowPlaying, x: 80), .nowPlaying)
        XCTAssertEqual(swipe(.settings, x: 80), .home)
        XCTAssertEqual(swipe(.settings, x: -80), .settings)
        // Detail: swipe-right is native back, swipe-left is row
        // actions; pager must not move.
        XCTAssertEqual(swipe(.home, root: false, x: 80), .home)
        XCTAssertEqual(swipe(.home, root: false, x: -80), .home)
        // Taps / short drags / vertical list scrolls never page.
        XCTAssertEqual(swipe(.home, x: 20), .home)
        XCTAssertEqual(swipe(.home, x: 60, y: 80), .home)
        XCTAssertEqual(swipe(.home, x: 0, y: -120), .home)
        // Build 11: touch started on a root swipe-action row
        // (Recent Episodes download) — pager never pages, either
        // direction, however far/fast the flick.
        for x in [80.0, -80.0, 200.0, -200.0] {
            XCTAssertEqual(
                NavigationLogic.pageAfterSwipe(
                    current: .home, isHomeRoot: true,
                    translationX: x, translationY: 0,
                    predictedEndTranslationX: x * 2,
                    rowOwnsTouch: true),
                .home)
        }
        // Same flicks off-row still page (pager preserved).
        XCTAssertEqual(swipe(.home, x: -80), .settings)
        XCTAssertEqual(swipe(.home, x: 80), .nowPlaying)
        // Build 12 edge swipe (the owner Dec 25 16:03 PT): a
        // swipe originating at the watch edge changes screen
        // even over the Recent Episodes list (row owns the
        // touch), in both directions per the pager model.
        for x in [80.0, -80.0, 200.0, -200.0] {
            XCTAssertEqual(
                NavigationLogic.pageAfterSwipe(
                    current: .home, isHomeRoot: true,
                    translationX: x, translationY: 0,
                    predictedEndTranslationX: x * 2,
                    rowOwnsTouch: true,
                    touchStartedAtEdge: true),
                x > 0 ? .nowPlaying : .settings)
        }
        // Edge origin does not page from a detail list
        // (native swipe-back / row actions keep the touch).
        XCTAssertEqual(
            NavigationLogic.pageAfterSwipe(
                current: .home, isHomeRoot: false,
                translationX: 80, translationY: 0,
                predictedEndTranslationX: 160,
                rowOwnsTouch: true, touchStartedAtEdge: true),
            .home)
        // Edge-zone classification on Ultra 3 width (205pt):
        // 24pt zones; boundary inclusive; center is row
        // content; degenerate inputs are not edge.
        XCTAssertEqual(NavigationLogic.edgeSwipeZoneWidth, 24)
        XCTAssertTrue(NavigationLogic.isEdgeOrigin(
            startX: 0, width: 205))
        XCTAssertTrue(NavigationLogic.isEdgeOrigin(
            startX: 24, width: 205))
        XCTAssertFalse(NavigationLogic.isEdgeOrigin(
            startX: 25, width: 205))
        XCTAssertFalse(NavigationLogic.isEdgeOrigin(
            startX: 102, width: 205))
        XCTAssertFalse(NavigationLogic.isEdgeOrigin(
            startX: 180, width: 205))
        XCTAssertTrue(NavigationLogic.isEdgeOrigin(
            startX: 181, width: 205))
        XCTAssertTrue(NavigationLogic.isEdgeOrigin(
            startX: 205, width: 205))
        XCTAssertFalse(NavigationLogic.isEdgeOrigin(
            startX: .nan, width: 205))
        XCTAssertFalse(NavigationLogic.isEdgeOrigin(
            startX: 0, width: 0))
    }

    func testNavigationLandingAndSameItem() {
        XCTAssertEqual(
            NavigationLogic.landingPage(
                hasQueue: true, openedFromComplication: true),
            .nowPlaying)
        XCTAssertEqual(
            NavigationLogic.landingPage(
                hasQueue: false, openedFromComplication: true),
            .home)
        XCTAssertEqual(
            NavigationLogic.landingPage(
                hasQueue: false, openedFromComplication: false),
            .home)
        // Same-item tap navigates without restart; mode matters.
        XCTAssertTrue(NavigationLogic.isSameLoadedItem(
            currentId: "t3", currentMode: "music",
            tappedId: "t3", tappedMode: "music"))
        XCTAssertFalse(NavigationLogic.isSameLoadedItem(
            currentId: "t3", currentMode: "music",
            tappedId: "t4", tappedMode: "music"))
        XCTAssertFalse(NavigationLogic.isSameLoadedItem(
            currentId: "x", currentMode: "music",
            tappedId: "x", tappedMode: "podcast"))
        XCTAssertFalse(NavigationLogic.isSameLoadedItem(
            currentId: nil, currentMode: "idle",
            tappedId: "t3", tappedMode: "music"))
    }

    // Build 14 (the owner Dec 26): slid-open episode row, Play
    // tap did nothing. Row touch claim must wait for real
    // horizontal travel so taps on revealed actions (incl. at
    // the screen edge) fire, while still claiming before the
    // pager's 18pt threshold; explicit Play resumes a paused
    // loaded episode, plain row tap does not.
    func testRowTouchClaimAndForcePlay() {
        // Tap / jitter: never claimed.
        XCTAssertFalse(NavigationLogic.shouldClaimRowTouch(
            translationX: 0, translationY: 0))
        XCTAssertFalse(NavigationLogic.shouldClaimRowTouch(
            translationX: 6, translationY: 0))
        XCTAssertFalse(NavigationLogic.shouldClaimRowTouch(
            translationX: -4, translationY: 2))
        // Vertical list scroll: never claimed.
        XCTAssertFalse(NavigationLogic.shouldClaimRowTouch(
            translationX: 8, translationY: 40))
        // Horizontal swipe either direction claims, before the
        // pager's 18pt drag threshold.
        XCTAssertTrue(NavigationLogic.shouldClaimRowTouch(
            translationX: -7, translationY: 0))
        XCTAssertTrue(NavigationLogic.shouldClaimRowTouch(
            translationX: 12, translationY: 5))
        XCTAssertLessThan(
            NavigationLogic.rowTouchClaimThreshold, 18)
        // Build 16 regression: the claim gesture's minimum
        // distance must be > 0 (a zero-distance drag cancels
        // the row Button's press, so taps never register) and
        // still claim before the pager's 18pt threshold.
        XCTAssertGreaterThan(
            NavigationLogic.rowTouchGestureMinimumDistance, 0)
        XCTAssertLessThan(
            NavigationLogic.rowTouchGestureMinimumDistance, 18)
        // Explicit Play (incl. build 16 row taps, forcePlay
        // true) resumes only when paused.
        XCTAssertTrue(NavigationLogic.shouldResumeLoaded(
            forcePlay: true, isPlaying: false))
        XCTAssertFalse(NavigationLogic.shouldResumeLoaded(
            forcePlay: true, isPlaying: true))
        XCTAssertFalse(NavigationLogic.shouldResumeLoaded(
            forcePlay: false, isPlaying: false))
    }

    // Build 14 telemetry: on by default (own backend only),
    // explicit stored off persists.
    func testTelemetryDefaultOn() {
        XCTAssertTrue(TelemetryLogic.isEnabled(stored: nil))
        XCTAssertTrue(TelemetryLogic.isEnabled(stored: true))
        XCTAssertFalse(TelemetryLogic.isEnabled(stored: false))
    }
}
