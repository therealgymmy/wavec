import Foundation

// Pure, Foundation-only logic. Unit-tested in Tests/PureLogicTests.swift
// on Mac; mirrored by Tools/test_pure_logic.py for VM verification.
// Keep this file free of SwiftUI/AVFoundation imports.

enum PairingCode {
    /// Crockford base32 alphabet used by the backend pairing codes.
    static let alphabet = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    /// Normalize what the owner types/scribbles on the watch: uppercase,
    /// strip dashes/spaces, map lookalikes O->0, I/L->1.
    /// Returns canonical "XXXXX-XXXXX" or nil if not a 10-char code.
    static func normalize(_ raw: String) -> String? {
        var chars: [Character] = []
        for ch in raw.uppercased() {
            switch ch {
            case "-", " ", "\t", "\n": continue
            case "O": chars.append("0")
            case "I", "L": chars.append("1")
            default: chars.append(ch)
            }
        }
        guard chars.count == 10, chars.allSatisfy({ alphabet.contains($0) }) else {
            return nil
        }
        return String(chars[0..<5]) + "-" + String(chars[5..<10])
    }

    static func isValid(_ raw: String) -> Bool { normalize(raw) != nil }

    /// Live formatting while typing/scribbling on the watch: uppercase,
    /// map lookalikes (O->0, I/L->1, matching server normalization),
    /// drop anything outside the Crockford alphabet, cap at 10 chars,
    /// and insert the dash after 5 so the owner never types it.
    static func formatPartial(_ raw: String) -> String {
        var chars: [Character] = []
        for ch in raw.uppercased() {
            let mapped: Character
            switch ch {
            case "O": mapped = "0"
            case "I", "L": mapped = "1"
            default: mapped = ch
            }
            guard alphabet.contains(mapped) else { continue }
            chars.append(mapped)
            if chars.count == 10 { break }
        }
        if chars.count <= 5 { return String(chars) }
        return String(chars[0..<5]) + "-" + String(chars[5...])
    }
}

enum BackendURL {
    /// No preset backend ships with the app. First run asks an adult
    /// to type the household's short handle once (e.g.
    /// "music.example.com"); the paired host is then persisted.
    static let defaultBackendUrl = ""

    /// Mirror of shared/protocol.ts validateBackendUrl: https only
    /// (http allowed for localhost dev), no credentials/query/fragment.
    /// Returns normalized origin+path without trailing slash.
    static func validate(_ raw: String) -> String? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // Short handle: bare hostname means https://<handle>.
        if !trimmed.contains("://"),
           trimmed.range(of: #"^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+(:[0-9]{1,5})?$"#,
                         options: .regularExpression) != nil {
            trimmed = "https://" + trimmed.lowercased()
        }
        guard let comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              let host = comps.host, !host.isEmpty,
              comps.user == nil, comps.password == nil,
              comps.query == nil, comps.fragment == nil
        else { return nil }
        let isLocal = host == "localhost" || host == "127.0.0.1"
        guard scheme == "https" || (isLocal && scheme == "http") else { return nil }
        var path = comps.path
        while path.hasSuffix("/") { path.removeLast() }
        let port = comps.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)\(path)"
    }
}

enum SignedURL {
    /// Signed media URLs carry exp=<unix ms> (backend SIGNED_MEDIA_TTL_MS
    /// = 12 h). Parse without ever logging the URL.
    static func expiry(of url: URL) -> Date? {
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let exp = comps.queryItems?.first(where: { $0.name == "exp" })?.value,
              let ms = Double(exp)
        else { return nil }
        return Date(timeIntervalSince1970: ms / 1000)
    }

    /// Re-sign when missing/unknown expiry or within `margin` of expiry.
    /// Unknown expiry is treated as stale: re-signing is one cheap
    /// request; a 401 mid-queue is a broken listening session.
    static func needsResign(url: URL?, now: Date, margin: TimeInterval = 600) -> Bool {
        guard let url, let exp = expiry(of: url) else { return true }
        return exp.timeIntervalSince(now) < margin
    }
}

struct CachedFileInfo: Equatable {
    var id: String
    var bytes: Int64
    var lastPlayedAt: Date?
    var isPlayed: Bool
    var isProtected: Bool // currently playing / lastPlayed episode / pinned
}

enum CachePolicy {
    /// Eviction order for podcast episode cache over budget:
    /// played episodes oldest-first, then unplayed oldest-first.
    /// Protected items are never evicted. Returns ids to delete so the
    /// remainder fits `budgetBytes` (or as close as protection allows).
    static func evictions(files: [CachedFileInfo], budgetBytes: Int64) -> [String] {
        var total = files.reduce(Int64(0)) { $0 + $1.bytes }
        guard total > budgetBytes else { return [] }
        let candidates = files
            .filter { !$0.isProtected }
            .sorted { a, b in
                if a.isPlayed != b.isPlayed { return a.isPlayed }
                return (a.lastPlayedAt ?? .distantPast) < (b.lastPlayedAt ?? .distantPast)
            }
        var out: [String] = []
        for file in candidates {
            if total <= budgetBytes { break }
            out.append(file.id)
            total -= file.bytes
        }
        return out
    }

