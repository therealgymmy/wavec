import Foundation

/// Podcast state + sync. Sync-doc-first: shows and Continue Listening
/// render from the merged sync document with zero feed fetches. A feed
/// is fetched only when the owner opens that one show (never all 26 —
/// phone records 25 feeds = 54 MB; watch radio/battery cannot).
/// Cadence: sync on launch/foreground, every 60 s while a podcast
/// plays, and flush on pause/finish. No 5 s phone cadences.
@MainActor
final class PodcastStore: ObservableObject {
    @Published private(set) var local = LocalPodcastState()
    @Published private(set) var episodesByShow: [String: [Episode]] = [:]
    /// Newest <=3 episodes per show from bounded feed-head
    /// fetches, persisted so Recent Episodes renders offline
    /// and on launch without fetching 26 full feeds.
    @Published private(set) var recentByShow: [String: [Episode]] = [:]
    @Published private(set) var recentRefreshing = false
    private var lastRecentRefreshAt: Date?
    @Published private(set) var loadingShowId: String?
    @Published var feedError: String?
    @Published private(set) var lastSyncAt: Date?

    private struct Persisted: Codable {
        var shows: [PersistedShow]
        var progress: [String: Double]
        var playedIds: [String]
        var mergedSeedIds: [String]
        var speed: Double
        var lastPlayedShowId: String?
        var lastPlayedEpisode: PersistedEpisode?
        var syncDoc: SyncStateV2?
        var syncVersion: Int
        var principalId: String?
        // Build 8, optional so build-7 files decode unchanged.
        var recentEpisodes: [PersistedRecentEpisode]?
        var lastRecentRefreshAtMs: Double?
    }
    private struct PersistedRecentEpisode: Codable {
        var showId: String; var id: String; var title: String
        var audioUrl: String; var publishedAt: String
        var durationSec: Double?; var artworkUrl: String?
    }
    private struct PersistedShow: Codable {
        var id: String; var title: String; var author: String
        var feedUrl: String; var artworkUrl: String?
        var appleCollectionId: Double?; var lastCheckedAtMs: Double?
        var seenEpisodeIds: [String]
    }
    private struct PersistedEpisode: Codable {
        var id: String; var title: String; var audioUrl: String
        var publishedAt: String; var durationSec: Double?
        var artworkUrl: String?; var transcriptUrl: String?
        var transcriptType: String?
    }

    private var lastAppliedDoc: SyncStateV2?
    private var syncVersion = 0
    private var syncPrincipalId: String?
    private var syncInFlight = false
    private var periodicTask: Task<Void, Never>?

    private let api: APIClient
    init(api: APIClient) { self.api = api }

    var shows: [Show] {
        local.shows.map {
            Show(id: $0.id, title: $0.title, author: $0.author,
                 feedUrl: $0.feedUrl, artworkUrl: $0.artworkUrl)
        }
    }

    var continueListening: (show: Show, episode: Episode, progress: Double)? {
        guard let showId = local.lastPlayedShowId,
              let ep = local.lastPlayedEpisode,
              let show = shows.first(where: { $0.id == showId }),
              !local.playedIds.contains(ep.id)
        else { return nil }
        let episode = Episode(
            id: ep.id, showId: showId, title: ep.title,
            audioUrl: ep.audioUrl, publishedAt: ep.publishedAt,
            durationSec: ep.durationSec, artworkUrl: ep.artworkUrl,
            episodeDescription: nil)
        return (show, episode, local.progress[ep.id] ?? 0)
    }

#if DEBUG
    func seedMock(local: LocalPodcastState,
                  episodesByShow: [String: [Episode]],
                  recentByShow: [String: [Episode]] = [:]) {
        self.local = local
        self.episodesByShow = episodesByShow
        self.recentByShow = recentByShow
        lastSyncAt = Date()
    }
#endif

