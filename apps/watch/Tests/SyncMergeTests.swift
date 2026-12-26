import XCTest
// Ported from ~/workspace/wavec-app/tests/podcast-sync.test.ts.
// Same fixtures, same expectations: the Swift merge must converge
// identically to the TS merge or cross-device sync corrupts.

final class SyncMergeTests: XCTestCase {
    // 2026-12-19T21:00:00Z in unix ms
    private let now: Double = 1_797_714_000_000

    private func show(_ id: String) -> LocalShow {
        LocalShow(id: id, title: "Show \(id)", author: "A",
                  feedUrl: "https://x/\(id)", seenEpisodeIds: [])
    }
    private func local(_ mutate: (inout LocalPodcastState) -> Void)
        -> LocalPodcastState {
        var state = LocalPodcastState()
        mutate(&state)
        return state
    }

    func testDiffUnchangedKeepsOldStamps() {
        let prev = migrateLocalToSyncDoc(local {
            $0.shows = [show("s1")]; $0.playedIds = ["e1"]
            $0.progress = ["e1": 30]; $0.speed = 1.5
        }, deviceId: "phone-a", nowMs: now)
        let doc = diffToSyncDoc(prev: prev, local: local {
            $0.shows = [show("s1")]; $0.playedIds = ["e1"]
            $0.progress = ["e1": 30]; $0.speed = 1.5
        }, deviceId: "phone-a", nowMs: now + 999_000)
        XCTAssertEqual(doc.shows["s1"]?.at, now)
        XCTAssertEqual(doc.episodes["e1"]?.playedAt, now)
        XCTAssertEqual(doc.episodes["e1"]?.progressAt, now)
        XCTAssertEqual(doc.speed?.at, now)
    }

    func testDiffTombstones() {
        let prev = migrateLocalToSyncDoc(local {
            $0.shows = [show("s1"), show("s2")]; $0.playedIds = ["e1"]
        }, deviceId: "phone-a", nowMs: now)
        let doc = diffToSyncDoc(prev: prev, local: local {
            $0.shows = [show("s2")]
        }, deviceId: "phone-a", nowMs: now + 5000)
        XCTAssertEqual(doc.shows["s1"]?.subscribed, false)
        XCTAssertEqual(doc.shows["s1"]?.at, now + 5000)
        XCTAssertEqual(doc.episodes["e1"]?.played, false)
        XCTAssertEqual(doc.episodes["e1"]?.playedAt, now + 5000)
        let merged = mergeSyncState(prev, doc)
        XCTAssertEqual(merged.shows["s1"]?.subscribed, false)
        XCTAssertEqual(merged.episodes["e1"]?.played, false)
    }

    func testDiffProgressOnlyRestampsProgress() {
        let prev = migrateLocalToSyncDoc(local {
            $0.shows = [show("s1")]; $0.playedIds = ["e1"]
            $0.progress = ["e1": 30]
        }, deviceId: "phone-a", nowMs: now)
        let doc = diffToSyncDoc(prev: prev, local: local {
            $0.shows = [show("s1")]; $0.playedIds = ["e1"]
            $0.progress = ["e1": 90]
        }, deviceId: "phone-a", nowMs: now + 5000)
        XCTAssertEqual(doc.episodes["e1"]?.progressAt, now + 5000)
        XCTAssertEqual(doc.episodes["e1"]?.playedAt, now)
    }