    /// Whole-library auto-cache plan: download in playlist order
    /// (deduped), skipping already-downloaded, until the music budget
    /// would be exceeded. Unknown sizes count as `assumedBytes` so a
    /// manifest without sizeBytes cannot blow the budget silently.
    static func downloadPlan(
        orderedTrackIds: [String],
        sizes: [String: Int64],
        alreadyDownloaded: Set<String>,
        currentBytes: Int64,
        budgetBytes: Int64,
        assumedBytes: Int64 = 7_000_000
    ) -> (toDownload: [String], skippedOverBudget: [String]) {
        var seen = Set<String>()
        var projected = currentBytes
        var toDownload: [String] = []
        var skipped: [String] = []
        for id in orderedTrackIds {
            guard seen.insert(id).inserted, !alreadyDownloaded.contains(id) else { continue }
            let size = sizes[id] ?? assumedBytes
            if projected + size <= budgetBytes {
                toDownload.append(id)
                projected += size
            } else {
                skipped.append(id)
            }
        }
        return (toDownload, skipped)
    }
}

/// Music-sync state shown in Settings. `waiting` = jobs queued but no
/// bytes moving yet (system/network scheduling); `downloading` = at
/// least one transfer has written bytes. Non-discretionary background
/// sessions are still system-managed, so waiting is an honest state,
/// not a failure.
enum DownloadSyncState: String, Equatable {
    case idle, waiting, downloading, complete, error
}

/// Aggregate library-download progress for UI + telemetry.
/// `progressBytes` = on-disk library bytes + in-flight bytes, capped
/// at the library total; percent derives from bytes when the total
/// is known, else from track counts.
struct DownloadProgressSnapshot: Equatable {
    var downloadedCount: Int
    var totalCount: Int
    var downloadedBytes: Int64   // on disk, library tracks only
    var progressBytes: Int64     // downloadedBytes + in-flight, capped
    var totalBytes: Int64
    var activeCount: Int
    var queuedCount: Int

    var missingCount: Int { max(0, totalCount - downloadedCount) }
    var fraction: Double {
        if totalBytes > 0 {
            return min(1, max(0, Double(progressBytes) / Double(totalBytes)))
        }
        if totalCount > 0 {
            return min(1, Double(downloadedCount) / Double(totalCount))
        }
        return 0
    }
    var percent: Int { Int((fraction * 100).rounded()) }
}

/// Parsed `URLSessionTask.taskDescription`. Format (build 2 legacy
/// has no expected-bytes field; build 3 appends it):
///   "music|<trackId>|<fileName>[|<expectedBytes>]"
///   "episode|<episodeId>|<fileName>[|<expectedBytes>]"
/// Ids/file names never contain "|" (file names are sanitized by
/// Storage.safeFileName; ids are backend/episode ids). Parsing this
/// in delegate callbacks — instead of trusting in-memory bookkeeping
/// — is what lets a finished download survive an app relaunch that
/// happens before reattach bookkeeping runs.
struct DownloadJobDescriptor: Equatable {
    var kind: String        // "music" | "episode"
    var id: String
    var fileName: String
    var expectedBytes: Int64

    var taskDescription: String {
        "\(kind)|\(id)|\(fileName)|\(expectedBytes)"
    }

    static func parse(_ raw: String?) -> DownloadJobDescriptor? {
        guard let raw else { return nil }
        let parts = raw.split(separator: "|", maxSplits: 3,
                              omittingEmptySubsequences: false)
        guard parts.count == 3 || parts.count == 4 else { return nil }
        let kind = String(parts[0])
        guard kind == "music" || kind == "episode" else { return nil }
        let id = String(parts[1])
        let fileName = String(parts[2])
        guard !id.isEmpty, !fileName.isEmpty,
              !fileName.contains("/") else { return nil }
        var expected: Int64 = 0
        if parts.count == 4 {
            guard let value = Int64(parts[3]), value >= 0 else { return nil }
            expected = value
        }
        return DownloadJobDescriptor(
            kind: kind, id: id, fileName: fileName, expectedBytes: expected)
    }
}

enum DownloadSyncLogic {
    /// Small top-ups (a few new tracks) may ride the discretionary
    /// session and wait for charger/Wi-Fi; anything bigger — first
    /// sync, most of the library missing, or an explicit tap — goes
    /// urgent (non-discretionary). Build 2 put the whole 386 MB
    /// initial sync on a discretionary session, so it sat queued
    /// indefinitely with no visible progress.
    static let topUpMaxTracks = 3

    static func isUrgentSync(downloadedCount: Int, totalCount: Int,
                             missingCount: Int, explicit: Bool) -> Bool {
        if explicit { return missingCount > 0 }
        guard missingCount > 0 else { return false }
        if downloadedCount == 0 { return true }          // first sync
        if totalCount > 0, missingCount * 2 > totalCount { return true }
        return missingCount > topUpMaxTracks
    }