    /// Recent Episodes across all synced shows (the owner Dec 25:
    /// Continue -> Recent -> Shows on Podcasts home).
    var recentEpisodes: [(show: Show, episode: Episode)] {
        var byId: [String: (Show, Episode)] = [:]
        var candidates: [RecentEpisodesLogic.Candidate] = []
        for show in shows {
            let pool = (recentByShow[show.id] ?? [])
                + (episodesByShow[show.id] ?? [])
            for ep in pool where byId[ep.id] == nil {
                byId[ep.id] = (show, ep)
                candidates.append(.init(
                    id: ep.id, showId: show.id,
                    publishedAt: ep.publishedAt))
            }
        }
        return RecentEpisodesLogic.select(candidates, now: Date())
            .compactMap { byId[$0] }
            .map { (show: $0.0, episode: $0.1) }
    }

    func progress(for episodeId: String) -> Double {
        local.progress[episodeId] ?? 0
    }
    func isPlayed(_ episodeId: String) -> Bool {
        local.playedIds.contains(episodeId)
    }

    // MARK: - Persistence

    func loadLocal() {
        guard let saved = Storage.readJSON(
            Persisted.self, from: Storage.podcastLocalFile) else { return }
        local = LocalPodcastState(
            shows: StateSanitize.dedupeById(saved.shows) { $0.id }.map {
                LocalShow(id: $0.id, title: $0.title, author: $0.author,
                          feedUrl: $0.feedUrl, artworkUrl: $0.artworkUrl,
                          appleCollectionId: $0.appleCollectionId,
                          lastCheckedAtMs: $0.lastCheckedAtMs,
                          seenEpisodeIds: $0.seenEpisodeIds)
            },
            lastPlayedShowId: saved.lastPlayedShowId,
            lastPlayedEpisode: saved.lastPlayedEpisode.map {
                LocalEpisodeSnapshot(
                    id: $0.id, title: $0.title, audioUrl: $0.audioUrl,
                    publishedAt: $0.publishedAt, durationSec: $0.durationSec,
                    artworkUrl: $0.artworkUrl,
                    transcriptUrl: $0.transcriptUrl,
                    transcriptType: $0.transcriptType)
            },
            progress: StateSanitize.progress(saved.progress),
            playedIds: StateSanitize.dedupeStrings(saved.playedIds),
            mergedSeedIds: StateSanitize.dedupeStrings(saved.mergedSeedIds),
            speed: StateSanitize.speed(saved.speed))
        lastAppliedDoc = saved.syncDoc
        syncVersion = saved.syncVersion
        syncPrincipalId = saved.principalId
        recentByShow = Dictionary(grouping: saved.recentEpisodes ?? [],
                                  by: \.showId).mapValues { rows in
            rows.map {
                Episode(id: $0.id, showId: $0.showId, title: $0.title,
                        audioUrl: $0.audioUrl,
                        publishedAt: $0.publishedAt,
                        durationSec: $0.durationSec,
                        artworkUrl: $0.artworkUrl,
                        episodeDescription: nil)
            }
        }
        if let ms = saved.lastRecentRefreshAtMs {
            lastRecentRefreshAt = Date(
                timeIntervalSince1970: ms / 1000)
        }
    }

    private func persist() {
        let saved = Persisted(
            shows: local.shows.map {
                PersistedShow(id: $0.id, title: $0.title, author: $0.author,
                              feedUrl: $0.feedUrl, artworkUrl: $0.artworkUrl,
                              appleCollectionId: $0.appleCollectionId,
                              lastCheckedAtMs: $0.lastCheckedAtMs,
                              seenEpisodeIds: $0.seenEpisodeIds)
            },
            progress: local.progress, playedIds: local.playedIds,
            mergedSeedIds: local.mergedSeedIds, speed: local.speed,
            lastPlayedShowId: local.lastPlayedShowId,
            lastPlayedEpisode: local.lastPlayedEpisode.map {
                PersistedEpisode(
                    id: $0.id, title: $0.title, audioUrl: $0.audioUrl,
                    publishedAt: $0.publishedAt, durationSec: $0.durationSec,
                    artworkUrl: $0.artworkUrl,
                    transcriptUrl: $0.transcriptUrl,
                    transcriptType: $0.transcriptType)
            },
            syncDoc: lastAppliedDoc, syncVersion: syncVersion,
            principalId: syncPrincipalId,
            recentEpisodes: recentByShow.values.flatMap { eps in
                eps.map {
                    PersistedRecentEpisode(
                        showId: $0.showId, id: $0.id, title: $0.title,
                        audioUrl: $0.audioUrl,
                        publishedAt: $0.publishedAt,
                        durationSec: $0.durationSec,
                        artworkUrl: $0.artworkUrl)
                }
            },
            lastRecentRefreshAtMs: lastRecentRefreshAt.map {
                $0.timeIntervalSince1970 * 1000
            })
        Storage.writeJSON(saved, to: Storage.podcastLocalFile)
    }

