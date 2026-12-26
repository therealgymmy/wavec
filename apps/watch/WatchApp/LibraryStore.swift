import Foundation

/// Music library state: cached metadata (disk, no signed URLs) +
/// in-memory signed URLs (memory only, re-signed at play/download).
@MainActor
final class LibraryStore: ObservableObject {
    @Published private(set) var tracks: [Track] = []
    @Published private(set) var playlists: [LibraryPlaylist] = []
    @Published private(set) var lastRefreshedAt: Date?
    @Published private(set) var isRefreshing = false
    @Published var refreshError: String?

    /// key -> signed URL. Memory only; never persisted, never logged.
    /// @Published: artwork URLs arriving after refresh must
    /// invalidate playlist/track rows (build 3 playlist covers
    /// stayed placeholders because this was a plain dictionary
    /// read through a non-observed nested object).
    @Published private(set) var signedUrls: [String: URL] = [:]

    private let api: APIClient
    init(api: APIClient) { self.api = api }

    var trackById: [String: Track] {
        Dictionary(tracks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    func tracks(in playlist: LibraryPlaylist) -> [Track] {
        let byId = trackById
        return playlist.trackIds.compactMap { byId[$0] }
    }

    /// Playlist-ordered unique track ids: the auto-cache priority order.
    var autoCacheOrder: [String] {
        var seen = Set<String>()
        var order: [String] = []
        for playlist in playlists {
            for id in playlist.trackIds where seen.insert(id).inserted {
                order.append(id)
            }
        }
        for track in tracks where seen.insert(track.id).inserted {
            order.append(track.id)
        }
        return order
    }

#if DEBUG
    /// DEBUG mock playlist covers (generated PNG data by playlist
    /// id) so screenshots prove cover rendering without network.
    @Published private(set) var mockCoverData: [String: Data] = [:]
    func seedMock(tracks: [Track], playlists: [LibraryPlaylist],
                  coverData: [String: Data] = [:]) {
        self.tracks = tracks
        self.playlists = playlists
        self.mockCoverData = coverData
        lastRefreshedAt = Date()
    }
#endif

    /// Deterministic playlist cover track: first track in playlist
    /// order that has artwork (stable across renders/launches).
    func coverTrack(for playlist: LibraryPlaylist) -> Track? {
        let list = tracks(in: playlist)
        guard let idx = QueueLogic.coverIndex(
            artworkKeys: list.map(\.artworkKey)) else { return nil }
        return list[idx]
    }

    func coverArtworkUrl(for playlist: LibraryPlaylist) -> URL? {
        coverTrack(for: playlist).flatMap { artworkUrl(for: $0) }
    }

    /// Stable disk-cache identity for a track's artwork (hash of
    /// artworkKey). This is what lets covers render after relaunch
    /// / offline, when no signed URL exists in memory.
    func artworkIdentity(for track: Track) -> ArtworkIdentity? {
        ArtworkIdentity.music(artworkKey: track.artworkKey)
    }

    func coverArtworkIdentity(for playlist: LibraryPlaylist)
        -> ArtworkIdentity? {
        coverTrack(for: playlist).flatMap { artworkIdentity(for: $0) }
    }

    /// Every unique music artwork key in the library (58 tracks,
    /// shared art deduped) for background thumbnail prefetch.
    var uniqueArtworkKeys: [String] {
        var seen = Set<String>()
        return tracks.compactMap(\.artworkKey)
            .filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    /// Artwork keys whose thumbnail is not yet on disk. Only these
    /// need signing; cached covers never re-sign just to render.
    func missingArtworkKeys(cache: ArtworkCacheStore) -> [String] {
        uniqueArtworkKeys.filter { key in
            guard let identity = ArtworkIdentity.music(artworkKey: key)
            else { return false }
            return !cache.hasCachedFile(identity)
        }
    }

    /// Prefetch requests for keys that currently have a signed URL.
    func artworkRequests(forKeys keys: [String]) -> [ArtworkRequest] {
        keys.compactMap { key in
            guard let identity = ArtworkIdentity.music(artworkKey: key),
                  let url = signedUrls[key] else { return nil }
            return ArtworkRequest(identity: identity, url: url)
        }
    }

    func coverArtworkData(for playlist: LibraryPlaylist) -> Data? {
#if DEBUG
        return mockCoverData[playlist.id]
#else
        return nil
#endif
    }

    /// Unique cover artwork keys across playlists, for one batch
    /// sign after refresh (manifest may omit/expire artwork URLs;
    /// covers must not depend on playing the playlist first).
    var coverArtworkKeys: [String] {
        var seen = Set<String>()
        return playlists.compactMap { coverTrack(for: $0)?.artworkKey }
            .filter { seen.insert($0).inserted }
    }

    func loadCache() {
        guard let cached = Storage.readJSON(
            CachedLibrary.self, from: Storage.libraryCacheFile) else { return }
        tracks = StateSanitize.dedupeById(cached.tracks) { $0.id }
        playlists = StateSanitize.dedupeById(cached.playlists) { $0.id }
            .map { playlist in
                var cleaned = playlist
                cleaned.trackIds = StateSanitize.dedupeStrings(
                    playlist.trackIds)
                return cleaned
            }
        lastRefreshedAt = cached.savedAt
    }

    /// GET /v2/library. Signed URLs from the manifest seed the in-memory
    /// map; only metadata is persisted (CachedLibrary has no URL fields).
    func refresh(config: PairingConfig, token: String) async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            let manifest = try await api.fetchLibrary(config: config, token: token)
            var newTracks: [Track] = []
            for entry in manifest.tracks where !entry.key.isEmpty {
                newTracks.append(Track(
                    id: entry.id, title: entry.title,
                    artist: entry.artist ?? "Unknown artist",
                    albumTitle: entry.albumTitle,
                    durationSec: entry.durationSec, key: entry.key,
                    artworkKey: entry.artworkKey, sizeBytes: entry.sizeBytes,
                    sourceId: entry.sourceId, sourceUrl: entry.sourceUrl,
                    publishedAt: entry.publishedAt))
                if let stream = entry.streamUrl, let url = URL(string: stream) {
                    signedUrls[entry.key] = url
                }
                if let artworkKey = entry.artworkKey,
                   let artwork = entry.artworkUrl, let url = URL(string: artwork) {
                    signedUrls[artworkKey] = url
                }
            }
            let dedupedTracks = StateSanitize.dedupeById(newTracks) { $0.id }
            let knownIds = Set(dedupedTracks.map(\.id))
            let newPlaylists = StateSanitize.dedupeById(
                manifest.playlists ?? []) { $0.id }
            .map { playlist in
                var cleaned = playlist
                var seen = Set<String>()
                cleaned.trackIds = playlist.trackIds.filter {
                    knownIds.contains($0) && seen.insert($0).inserted
                }
                return cleaned
            }
            tracks = dedupedTracks
            playlists = newPlaylists
            // Batch-sign playlist cover keys in one request only
            // when the thumbnail is not already on disk (build 7
            // persistent artwork cache): cached covers render
            // offline with no signed URL at all. Full-library
            // artwork prefetch is sequenced by AppState after
            // refresh so it cannot compete with urgent sync.
            let missingCovers = coverArtworkKeys.filter { key in
                guard let identity =
                        ArtworkIdentity.music(artworkKey: key)
                else { return false }
                return !ArtworkCacheStore.shared.hasCachedFile(identity)
            }
            await ensureSigned(config: config, token: token,
                               keys: missingCovers)
            lastRefreshedAt = Date()
            refreshError = nil
            Storage.writeJSON(
                CachedLibrary(savedAt: Date(), tracks: dedupedTracks,
                              playlists: newPlaylists),
                to: Storage.libraryCacheFile)
        } catch let error as APIClient.APIError {
            // Keep showing the cached library; surface the reason small.
            refreshError = error.userMessage
        } catch {
            refreshError = "Library refresh failed."
        }
    }

    /// Signed URL for a media key, re-signing when stale/unknown.
    /// `force` after a 401 from AVPlayer/download.
    func signedUrl(config: PairingConfig, token: String, key: String,
                   force: Bool = false) async -> URL? {
        if !force, let existing = signedUrls[key],
           !SignedURL.needsResign(url: existing, now: Date()) {
            return existing
        }
        guard let fresh = try? await api.sign(
            config: config, token: token, keys: [key]) else {
            return signedUrls[key] // stale beats nothing; player may 401 -> retry path
        }
        for (k, v) in fresh { signedUrls[k] = v }
        return signedUrls[key]
    }

    /// Batch re-sign a queue's keys in one request (quota: 1 req/queue,
    /// not 1/track). Only keys that are stale/missing are sent.
    func ensureSigned(config: PairingConfig, token: String,
                      keys: [String], force: Bool = false) async {
        let stale = keys.filter {
            force || SignedURL.needsResign(url: signedUrls[$0], now: Date())
        }
        guard !stale.isEmpty,
              let fresh = try? await api.sign(
                config: config, token: token, keys: stale)
        else { return }
        for (k, v) in fresh { signedUrls[k] = v }
    }

    func cachedSignedUrl(forKey key: String) -> URL? { signedUrls[key] }

    func artworkUrl(for track: Track) -> URL? {
        track.artworkKey.flatMap { signedUrls[$0] }
    }

    func clearSignedUrls() { signedUrls.removeAll() }
}