    static func snapshot(downloadedCount: Int, totalCount: Int,
                         downloadedBytes: Int64, totalBytes: Int64,
                         inFlightBytes: Int64,
                         activeCount: Int, queuedCount: Int)
        -> DownloadProgressSnapshot {
        let total = max(0, totalCount)
        let downloaded = total > 0
            ? min(max(0, downloadedCount), total)
            : max(0, downloadedCount)
        let diskBytes = max(0, downloadedBytes)
        var progress = diskBytes + max(0, inFlightBytes)
        if totalBytes > 0 { progress = min(progress, totalBytes) }
        return DownloadProgressSnapshot(
            downloadedCount: downloaded, totalCount: total,
            downloadedBytes: diskBytes, progressBytes: progress,
            totalBytes: max(0, totalBytes),
            activeCount: max(0, activeCount),
            queuedCount: max(0, queuedCount))
    }

    static func syncState(totalCount: Int, downloadedCount: Int,
                          activeCount: Int, queuedCount: Int,
                          hasError: Bool) -> DownloadSyncState {
        if totalCount > 0, downloadedCount >= totalCount { return .complete }
        if activeCount > 0 { return .downloading }
        if queuedCount > 0 { return .waiting }
        if hasError { return .error }
        return .idle
    }

    /// 401/403 self-heal budget: up to 3 re-sign retries per job per
    /// app session, backing off 5s / 30s / 120s. `failure` is
    /// 1-based (first failure -> 5s). Nil past the cap: surface the
    /// error and let Download now / next foreground retry fresh.
    static let maxAuthRetries = 3
    static func retryDelay(afterFailure failure: Int) -> TimeInterval? {
        switch failure {
        case 1: return 5
        case 2: return 30
        case 3: return 120
        default: return nil
        }
    }

    /// Telemetry progress snapshots: emit on first sight, every
    /// +10 percent, or after 60s if percent moved at all. Forced
    /// emits (background drain) always pass. Keeps a 58-track sync
    /// to ~11 progress events instead of one per chunk.
    static func shouldEmitProgress(lastPercent: Int?, lastEmitAt: Date?,
                                   now: Date, percent: Int,
                                   force: Bool = false) -> Bool {
        if force { return true }
        guard let lastPercent, let lastEmitAt else { return true }
        if abs(percent - lastPercent) >= 10 { return true }
        return percent != lastPercent
            && now.timeIntervalSince(lastEmitAt) >= 60
    }

    /// Backend telemetry `kind` enum is music|podcast|none only.
    static func telemetryKind(jobKind: String) -> String {
        jobKind == "episode" ? "podcast" : "music"
    }
}

/// Queue order / repeat / play-state derivation. Repeat raw values
/// mirror AudioEngine.RepeatMode (off=0, all=1, one=2) and the phone
/// cycle off -> all -> one -> off.
enum QueueLogic {
    static func nextRepeatRaw(_ raw: Int) -> Int { (raw + 1) % 3 }

    /// Index AVQueuePlayer should hold after `current`, or nil at
    /// end-of-queue. Repeat-one replays current on finish (handled
    /// by the engine), so no next item is queued for it.
    static func nextIndex(current: Int, count: Int, repeatRaw: Int) -> Int? {
        guard count > 0, current >= 0, current < count else { return nil }
        if repeatRaw == 2 { return nil }              // one
        if current + 1 < count { return current + 1 }
        if repeatRaw == 1 { return 0 }                // all wraps
        return nil                                    // off stops
    }

    /// Shuffle OFF: prefix through current unchanged, upcoming tail
    /// restored to original relative order (phone shuffleQueue.ts
    /// unshuffleUpcoming semantics). Unknown ids keep relative
    /// order at the end.
    static func unshuffleUpcomingIds(queueIds: [String], currentIndex: Int,
                                     originalIds: [String]) -> [String] {
        guard currentIndex >= 0, currentIndex < queueIds.count else {
            return queueIds
        }
        let prefix = Array(queueIds[...currentIndex])
        let upcoming = Array(queueIds[(currentIndex + 1)...])
        var rank: [String: Int] = [:]
        for (i, id) in originalIds.enumerated() where rank[id] == nil {
            rank[id] = i
        }
        let known = upcoming.filter { rank[$0] != nil }
            .sorted { rank[$0]! < rank[$1]! }
        let extras = upcoming.filter { rank[$0] == nil }
        return prefix + known + extras
    }

    /// Deterministic playlist cover: first track (playlist order)
    /// that actually has artwork. Stable across renders/launches;
    /// changes only when playlist contents/order change.
    static func coverIndex(artworkKeys: [String?]) -> Int? {
        artworkKeys.firstIndex { key in
            guard let key else { return false }
            return !key.isEmpty
        }
    }

    /// Icon state from AVPlayer timeControlStatus raw value
    /// (paused=0, waiting=1, playing=2) + user intent.
    /// Waiting (buffering/stall) keeps intent so the icon stays
    /// "pause" while trying to play. Paused flips to "play"
    /// (external pause: AirPods disconnect, interruption, system)
    /// EXCEPT within the grace window after an explicit resume:
    /// status events are delivered async, so a stale .paused
    /// generated before the resume (pause tap, queue rebuild)
    /// must not clobber the fresh intent — build 4's
    /// "paused always wins" let it. The engine additionally
    /// reads the player's CURRENT status when handling an event
    /// (never the stale payload) and a watchdog reconciles a
    /// resume that genuinely never starts.
    static let resumeGraceSec: Double = 0.75
    static func deriveIsPlaying(
        intent: Bool, timeControlRaw: Int,
        secondsSinceExplicitResume: Double? = nil) -> Bool {
        switch timeControlRaw {
        case 2: return true
        case 0:
            guard intent, let since = secondsSinceExplicitResume
            else { return false }
            return since < resumeGraceSec
        default: return intent
        }
    }