    // MARK: - Local mutations (sync later, coalesced)

    func recordProgress(episode: Episode, showId: String, position: Double) {
        if position > 1 {
            local.progress[episode.id] = position
        }
        local.lastPlayedShowId = showId
        local.lastPlayedEpisode = LocalEpisodeSnapshot(
            id: episode.id, title: episode.title, audioUrl: episode.audioUrl,
            publishedAt: episode.publishedAt, durationSec: episode.durationSec,
            artworkUrl: episode.artworkUrl, transcriptUrl: nil,
            transcriptType: nil)
        persist()
    }

    func markPlayed(episodeId: String, played: Bool = true) {
        if played {
            if !local.playedIds.contains(episodeId) {
                local.playedIds.append(episodeId)
            }
            local.progress.removeValue(forKey: episodeId)
        } else {
            local.playedIds.removeAll { $0 == episodeId }
        }
        persist()
    }

    func setSpeed(_ speed: Double) {
        local.speed = min(max(speed, 0.8), 2.0)
        persist()
    }

    // MARK: - Sync round (pull -> merge -> push), podcastSync.ts port

    func syncNow(config: PairingConfig, token: String) async {
        guard !syncInFlight else { return }
        syncInFlight = true
        defer { syncInFlight = false }
        do {
            let server = try await api.fetchPodcastSync(
                config: config, token: token)
            let nowMs = Date().timeIntervalSince1970 * 1000
            let candidate: SyncStateV2
            if let meta = lastAppliedDoc, syncPrincipalId == config.principalId {
                // Descendant path: removals are deliberate tombstones.
                candidate = mergeSyncState(server.state, diffToSyncDoc(
                    prev: meta, local: local,
                    deviceId: config.principalId, nowMs: nowMs))
            } else {
                // FIRST SYNC UNION: a fresh watch must never tombstone
                // the owner's existing library. Merge, never diff.
                candidate = mergeSyncState(server.state, migrateLocalToSyncDoc(
                    local, deviceId: config.principalId, nowMs: nowMs))
            }
            // Skip the PUT when merge changed nothing (quota + rows).
            let merged: SyncEnvelopeLike
            if candidate == server.state {
                merged = SyncEnvelopeLike(version: server.version ?? syncVersion,
                                          state: server.state)
            } else {
                let put = try await api.putPodcastSync(
                    config: config, token: token, state: candidate)
                merged = SyncEnvelopeLike(version: put.version ?? 0,
                                          state: put.state)
            }
            local = applySyncDoc(merged.state, to: local)
            lastAppliedDoc = merged.state
            syncVersion = merged.version
            syncPrincipalId = config.principalId
            lastSyncAt = Date()
            persist()
        } catch {
            // Offline-first: keep local state, retry next cadence.
        }
    }

    private struct SyncEnvelopeLike {
        var version: Int
        var state: SyncStateV2
    }