    func testApplySyncDoc() {
        let doc = SyncStateV2(
            version: 2,
            shows: [
                "s1": ShowRecord(at: now, deviceId: "a", subscribed: true,
                                 feedUrl: "https://x/s1", title: "S1",
                                 author: "A", seenEpisodeIds: ["e1"]),
                "s2": ShowRecord(at: now, deviceId: "a", subscribed: false,
                                 feedUrl: "https://x/s2", title: "S2",
                                 author: "A", seenEpisodeIds: []),
            ],
            episodes: ["e1": EpisodeRecord(
                at: now, deviceId: "a", played: true, progressSec: 12)],
            mergedSeedIds: [],
            lastPlayed: StampedLastPlayed(at: now, deviceId: "a", value: LastPlayedValue(
                showId: "s1", episodeId: "e1",
                episode: EpisodeSnapshot(
                    title: "Ep 1", audioUrl: "https://x/e1.mp3",
                    publishedAt: "2026-12-18T00:00:00Z"))),
            speed: Stamped(at: now, deviceId: "a", value: 1.75))
        let applied = applySyncDoc(doc, to: LocalPodcastState())
        XCTAssertEqual(applied.shows.map(\.id), ["s1"])
        XCTAssertEqual(applied.playedIds, ["e1"])
        XCTAssertEqual(applied.progress["e1"], 12)
        XCTAssertEqual(applied.speed, 1.75)
        XCTAssertEqual(applied.lastPlayedEpisode?.title, "Ep 1")
    }

    func testFirstSyncUnionCannotWipeLibrary() {
        let server = migrateLocalToSyncDoc(local {
            $0.shows = [show("s1"), show("s2")]; $0.playedIds = ["e1"]
        }, deviceId: "phone-a", nowMs: now)
        // Fresh watch: empty local, first-sync union path (merge of
        // migrated local), never diff.
        let candidate = mergeSyncState(server, migrateLocalToSyncDoc(
            LocalPodcastState(), deviceId: "watch-b", nowMs: now + 1000))
        XCTAssertEqual(candidate.shows["s1"]?.subscribed, true)
        XCTAssertEqual(candidate.shows["s2"]?.subscribed, true)
        XCTAssertEqual(candidate.episodes["e1"]?.played, true)
    }

    func testTwoDeviceConvergence() {
        let base = migrateLocalToSyncDoc(local {
            $0.shows = [show("s1")]
        }, deviceId: "a", nowMs: now)
        let aDoc = diffToSyncDoc(prev: base, local: local {
            $0.shows = [show("s1"), show("s2")]; $0.playedIds = ["e1"]
        }, deviceId: "a", nowMs: now + 1000)
        let bDoc = diffToSyncDoc(prev: base, local: local {
            $0.shows = [show("s1")]; $0.progress = ["e1": 44]; $0.speed = 2
        }, deviceId: "b", nowMs: now + 2000)
        let ab = mergeSyncState(mergeSyncState(base, aDoc), bDoc)
        let ba = mergeSyncState(mergeSyncState(base, bDoc), aDoc)
        XCTAssertEqual(ab, ba)
        XCTAssertEqual(ab.shows["s2"]?.subscribed, true)
        XCTAssertEqual(ab.episodes["e1"]?.played, true)
        XCTAssertEqual(ab.episodes["e1"]?.progressSec, 44)
        XCTAssertEqual(ab.speed?.value, 2)
    }

    func testSyncDocCodableRoundTrip() throws {
        let doc = migrateLocalToSyncDoc(local {
            $0.shows = [show("s1")]; $0.playedIds = ["e1"]
            $0.progress = ["e1": 42]; $0.speed = 1.5
            $0.lastPlayedShowId = "s1"
            $0.lastPlayedEpisode = LocalEpisodeSnapshot(
                id: "e1", title: "Ep", audioUrl: "https://x/e1.mp3",
                publishedAt: "2026-12-18T00:00:00.000Z")
        }, deviceId: "watch-b", nowMs: now)
        let data = try JSONEncoder().encode(doc)
        let decoded = try JSONDecoder().decode(SyncStateV2.self, from: data)
        XCTAssertEqual(decoded, doc)
        // Wire shape spot-checks against the TS document.
        let json = String(data: data, encoding: .utf8)!
        XCTAssertTrue(json.contains("\"version\":2"))
        XCTAssertTrue(json.contains("\"subscribed\":true"))
    }
}
