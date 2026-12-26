import Foundation

// Wire models mirroring ~/workspace/wavec-app contracts:
//  - src/types.ts LibraryManifest / LibraryManifestTrack
//  - shared/protocol.ts LibraryPlaylist
// Signed URLs (streamUrl/artworkUrl) exist ONLY in memory after a fetch.
// The persisted cache type (CachedLibrary) has no URL fields at all, so a
// signed URL cannot be written to disk by construction.

struct LibraryPlaylist: Codable, Identifiable, Equatable {
    var id: String
    var title: String
    var description: String?
    var trackIds: [String]
    var sourceUrl: String?
    var updatedAt: String?
}

struct Track: Codable, Identifiable, Equatable {
    var id: String
    var title: String
    var artist: String
    var albumTitle: String?
    var durationSec: Double?
    /// R2 object key, e.g. "tracks/carefree.mp3". Re-signed at play time.
    var key: String
    var artworkKey: String?
    var sizeBytes: Int64?
    var sourceId: String?
    var sourceUrl: String?
    var publishedAt: String?

    /// watchOS AVPlayer cannot play FLAC/Ogg/Opus. Library is all MP3
    /// today (feasibility doc); filter defensively so a future format
    /// shows as unavailable instead of failing silently at play time.
    var isWatchPlayable: Bool {
        let ext = (key as NSString).pathExtension.lowercased()
        return ["mp3", "m4a", "aac", "wav", "caf"].contains(ext)
    }
}

/// One manifest entry as served by GET /v2/library (signed URLs attached).
struct ManifestTrack: Decodable {
    var id: String
    var title: String
    var artist: String?
    var albumTitle: String?
    var durationSec: Double?
    var key: String
    var artworkKey: String?
    var artworkUrl: String?
    var streamUrl: String?
    var sizeBytes: Int64?
    var sourceId: String?
    var sourceUrl: String?
    var publishedAt: String?
    // waveformPeaks deliberately not decoded: ~1/3 of payload, useless
    // at watch size, quota/battery cost to parse.
}

struct LibraryManifest: Decodable {
    var version: Int
    var generatedAt: String?
    var tracks: [ManifestTrack]
    var playlists: [LibraryPlaylist]?
}

/// Persisted library metadata. No stream/artwork URLs — re-sign via
/// POST /v2/media/sign at play/download time (12 h TTL).
struct CachedLibrary: Codable {
    var savedAt: Date
    var tracks: [Track]
    var playlists: [LibraryPlaylist]
}

struct PairingConfig: Codable, Equatable {
    var backendUrl: String
    var principalId: String
    var kind: String
    var name: String
    var scopes: [String]
    // deviceToken is NOT here: it lives only in Keychain (KeychainStore).
}

struct Episode: Identifiable, Equatable {
    var id: String
    var showId: String
    var title: String
    var audioUrl: String
    var publishedAt: String
    var durationSec: Double?
    var artworkUrl: String?
    var episodeDescription: String?
}

struct Show: Identifiable, Equatable {
    var id: String
    var title: String
    var author: String
    var feedUrl: String
    var artworkUrl: String?
}
