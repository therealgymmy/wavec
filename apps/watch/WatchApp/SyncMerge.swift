import Foundation

// Faithful Swift port of the podcast sync merge:
//   shared/protocol.ts        mergeSyncState / validateSyncState /
//                             migrateLegacyPodcastState
//   src/backend/podcastSyncLogic.ts  diffToSyncDoc / applySyncDoc
// in ~/workspace/wavec-app. Semantics must match exactly — a port
// bug here can unsubscribe shows or resurrect played state on every
// surface. Ported tests: Tests/SyncMergeTests.swift (mirrors
// tests/podcast-sync.test.ts) + Tools/test_pure_logic.py mirror.
//
// Timestamps are unix milliseconds (Double), matching the TS `at` fields.

struct Stamp: Codable, Equatable {
    var at: Double
    var deviceId: String
}

struct Stamped<Value: Codable & Equatable>: Codable, Equatable {
    var at: Double
    var deviceId: String
    var value: Value
}

struct ShowRecord: Codable, Equatable {
    var at: Double
    var deviceId: String
    var subscribed: Bool // false = tombstone; retained so unsubscribe sticks
    var feedUrl: String
    var title: String
    var author: String
    var artworkUrl: String?
    var appleCollectionId: Double?
    var seenEpisodeIds: [String]
    var lastCheckedAt: Double?

    init(at: Double, deviceId: String, subscribed: Bool, feedUrl: String,
         title: String, author: String, artworkUrl: String? = nil,
         appleCollectionId: Double? = nil, seenEpisodeIds: [String] = [],
         lastCheckedAt: Double? = nil) {
        self.at = at; self.deviceId = deviceId; self.subscribed = subscribed
        self.feedUrl = feedUrl; self.title = title; self.author = author
        self.artworkUrl = artworkUrl; self.appleCollectionId = appleCollectionId
        self.seenEpisodeIds = seenEpisodeIds; self.lastCheckedAt = lastCheckedAt
    }

    // Lenient decode: server validation already cleaned the doc, but a
    // missing optional must not fail the whole sync on watch.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        at = try c.decode(Double.self, forKey: .at)
        deviceId = try c.decode(String.self, forKey: .deviceId)
        subscribed = try c.decode(Bool.self, forKey: .subscribed)
        feedUrl = try c.decode(String.self, forKey: .feedUrl)
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        author = (try? c.decode(String.self, forKey: .author)) ?? ""
        artworkUrl = try c.decodeIfPresent(String.self, forKey: .artworkUrl)
        appleCollectionId = try c.decodeIfPresent(Double.self, forKey: .appleCollectionId)
        seenEpisodeIds = (try? c.decode([String].self, forKey: .seenEpisodeIds)) ?? []
        lastCheckedAt = try c.decodeIfPresent(Double.self, forKey: .lastCheckedAt)
    }
}

struct EpisodeRecord: Codable, Equatable {
    var at: Double
    var deviceId: String
    var played: Bool?
    var progressSec: Double?
    var playedAt: Double?
    var progressAt: Double?
}

struct EpisodeSnapshot: Codable, Equatable {
    var title: String
    var audioUrl: String
    var publishedAt: String
    var durationSec: Double?
    var artworkUrl: String?
    var transcriptUrl: String?
    var transcriptType: String?
}

struct LastPlayedValue: Codable, Equatable {
    var showId: String
    var episodeId: String
    var episode: EpisodeSnapshot?
}

/// lastPlayed stamp whose value may be explicit null on the wire
/// (TS: {at, deviceId, value: null}). Synthesized Codable would omit
/// the key and server validation would drop the stamp, so encode
/// value explicitly, including nil.
struct StampedLastPlayed: Codable, Equatable {
    var at: Double
    var deviceId: String
    var value: LastPlayedValue?

    enum CodingKeys: String, CodingKey { case at, deviceId, value }
    init(at: Double, deviceId: String, value: LastPlayedValue?) {
        self.at = at; self.deviceId = deviceId; self.value = value
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        at = try c.decode(Double.self, forKey: .at)
        deviceId = try c.decode(String.self, forKey: .deviceId)
        value = try c.decodeIfPresent(LastPlayedValue.self, forKey: .value)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(at, forKey: .at)
        try c.encode(deviceId, forKey: .deviceId)
        if let value {
            try c.encode(value, forKey: .value)
        } else {
            try c.encodeNil(forKey: .value)
        }
    }
}

struct SyncStateV2: Codable, Equatable {
    var version: Int
    var shows: [String: ShowRecord]
    var episodes: [String: EpisodeRecord]
    var mergedSeedIds: [String]
    var lastPlayed: StampedLastPlayed?
    var speed: Stamped<Double>?