    /// 60 s cadence while playing; caller starts/stops with playback.
    func startPeriodicSync(config: PairingConfig, token: String) {
        stopPeriodicSync()
        periodicTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 60_000_000_000)
                guard !Task.isCancelled else { break }
                await self?.syncNow(config: config, token: token)
            }
        }
    }

    func stopPeriodicSync() {
        periodicTask?.cancel()
        periodicTask = nil
    }

    func forgetSyncMeta() {
        lastAppliedDoc = nil
        syncVersion = 0
        syncPrincipalId = nil
        persist()
    }

    // MARK: - Single-feed RSS on open

    func loadEpisodes(for show: Show, force: Bool = false) async {
        if !force, episodesByShow[show.id] != nil { return }
        guard loadingShowId != show.id else { return }
        loadingShowId = show.id
        feedError = nil
        defer { loadingShowId = nil }
        guard let url = URL(string: show.feedUrl), url.scheme == "https" else {
            feedError = "Feed is not HTTPS."
            return
        }
        do {
            var request = URLRequest(url: url)
            request.timeoutInterval = 20
            request.setValue("WaveCWatch/1.0", forHTTPHeaderField: "User-Agent")
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode)
            else { feedError = "Feed fetch failed."; return }
            // Cap parse cost: feeds can be megabytes; episodes list
            // only needs the newest ~120 items (parser stops there).
            let episodes = RSSParser.parse(data: data, show: show, limit: 120)
            episodesByShow[show.id] = episodes
            if !episodes.isEmpty {
                recentByShow[show.id] = Array(episodes.prefix(3))
            }
            if episodes.isEmpty { feedError = "No playable episodes in feed." }
            if let idx = local.shows.firstIndex(where: { $0.id == show.id }) {
                local.shows[idx].lastCheckedAtMs =
                    Date().timeIntervalSince1970 * 1000
                let seen = Set(local.shows[idx].seenEpisodeIds)
                    .union(episodes.map(\.id))
                local.shows[idx].seenEpisodeIds = Array(seen.sorted().suffix(150))
                persist()
            }
        } catch {
            feedError = "Can't reach feed. Check connection."
        }
    }

    /// Bounded Recent refresh: fetch only the head of each
    /// feed (stop after 3 complete items or 384 KB, whichever
    /// first), 3 shows at a time, at most every 6 hours.
    /// Full feeds are megabytes each; 26 of them would burn
    /// cellular/battery. Failures keep the persisted heads.
    func refreshRecentIfStale(force: Bool = false) async {
        guard !recentRefreshing, !shows.isEmpty else { return }
        if !force, let last = lastRecentRefreshAt,
           Date().timeIntervalSince(last) < 6 * 3600 { return }
        recentRefreshing = true
        defer { recentRefreshing = false }
        let allShows = shows
        var index = 0
        while index < allShows.count {
            let batch = Array(allShows[index..<min(index + 3,
                                                    allShows.count)])
            index += batch.count
            await withTaskGroup(
                of: (String, [Episode])?.self
            ) { group in
                for show in batch {
                    group.addTask {
                        guard let eps = await Self.fetchFeedHead(
                            show: show), !eps.isEmpty
                        else { return nil }
                        return (show.id, eps)
                    }
                }
                for await result in group {
                    if let (showId, eps) = result {
                        recentByShow[showId] = eps
                    }
                }
            }
        }
        lastRecentRefreshAt = Date()
        persist()
    }

    private static func fetchFeedHead(show: Show) async -> [Episode]? {
        guard let url = URL(string: show.feedUrl),
              url.scheme == "https" else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        request.setValue("WaveCWatch/1.0",
                         forHTTPHeaderField: "User-Agent")
        do {
            let (bytes, response) = try await URLSession.shared
                .bytes(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode)
            else { return nil }
            var data = Data()
            data.reserveCapacity(65_536)
            let itemEnd = Data("</item>".utf8)
            var items = 0
            for try await byte in bytes {
                data.append(byte)
                if data.count >= 384 * 1024 { break }
                // Cheap completion check on the tail only.
                if byte == UInt8(ascii: ">"),
                   data.count >= itemEnd.count,
                   data.suffix(itemEnd.count) == itemEnd {
                    items += 1
                    if items >= 3 { break }
                }
            }
            let episodes = RSSParser.parse(data: data, show: show,
                                           limit: 3)
            return episodes.isEmpty ? nil : episodes
        } catch {
            return nil
        }
    }
}