    /// Corner complication curved label: hard-truncate so the
    /// bezel text can never reach the date/arc (build 4 shipped
    /// the full title diagonally across the face mock and it
    /// overlapped). ~10 chars at caption size fits the corner
    /// arc; identity only — progress is the arc's job. Cap 10:
    /// the corner arc is ~56pt long, 14 chars cannot fit it.
    static func cornerLabel(title: String, maxChars: Int = 10) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespaces)
        guard trimmed.count > maxChars else { return trimmed }
        // Drop a short leading word ("Let Christmas\u{2026}" ->
        // "Christmas\u{2026}", "The Agents\u{2026}" -> "Agents\u{2026}")
        // so the tiny arc carries the identifying word, then
        // truncate at a word boundary when one is usable.
        var base = trimmed
        let words = trimmed.split(separator: " ").map(String.init)
        if words.count > 1, words[0].count <= 3 {
            let rest = words.dropFirst().joined(separator: " ")
            if rest.count >= 6 { base = rest }
        }
        if base.count <= maxChars { return base }
        let prefix = String(base.prefix(max(1, maxChars - 1)))
        if let space = prefix.lastIndex(of: " ") {
            let head = String(prefix[..<space])
            let nextIdx = base.index(after: space)
            if head.count >= 6, nextIdx < base.endIndex,
               base[nextIdx] != " " {
                return head + "\u{2026}"
            }
        }
        return prefix.trimmingCharacters(in: .whitespaces) + "\u{2026}"
    }
}

enum TimeFormat {
    static func clock(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds >= 0 else { return "0:00" }
        let total = Int(seconds.rounded())
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
        return String(format: "%d:%02d", m, s)
    }

    static func bytes(_ bytes: Int64) -> String {
        let mb = Double(bytes) / 1_000_000
        if mb >= 1000 { return String(format: "%.1f GB", mb / 1000) }
        if mb >= 10 { return String(format: "%.0f MB", mb) }
        return String(format: "%.1f MB", mb)
    }
}

/// Persisted/server state sanitizers (build 6 hardening after the
/// build-5 instant-launch-crash report; root cause unproven, so
/// every launch-path trap found in audit is removed and tested).
/// Duplicate ids previously reached Dictionary(uniqueKeysWithValues:)
/// in LibraryStore/DownloadManager, which traps at launch.
enum StateSanitize {
    /// First occurrence wins, order preserved.
    static func dedupeById<T>(_ items: [T], id: (T) -> String) -> [T] {
        var seen = Set<String>()
        return items.filter { seen.insert(id($0)).inserted }
    }

    static func dedupeStrings(_ items: [String]) -> [String] {
        dedupeById(items) { $0 }
    }

    /// Playback speed from disk/sync: finite, 0.5...3, else 1.
    static func speed(_ raw: Double) -> Double {
        guard raw.isFinite else { return 1 }
        return min(max(raw, 0.5), 3)
    }

    /// Progress map from disk: drop non-finite/negative/absurd.
    static func progress(_ raw: [String: Double]) -> [String: Double] {
        raw.filter { $0.value.isFinite && $0.value >= 0
            && $0.value <= 7 * 24 * 3600 }
    }
}

/// Build 7 artwork disk-cache eviction. Files are 300px JPEG
/// thumbnails named by SHA-256 of a stable identity (music
/// artworkKey / podcast artwork URL), never by signed URL.
struct ArtworkCacheFileInfo: Equatable {
    var name: String
    var bytes: Int64
    var modifiedAt: Date
}

enum ArtworkCacheLogic {
    /// LRU evictions to fit `capBytes`, oldest modification first.
    /// The just-written file is protected so a single oversized
    /// thumbnail cannot evict itself in a write/evict loop; if it
    /// alone exceeds the cap it is kept (store path caps file size
    /// far below the cache cap, so this is only a safety valve).
    static func evictions(files: [ArtworkCacheFileInfo],
                          capBytes: Int64,
                          protectedName: String? = nil) -> [String] {
        var total = files.reduce(Int64(0)) { $0 + max(0, $1.bytes) }
        guard total > capBytes else { return [] }
        let candidates = files
            .filter { $0.name != protectedName }
            .sorted {
                if $0.modifiedAt != $1.modifiedAt {
                    return $0.modifiedAt < $1.modifiedAt
                }
                return $0.name < $1.name
            }
        var out: [String] = []
        for file in candidates {
            if total <= capBytes { break }
            out.append(file.name)
            total -= max(0, file.bytes)
        }
        return out
    }