    static let empty = SyncStateV2(
        version: 2, shows: [:], episodes: [:],
        mergedSeedIds: [], lastPlayed: nil, speed: nil)

    /// Caps mirror validateSyncState: reject absurd docs rather than
    /// letting one bad client bloat the account object / watch storage.
    var isWithinCaps: Bool {
        version == 2 && shows.count <= 500 && episodes.count <= 20_000
    }
}

// MARK: - Local shape (watch subset of LocalPodcastState)

struct LocalShow: Equatable {
    var id: String
    var title: String
    var author: String
    var feedUrl: String
    var artworkUrl: String?
    var appleCollectionId: Double?
    var lastCheckedAtMs: Double?
    var seenEpisodeIds: [String]
}

struct LocalEpisodeSnapshot: Equatable {
    var id: String
    var title: String
    var audioUrl: String
    var publishedAt: String
    var durationSec: Double?
    var artworkUrl: String?
    var transcriptUrl: String?
    var transcriptType: String?
}

struct LocalPodcastState: Equatable {
    var shows: [LocalShow] = []
    var lastPlayedShowId: String?
    var lastPlayedEpisode: LocalEpisodeSnapshot?
    var progress: [String: Double] = [:]
    var playedIds: [String] = []
    var mergedSeedIds: [String] = []
    var speed: Double = 1
    // downloads intentionally absent: device-local, never synced.
}

// MARK: - Merge (protocol.ts mergeSyncState)

private func newerStamp(_ a: (at: Double, deviceId: String)?,
                        _ b: (at: Double, deviceId: String)?)
    -> (at: Double, deviceId: String)? {
    guard let a else { return b }
    guard let b else { return a }
    if a.at != b.at { return a.at > b.at ? a : b }
    return a.deviceId >= b.deviceId ? a : b // deterministic tie-break
}

func mergeSyncState(_ a: SyncStateV2, _ b: SyncStateV2) -> SyncStateV2 {
    var shows: [String: ShowRecord] = [:]
    for id in Set(a.shows.keys).union(b.shows.keys) {
        let x = a.shows[id], y = b.shows[id]
        let winner: ShowRecord
        if let x, let y {
            let w = newerStamp((x.at, x.deviceId), (y.at, y.deviceId))!
            winner = (w.at == x.at && w.deviceId == x.deviceId) ? x : y
        } else {
            winner = (x ?? y)!
        }
        var record = winner
        record.seenEpisodeIds = Array(
            Set((x?.seenEpisodeIds ?? []) + (y?.seenEpisodeIds ?? []))
                .sorted().suffix(150))
        let checked = max(x?.lastCheckedAt ?? 0, y?.lastCheckedAt ?? 0)
        record.lastCheckedAt = checked == 0 ? nil : checked
        shows[id] = record
    }

    var episodes: [String: EpisodeRecord] = [:]
    for id in Set(a.episodes.keys).union(b.episodes.keys) {
        let x = a.episodes[id], y = b.episodes[id]
        // Field-level LWW: newer progress must not erase older played.
        func fieldNewer(_ xStamp: Double?, _ yStamp: Double?) -> EpisodeRecord? {
            guard let x else { return y }
            guard let y else { return x }
            let xa = xStamp ?? x.at, ya = yStamp ?? y.at
            if xa != ya { return xa > ya ? x : y }
            return x.deviceId >= y.deviceId ? x : y
        }
        let playedWinner = x?.played == nil ? y
            : y?.played == nil ? x
            : fieldNewer(x?.playedAt, y?.playedAt)
        let progressWinner = x?.progressSec == nil ? y
            : y?.progressSec == nil ? x
            : fieldNewer(x?.progressAt, y?.progressAt)
        let stamp = newerStamp(
            x.map { ($0.at, $0.deviceId) }, y.map { ($0.at, $0.deviceId) })!
        episodes[id] = EpisodeRecord(
            at: stamp.at, deviceId: stamp.deviceId,
            played: playedWinner?.played,
            progressSec: progressWinner?.progressSec,
            playedAt: playedWinner.map { $0.playedAt ?? $0.at },
            progressAt: progressWinner.map { $0.progressAt ?? $0.at })
    }

    func newerLastPlayed(_ x: StampedLastPlayed?,
                         _ y: StampedLastPlayed?) -> StampedLastPlayed? {
        guard let x else { return y }
        guard let y else { return x }
        if x.at != y.at { return x.at > y.at ? x : y }
        return x.deviceId >= y.deviceId ? x : y
    }

    func newerStamped<T: Codable & Equatable>(
        _ x: Stamped<T>?, _ y: Stamped<T>?) -> Stamped<T>? {
        guard let x else { return y }
        guard let y else { return x }
        if x.at != y.at { return x.at > y.at ? x : y }
        return x.deviceId >= y.deviceId ? x : y
    }

    return SyncStateV2(
        version: 2,
        shows: shows,
        episodes: episodes,
        mergedSeedIds: Set(a.mergedSeedIds + b.mergedSeedIds).sorted(),
        lastPlayed: newerLastPlayed(a.lastPlayed, b.lastPlayed),
        speed: newerStamped(a.speed, b.speed))
}