/// Minimal RSS 2.0 / iTunes podcast parser. Episode id matches the
/// phone exactly (src/podcast/podcast.ts parseFeed):
/// `ep-<showId>-<guid or audioUrl>` truncated to 200 chars, and
/// publishedAt normalized to ISO-8601 — otherwise progress/played
/// sync would not join up across devices.
enum RSSParser {
    static func parse(data: Data, show: Show, limit: Int) -> [Episode] {
        let delegate = Delegate(show: show, limit: limit)
        let parser = XMLParser(data: data)
        parser.delegate = delegate
        parser.shouldProcessNamespaces = false
        _ = parser.parse()
        return delegate.episodes
    }

    private final class Delegate: NSObject, XMLParserDelegate {
        let show: Show
        let limit: Int
        var episodes: [Episode] = []
        private var inItem = false
        private var currentElement = ""
        private var text = ""
        private var title = "", guid = "", pubDate = "", duration = ""
        private var enclosureUrl = "", itemArtwork = "", itemDescription = ""
        private var channelArtwork = ""

        init(show: Show, limit: Int) {
            self.show = show
            self.limit = limit
        }

        func parser(_ parser: XMLParser, didStartElement elementName: String,
                    namespaceURI: String?, qualifiedName qName: String?,
                    attributes attributeDict: [String: String] = [:]) {
            currentElement = elementName
            text = ""
            if elementName == "item" {
                inItem = true
                title = ""; guid = ""; pubDate = ""; duration = ""
                enclosureUrl = ""; itemArtwork = ""; itemDescription = ""
            } else if elementName == "enclosure", inItem {
                enclosureUrl = attributeDict["url"] ?? ""
            } else if elementName == "itunes:image" {
                if inItem { itemArtwork = attributeDict["href"] ?? "" }
                else { channelArtwork = attributeDict["href"] ?? "" }
            }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            text += string
        }

        func parser(_ parser: XMLParser, didEndElement elementName: String,
                    namespaceURI: String?, qualifiedName qName: String?) {
            let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if inItem {
                switch elementName {
                case "title": title = value
                case "guid": guid = value
                case "pubDate": pubDate = value
                case "itunes:duration": duration = value
                case "description", "itunes:summary":
                    if itemDescription.isEmpty { itemDescription = value }
                case "item":
                    finishItem(parser)
                default: break
                }
            }
            text = ""
        }

        private func finishItem(_ parser: XMLParser) {
            inItem = false
            guard episodes.count < limit,
                  enclosureUrl.hasPrefix("https://"),
                  !title.isEmpty
            else { return }
            let guidOrUrl = guid.isEmpty ? enclosureUrl : guid
            let id = String("ep-\(show.id)-\(guidOrUrl)".prefix(200))
            episodes.append(Episode(
                id: id, showId: show.id, title: title,
                audioUrl: enclosureUrl,
                publishedAt: Self.isoDate(fromRFC822: pubDate),
                durationSec: Self.parseDuration(duration),
                artworkUrl: itemArtwork.isEmpty
                    ? (channelArtwork.isEmpty ? show.artworkUrl : channelArtwork)
                    : itemArtwork,
                episodeDescription: itemDescription.isEmpty ? nil : itemDescription))
            if episodes.count >= limit { parser.abortParsing() }
        }

        static func isoDate(fromRFC822 raw: String) -> String {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            for format in ["EEE, dd MMM yyyy HH:mm:ss Z",
                           "EEE, dd MMM yyyy HH:mm:ss zzz",
                           "dd MMM yyyy HH:mm:ss Z"] {
                formatter.dateFormat = format
                if let date = formatter.date(from: raw) {
                    return ISO8601DateFormatter().string(from: date)
                }
            }
            // Phone falls back to epoch ISO for unparseable dates.
            return ISO8601DateFormatter().string(
                from: Date(timeIntervalSince1970: 0))
        }

        static func parseDuration(_ raw: String) -> Double? {
            if let seconds = Double(raw) { return seconds }
            let parts = raw.split(separator: ":").compactMap { Double($0) }
            switch parts.count {
            case 3: return parts[0] * 3600 + parts[1] * 60 + parts[2]
            case 2: return parts[0] * 60 + parts[1]
            default: return nil
            }
        }
    }
}