    /// Artwork prefetch sequencing vs music sync: thumbnails are
    /// a few MB total, but they must not compete with an actively
    /// transferring urgent library sync on cellular. Small top-ups
    /// (<=3 tracks missing) or a queued-but-not-transferring sync
    /// may proceed at low concurrency; an active large sync defers
    /// artwork until download events/foreground re-check.
    static func shouldPrefetch(missingMusicCount: Int,
                               activeMusicDownloads: Int,
                               force: Bool = false) -> Bool {
        if force { return true }
        if missingMusicCount <= DownloadSyncLogic.topUpMaxTracks {
            return true
        }
        return activeMusicDownloads <= 0
    }
}

/// Volume is app gain (AVPlayer.volume) capped by the system /
/// route volume: AVAudioSession.outputVolume is read-only and
/// MPVolumeView is unavailable on watchOS, so no public API lets
/// a third-party watch app set system volume. The HUD therefore
/// shows app gain, and the volume sheet also shows system and
/// approximate effective (gain x system) levels.
enum VolumeLogic {
    static func clamp(_ value: Double) -> Double {
        guard value.isFinite else { return 1 }
        return min(max(value, 0), 1)
    }

    static func percent(_ value: Double) -> Int {
        Int((clamp(value) * 100).rounded())
    }

    static func effective(appGain: Double, systemVolume: Double) -> Double {
        clamp(appGain) * clamp(systemVolume)
    }

    static func stepped(_ value: Double, by step: Double) -> Double {
        clamp((clamp(value) + step).rounded(toPlaces: 2))
    }

    // Build 9 (the owner Dec 25 14:51-14:55 PT: build 8 crown
    // volume was still too aggressive; target ~300 detents
    // for a full sweep). Build 7 mapped crown detents
    // linearly at 0.05 gain/detent (20 detents full sweep).
    // Build 8 stepped crown position by 0.015/detent
    // (~66.7 detents full sweep). Build 9 steps exactly
    // 1/300 = 0.003333... position/detent (300 detents full
    // sweep, 4.5x slower than build 8), retaining
    // gain = position^1.5. Per-detent gain is therefore
    // ~0.0023 at 10% gain, ~0.0043 at 65%, and ~0.0049 at
    // 95%. Steppers/HUD/drag bar are unchanged; only crown
    // mapping slows.
    static let crownStep = 1.0 / 300.0
    static let crownExponent = 1.5
    /// Detents for a full 0->1 crown sweep (build 8: ~66.7).
    static var crownFullSweepDetents: Double { 1 / crownStep }

    static func gain(forCrownPosition position: Double) -> Double {
        pow(clamp(position), crownExponent)
    }

    static func crownPosition(forGain gain: Double) -> Double {
        pow(clamp(gain), 1 / crownExponent)
    }

    // Build 12 direction (the owner Dec 25 16:03 PT: "Scroll up
    // is louder volume. Please fix."). Builds 10-11 inverted
    // the binding (binding 1 = silence, 0 = full) on the
    // assumption that physical Crown-up decreases the
    // digitalCrownRotation value; on the owner's wrist that was
    // backwards. The binding is therefore DIRECT again:
    // physical Crown rotation upward (top of the crown
    // moving up/away) increases the digitalCrownRotation
    // value, and value up = crown position up = gain up
    // (louder). Crown-down decreases value and gain
    // (quieter). Binding 0 = silence, 1 = full gain. Step
    // size (300 detents/full sweep), perceptual curve,
    // horizontal left->right fill, 3.5s velocity cap, and
    // green-bar suppression are unchanged from build 11.
    static func crownBindingValue(forGain gain: Double) -> Double {
        crownPosition(forGain: gain)
    }

    static func gain(forCrownBindingValue value: Double) -> Double {
        gain(forCrownPosition: clamp(value))
    }

    /// Horizontal HUD/sheet fill fraction, anchored LEFT
    /// (the owner Dec 25 15:30 PT correction: build 10 vertical
    /// bar was a wrong interpretation): 0 = empty at left,
    /// 1 = filled to the right edge.
    static func horizontalFillFraction(appGain: Double) -> Double {
        clamp(appGain)
    }

    /// Horizontal drag: right = louder, left = quieter.
    static func gain(forHorizontalDragX x: Double,
                     width: Double) -> Double {
        guard width > 0, x.isFinite else { return 0 }
        return clamp(x / width)
    }

    // Build 11 velocity cap (the owner Dec 25 15:30 PT) capped
    // the effective rate at a >=3.5s full sweep, but did it
    // with a queued target + catch-up tick — so after a fast
    // spin the gain kept moving after he stopped (momentum,
    // the owner Dec 25 16:04 PT: remove it). Build 12 clamps at
    // INPUT instead: each Crown input event may move the
    // position by at most rate*dt (dt since the previous
    // Crown event, capped at 0.25s so idle time cannot bank
    // allowance) and at most 6 detents per event however
    // large the accelerated delta. Excess delta is
    // discarded, never banked: there is no target, no tick,
    // no inertia — gain changes only while the Crown is
    // actually rotating and stops the instant rotation
    // stops. Slow deliberate detents (1 step per event,
    // dt >= ~12ms) pass through exact; an aggressive spin
    // still cannot jump 0->100 instantly (full sweep
    // >=3.5s of actual rotation).
    static let minFullSweepSeconds = 3.5
    static var maxCrownPositionRatePerSecond: Double {
        1 / minFullSweepSeconds
    }
    static let maxCrownDetentsPerInputEvent = 6.0