// MARK: - First-sync migration (protocol.ts migrateLegacyPodcastState)

func migrateLocalToSyncDoc(_ local: LocalPodcastState,
                           deviceId: String, nowMs: Double) -> SyncStateV2 {
    var shows: [String: ShowRecord] = [:]
    for show in local.shows {
        shows[show.id] = ShowRecord(
            at: nowMs, deviceId: deviceId, subscribed: true,
            feedUrl: show.feedUrl, title: show.title, author: show.author,
            artworkUrl: show.artworkUrl,
            appleCollectionId: show.appleCollectionId,
            seenEpisodeIds: Array(show.seenEpisodeIds.suffix(150)))
    }
    var episodes: [String: EpisodeRecord] = [:]
    for id in local.playedIds {
        episodes[id] = EpisodeRecord(at: nowMs, deviceId: deviceId, played: true)
    }
    for (id, sec) in local.progress where sec.isFinite {
        var record = episodes[id] ?? EpisodeRecord(at: nowMs, deviceId: deviceId)
        record.progressSec = sec
        episodes[id] = record
    }
    var lastPlayed: StampedLastPlayed? = nil
    if let showId = local.lastPlayedShowId, let ep = local.lastPlayedEpisode {
        lastPlayed = StampedLastPlayed(at: nowMs, deviceId: deviceId,
                             value: LastPlayedValue(showId: showId, episodeId: ep.id, episode: nil))
    }
    return SyncStateV2(
        version: 2, shows: shows, episodes: episodes,
        mergedSeedIds: Set(local.mergedSeedIds).sorted(),
        lastPlayed: lastPlayed,
        speed: Stamped(at: nowMs, deviceId: deviceId, value: local.speed))
}

// MARK: - Diff (podcastSyncLogic.ts diffToSyncDoc)