    /// Clamp one Crown input event: move `current` position
    /// toward `requested` by at most the input allowance
    /// for `dt` seconds since the previous Crown event.
    /// The unapplied remainder is discarded by the caller
    /// (no queued target), so stopping rotation stops gain.
    static func crownInputClampedPosition(
        current: Double, requested: Double, dt: Double
    ) -> Double {
        let cur = clamp(current), req = clamp(requested)
        guard dt.isFinite, dt > 0 else { return cur }
        let allowance = min(
            maxCrownDetentsPerInputEvent * crownStep,
            maxCrownPositionRatePerSecond * min(dt, 0.25))
        if req > cur { return min(req, cur + allowance) }
        return max(req, cur - allowance)
    }

    /// Gain change from one crown detent starting at `gain`.
    static func crownDetentGainDelta(fromGain start: Double) -> Double {
        let pos = crownPosition(forGain: start)
        return gain(forCrownPosition: min(pos + crownStep, 1))
            - clamp(start)
    }

    /// Build 8 honest cap state: WaveC gain at max but the
    /// system/route level below 100% — crown cannot make it
    /// louder; only Control Center / the route device can.
    /// (No public watchOS system-volume setter exists:
    /// AVAudioSession.outputVolume is readonly, MPVolumeView
    /// is MP_UNAVAILABLE on watchOS — verified in the
    /// watchOS 27.2 SDK headers Dec 25, 2026. Gain >1 is not
    /// used: AVPlayer.volume/AudioMix cap at 1.0 and boosting
    /// past unity via an audio engine would clip/distort.)
    static func isSystemCapped(appGain: Double,
                               systemVolume: Double) -> Bool {
        clamp(appGain) >= 0.999 && clamp(systemVolume) < 0.99
    }

    // Build 15 discrete levels (the owner Dec 26 08:08 PT:
    // volume is levels 1-10, 10 segmented pills, filled =
    // current level; Crown needs substantial rotation per
    // level so an accidental bump never changes volume).
    // Gain maps perceptually: gain = (level/10)^1.5, so
    // level 1 = 0.032 (quietest audible, NOT mute — the old
    // continuous 0/mute is gone; pause is the silence path),
    // level 5 = 0.354, level 7 = 0.586, level 10 = 1.0.
    static let minLevel = 1
    static let maxLevel = 10
    /// ~30 detents per level keeps the ~300-detent
    /// full-sweep feel across 10 levels.
    static let detentsPerLevel = 30.0
    /// Incidental rotation decays with a 3s half-life:
    /// a bump of a few detents is forgotten in seconds and
    /// repeated bumps minutes apart never add up to a level.
    /// Deliberate sustained rotation (30 detents within a
    /// few seconds) still steps exactly one level.
    static let accumulatorHalfLifeSeconds = 3.0

    static func clampLevel(_ level: Int) -> Int {
        min(max(level, minLevel), maxLevel)
    }

    static func gain(forLevel level: Int) -> Double {
        pow(Double(clampLevel(level)) / Double(maxLevel),
            crownExponent)
    }

    /// Nearest level for a (possibly legacy continuous)
    /// stored gain; 0/mute snaps to level 1.
    static func level(forGain gain: Double) -> Int {
        let pos = crownPosition(forGain: gain)
        return clampLevel(Int((pos * Double(maxLevel)).rounded()))
    }

    static func symbolName(appGain: Double) -> String {
        let gain = clamp(appGain)
        if level(forGain: gain) <= 4 {
            return "speaker.wave.1.fill"
        }
        return "speaker.wave.2.fill"
    }
}

/// Crown detent accumulator for discrete volume levels.
/// Signed pending detents decay over time (half-life
/// VolumeLogic.accumulatorHalfLifeSeconds) so incidental
/// bumps accumulate to nothing; crossing +/-30 pending
/// detents emits one level step and keeps the remainder.
/// Per-event input is capped (build 12 no-momentum rule):
/// at most 6 detents and at most the 3.5s-full-sweep rate,
/// excess discarded, never banked.
struct CrownLevelAccumulator {
    private(set) var pendingDetents: Double = 0
    private var lastEventAt: Double?

    mutating func reset() {
        pendingDetents = 0
        lastEventAt = nil
    }

    /// Feed one Crown event's signed detent delta at time
    /// `now` (seconds, monotonic). Returns level steps to
    /// apply (usually 0, at most +/-1 per event).
    mutating func add(detents: Double, now: Double) -> Int {
        guard detents.isFinite, now.isFinite else { return 0 }
        let dt = lastEventAt.map { max(now - $0, 0) } ?? 0
        lastEventAt = now
        if dt > 0 {
            pendingDetents *= pow(
                0.5, dt / VolumeLogic.accumulatorHalfLifeSeconds)
        }
        // Input cap: slow deliberate detents pass exact;
        // accelerated fast-spin deltas are clamped and the
        // excess discarded (no momentum after stopping).
        let rateAllowance = max(
            1.0,
            VolumeLogic.maxCrownPositionRatePerSecond
                / VolumeLogic.crownStep * min(dt, 0.25))
        let allowance = min(
            VolumeLogic.maxCrownDetentsPerInputEvent,
            rateAllowance)
        pendingDetents += min(max(detents, -allowance), allowance)
        if pendingDetents >= VolumeLogic.detentsPerLevel {
            pendingDetents -= VolumeLogic.detentsPerLevel
            return 1
        }
        if pendingDetents <= -VolumeLogic.detentsPerLevel {
            pendingDetents += VolumeLogic.detentsPerLevel
            return -1
        }
        return 0
    }
}

private extension Double {
    func rounded(toPlaces places: Int) -> Double {
        let factor = pow(10.0, Double(places))
        return (self * factor).rounded() / factor
    }
}

/// Build 7 navigation model (the owner Dec 25, 13:07 PT):
/// center/home is Music + Podcasts switched by Digital Crown
/// scrolling (vertical-page TabView; crown scrolls a long list
/// and pages at its boundary, the system watchOS pattern).
/// Literal finger swipes from home: swipe RIGHT -> Now Playing,
/// swipe LEFT -> Settings; reverse swipes return home. Spatial
/// order is therefore Now Playing | Home | Settings. On Now
/// Playing the crown is volume; in Settings/detail lists the
/// crown scrolls the list.
/// Build 8 Settings crown scrolling (the owner Dec 25 14:14 PT:
/// "the scroll bar doesn't work on the settings menu"). Root
/// cause: Settings was a plain List with no explicit crown
/// focus, mounted in the pager ZStack alongside the home
/// vertical-page TabView lists and Now Playing's crown-volume
/// focus — crown input stayed claimed by another page, so
/// rotating the crown in Settings scrolled nothing. Fix:
/// Settings claims explicit crown focus while it is the
/// active page and steps deterministically row-by-row through
/// anchor ids (one detent = one row), with a visible scroll
/// indicator whose thumb tracks the same fraction. Touch
/// scrolling stays native and re-syncs the crown position.
enum SettingsScrollLogic {
    /// Crown value 0...1 -> row index 0..<count (clamped).
    static func index(forValue value: Double, count: Int) -> Int {
        guard count > 1 else { return 0 }
        let v = value.isFinite ? min(max(value, 0), 1) : 0
        return min(max(Int((v * Double(count - 1)).rounded()), 0),
                   count - 1)
    }

    /// Row index -> crown value 0...1.
    static func value(forIndex index: Int, count: Int) -> Double {
        guard count > 1 else { return 0 }
        let i = min(max(index, 0), count - 1)
        return Double(i) / Double(count - 1)
    }

    /// One crown detent in value units for `count` rows.
    static func detentStep(count: Int) -> Double {
        count > 1 ? 1 / Double(count - 1) : 1
    }
}

/// Recent Episodes selection, mirroring the phone rules
/// (src/logic/recency.ts + podcast.ts): last 14 days only,
/// reverse chronological, per-show cap 3 so one prolific feed
/// cannot fill the list, future dates clamped to now. Watch
/// limit 15 (phone 30) for crown scrolling.
enum RecentEpisodesLogic {
    static let windowDays = 14.0
    static let perShowCap = 3
    static let limit = 15

    struct Candidate: Equatable {
        var id: String
        var showId: String
        var publishedAt: String // ISO-8601
    }

    static func select(_ candidates: [Candidate],
                       now: Date) -> [String] {
        let formatter = ISO8601DateFormatter()
        let nowT = now.timeIntervalSince1970
        var seen = Set<String>()
        let dated: [(id: String, showId: String, t: Double)] =
            candidates.compactMap { c in
                guard seen.insert(c.id).inserted,
                      let date = formatter.date(from: c.publishedAt)
                else { return nil }
                let t = min(date.timeIntervalSince1970, nowT)
                guard t > 0,
                      nowT - t <= windowDays * 86_400 else { return nil }
                return (c.id, c.showId, t)
            }.sorted { $0.t > $1.t }
        var perShow: [String: Int] = [:]
        var out: [String] = []
        for item in dated {
            let n = perShow[item.showId] ?? 0
            if n >= perShowCap { continue }
            perShow[item.showId] = n + 1
            out.append(item.id)
            if out.count >= limit { break }
        }
        return out
    }
}

enum WaveCPage: Int, Equatable {
    case nowPlaying = 0
    case home = 1
    case settings = 2
}

enum HomeSection: Int, Equatable {
    case music = 0
    case podcasts = 1
}

enum NavigationLogic {
    /// Build 12 edge-swipe zone (the owner Dec 25 16:03 PT:
    /// swiping from the edge of the watch must change screen
    /// even on the Recent Episodes list). A touch whose
    /// origin lies within this many points of either screen
    /// edge belongs to the pager; a touch starting on row
    /// content (the central zone) belongs to the row's swipe
    /// actions. 24pt is ~12% of the Ultra 3's 205pt width
    /// per side: wider than the 15pt first-run hint capsule
    /// plus bezel-contact imprecision (the finger centroid
    /// lands inset from the physical edge), while leaving a
    /// 157pt central row-action zone so download/mark swipes
    /// starting on artwork/text never page.
    static let edgeSwipeZoneWidth = 24.0