func diffToSyncDoc(prev: SyncStateV2, local: LocalPodcastState,
                   deviceId: String, nowMs: Double) -> SyncStateV2 {
    var shows: [String: ShowRecord] = [:]
    var localIds = Set<String>()
    for show in local.shows {
        localIds.insert(show.id)
        let before = prev.shows[show.id]
        let unchanged = before?.subscribed == true
            && before?.feedUrl == show.feedUrl
            && before?.title == show.title
            && before?.author == show.author
            && before?.artworkUrl == show.artworkUrl
            && before?.appleCollectionId == show.appleCollectionId
        let checked = max(before?.lastCheckedAt ?? 0, show.lastCheckedAtMs ?? 0)
        shows[show.id] = ShowRecord(
            at: unchanged ? before!.at : nowMs,
            deviceId: unchanged ? before!.deviceId : deviceId,
            subscribed: true, feedUrl: show.feedUrl, title: show.title,
            author: show.author, artworkUrl: show.artworkUrl,
            appleCollectionId: show.appleCollectionId,
            seenEpisodeIds: Array(Set(
                (before?.seenEpisodeIds ?? []) + show.seenEpisodeIds)
                .sorted().suffix(150)),
            lastCheckedAt: checked == 0 ? nil : checked)
    }
    for (id, before) in prev.shows where !localIds.contains(id) {
        // Removed locally: tombstone. Already tombstone: keep stamp.
        if before.subscribed {
            var tombstone = before
            tombstone.subscribed = false
            tombstone.at = nowMs
            tombstone.deviceId = deviceId
            shows[id] = tombstone
        } else {
            shows[id] = before
        }
    }

    let playedSet = Set(local.playedIds)
    var episodes: [String: EpisodeRecord] = [:]
    let episodeIds = Set(prev.episodes.keys)
        .union(playedSet).union(local.progress.keys)
    for id in episodeIds {
        let before = prev.episodes[id]
        let played: Bool? = playedSet.contains(id) ? true
            : before?.played == true ? false : before?.played
        let playedChanged = played != before?.played
        let progressSec = local.progress[id] ?? before?.progressSec
        let progressChanged = progressSec != before?.progressSec
        if played == nil && progressSec == nil { continue }
        episodes[id] = EpisodeRecord(
            at: (playedChanged || progressChanged) ? nowMs : (before?.at ?? nowMs),
            deviceId: (playedChanged || progressChanged)
                ? deviceId : (before?.deviceId ?? deviceId),
            played: played,
            progressSec: progressSec,
            playedAt: played == nil ? nil
                : playedChanged ? nowMs : (before?.playedAt ?? before?.at ?? nowMs),
            progressAt: progressSec == nil ? nil
                : progressChanged ? nowMs : (before?.progressAt ?? before?.at ?? nowMs))
    }

    var localLast: LastPlayedValue? = nil
    if let showId = local.lastPlayedShowId, let ep = local.lastPlayedEpisode {
        localLast = LastPlayedValue(
            showId: showId, episodeId: ep.id,
            episode: EpisodeSnapshot(
                title: ep.title, audioUrl: ep.audioUrl,
                publishedAt: ep.publishedAt, durationSec: ep.durationSec,
                artworkUrl: ep.artworkUrl, transcriptUrl: ep.transcriptUrl,
                transcriptType: ep.transcriptType))
    }
    let prevLast = prev.lastPlayed
    let lastUnchanged = (prevLast?.value?.showId) == (localLast?.showId)
        && (prevLast?.value?.episodeId) == (localLast?.episodeId)
    let lastPlayed: StampedLastPlayed?
    if lastUnchanged, let prevLast {
        lastPlayed = StampedLastPlayed(at: prevLast.at, deviceId: prevLast.deviceId,
                             value: localLast ?? prevLast.value)
    } else if localLast != nil || prevLast != nil {
        lastPlayed = StampedLastPlayed(at: nowMs, deviceId: deviceId, value: localLast)
    } else {
        lastPlayed = nil
    }

    let speed: Stamped<Double>? = (prev.speed?.value == local.speed)
        ? prev.speed
        : Stamped(at: nowMs, deviceId: deviceId, value: local.speed)

    return SyncStateV2(
        version: 2, shows: shows, episodes: episodes,
        mergedSeedIds: Set(prev.mergedSeedIds + local.mergedSeedIds).sorted(),
        lastPlayed: lastPlayed, speed: speed)
}

// MARK: - Apply (podcastSyncLogic.ts applySyncDoc)

func applySyncDoc(_ doc: SyncStateV2, to local: LocalPodcastState) -> LocalPodcastState {
    var out = local
    let subscribed = doc.shows.filter { $0.value.subscribed }
    let localOrder = local.shows.map(\.id).filter { subscribed[$0] != nil }
    let newIds = subscribed.keys.filter { id in !local.shows.contains { $0.id == id } }
        .sorted()
    out.shows = (localOrder + newIds).map { id in
        let s = subscribed[id]!
        return LocalShow(
            id: id, title: s.title, author: s.author, feedUrl: s.feedUrl,
            artworkUrl: s.artworkUrl, appleCollectionId: s.appleCollectionId,
            lastCheckedAtMs: s.lastCheckedAt, seenEpisodeIds: s.seenEpisodeIds)
    }
    out.playedIds = doc.episodes
        .filter { $0.value.played == true }
        .sorted { ($0.value.playedAt ?? $0.value.at) < ($1.value.playedAt ?? $1.value.at) }
        .map(\.key)
    if out.playedIds.count > 2000 { out.playedIds = Array(out.playedIds.suffix(2000)) }
    out.progress = doc.episodes.reduce(into: [:]) { acc, pair in
        if let sec = pair.value.progressSec, sec > 0 { acc[pair.key] = sec }
    }
    out.mergedSeedIds = doc.mergedSeedIds
    out.speed = doc.speed?.value ?? local.speed
    if let docLast = doc.lastPlayed?.value {
        if let ep = docLast.episode {
            out.lastPlayedShowId = docLast.showId
            out.lastPlayedEpisode = LocalEpisodeSnapshot(
                id: docLast.episodeId, title: ep.title, audioUrl: ep.audioUrl,
                publishedAt: ep.publishedAt, durationSec: ep.durationSec,
                artworkUrl: ep.artworkUrl, transcriptUrl: ep.transcriptUrl,
                transcriptType: ep.transcriptType)
        } else if local.lastPlayedEpisode?.id != docLast.episodeId {
            out.lastPlayedShowId = nil
            out.lastPlayedEpisode = nil
        }
    } else {
        out.lastPlayedShowId = nil
        out.lastPlayedEpisode = nil
    }
    return out
}