    /// True when a touch origin (global screen x) is in the
    /// left or right edge zone of a `width`-point screen.
    static func isEdgeOrigin(startX: Double,
                             width: Double) -> Bool {
        guard startX.isFinite, width > 0 else { return false }
        return startX <= edgeSwipeZoneWidth
            || startX >= width - edgeSwipeZoneWidth
    }

    /// Horizontal swipe decision. `translationX` is finger travel
    /// (positive = swipe right). Requires a deliberate horizontal
    /// gesture so vertical list scrolling and row taps never page.
    /// From a detail list (`isHomeRoot == false`) horizontal
    /// swipes belong to native back / row swipe-actions, never
    /// the pager. Returns the page to land on (may be `current`).
    static func pageAfterSwipe(
        current: WaveCPage, isHomeRoot: Bool,
        translationX: Double, translationY: Double,
        predictedEndTranslationX: Double,
        rowOwnsTouch: Bool = false,
        touchStartedAtEdge: Bool = false
    ) -> WaveCPage {
        // Build 11 (the owner Dec 25 15:25 PT): a touch that started
        // on a root row with swipe actions (Recent Episodes
        // download/mark-played) belongs to the row. The pager
        // must neither slide during the drag nor page on release.
        // Build 12: unless the touch started at the screen
        // edge — edge origin always belongs to the pager, even
        // over a swipe-action row.
        if rowOwnsTouch && !touchStartedAtEdge { return current }
        let horizontal = abs(translationX)
        guard horizontal >= 44,
              horizontal >= abs(translationY) * 1.35
        else { return current }
        // Direction from actual travel; a fast flick that has
        // already travelled far enough may use predicted end.
        let direction = translationX != 0
            ? translationX : predictedEndTranslationX
        switch current {
        case .home:
            guard isHomeRoot else { return .home }
            return direction > 0 ? .nowPlaying : .settings
        case .nowPlaying:
            // Swipe left returns home; swipe right is a no-op
            // (nothing beyond Now Playing).
            return direction < 0 ? .home : .nowPlaying
        case .settings:
            // Swipe right returns home; swipe left is a no-op.
            return direction > 0 ? .home : .settings
        }
    }

    /// Complication tap / launch landing: Now Playing only when a
    /// real queue exists in the engine (playing or paused);
    /// otherwise home. A stale complication snapshot alone never
    /// lands on an empty Now Playing.
    static func landingPage(hasQueue: Bool,
                            openedFromComplication: Bool) -> WaveCPage {
        if openedFromComplication {
            return hasQueue ? .nowPlaying : .home
        }
        return hasQueue ? .nowPlaying : .home
    }

    /// Tapping the currently loaded item (same id + same mode)
    /// navigates to Now Playing without restarting it or changing
    /// its play/pause state. Mode matters: a track id and an
    /// episode id live in different namespaces.
    static func isSameLoadedItem(currentId: String?,
                                 currentMode: String,
                                 tappedId: String,
                                 tappedMode: String) -> Bool {
        guard let currentId else { return false }
        return currentId == tappedId && currentMode == tappedMode
    }

    /// Build 14 (the owner Dec 26): a swipe-action row claims
    /// its touch only once the finger has actually travelled
    /// horizontally past this many points — well before the
    /// root pager's 18pt drag threshold, so row swipes still
    /// win over paging, but a plain tap (on the row, or on a
    /// revealed Play/Download/Mark button at the screen edge)
    /// is never claimed or suppressed at touch-down. Claiming
    /// at touch-down (builds 11–13) let an edge-origin tap on
    /// the revealed actions empty the swipe-action content
    /// mid-tap, so the button never fired.
    static let rowTouchClaimThreshold = 6.0

    /// Build 16 (the owner Dec 26): the row-claim DragGesture
    /// must NOT use minimumDistance 0. A zero-distance drag
    /// attached with simultaneousGesture to a List row Button
    /// wins gesture arbitration at touch-down on watchOS and
    /// cancels the button's press, so plain taps on Recent
    /// Episode rows were never acknowledged (no highlight, no
    /// play) even though shouldClaimRowTouch correctly said
    /// "not a swipe". 10pt keeps taps (and tap jitter) with
    /// the button while still claiming a horizontal row swipe
    /// before the root pager's 18pt threshold.
    static let rowTouchGestureMinimumDistance = 10.0

    static func shouldClaimRowTouch(translationX: Double,
                                    translationY: Double) -> Bool {
        let horizontal = abs(translationX)
        return horizontal > rowTouchClaimThreshold
            && horizontal >= abs(translationY)
    }

    /// An explicit play entry (Continue Listening and, since
    /// build 16, a plain episode row tap — there is no Play
    /// swipe action)
    /// on the already-loaded episode must resume it when
    /// paused instead of only navigating.
    static func shouldResumeLoaded(forcePlay: Bool,
                                   isPlaying: Bool) -> Bool {
        forcePlay && !isPlaying
    }
}

/// Telemetry preference (build 14, the owner Dec 26): ON by
/// default — events go only to the household's own backend,
/// never a third party. Only an explicitly stored off
/// disables it, and that choice persists across updates.
enum TelemetryLogic {
    static func isEnabled(stored: Bool?) -> Bool {
        stored ?? true
    }
}
