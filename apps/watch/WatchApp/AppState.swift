import Combine
import Foundation
import WatchKit

/// Wiring: pairing, library refresh + auto-cache, music/podcast play
/// flows, signed-URL retry, podcast sync cadence, telemetry.
/// Music and podcasts never mix — starting one stops the other's
/// progress reporting; the engine holds a single queue by design.
@MainActor
final class AppState: ObservableObject {
    @Published private(set) var config: PairingConfig?
    @Published var pairingError: String?
    @Published private(set) var isPairing = false

    /// Reverse pairing (primary flow): watch shows a 6-digit code,
    /// the owner approves on the phone. Manual code entry is the fallback.
    enum PairRequestState: Equatable {
        case idle
        case creating
        case waiting(userCode: String, expiresAt: Date)
        case denied
        case expired
        case failed(String)
    }
    @Published private(set) var pairRequestState: PairRequestState = .idle

    /// Tap-to-Now-Playing (the owner Dec 25): every song/episode tap
    /// and playlist Play/Shuffle increments this; RootView observes
    /// and pages to Now Playing immediately, before async signing
    /// finishes, so loading/error states land on Now Playing too.
    @Published private(set) var nowPlayingRequest = 0

    /// Pending/failed playback shown on Now Playing instead of a
    /// stale previous track or a silent stay-on-list. Cleared on
    /// successful start; errors stay until retry/back/new tap.
    struct PlaybackNotice: Equatable {
        var title: String
        var subtitle: String
        var message: String
        var isError: Bool
        var artworkIdentity: ArtworkIdentity? = nil
        var artworkUrl: URL? = nil
        var artworkData: Data? = nil
    }
    @Published private(set) var playbackNotice: PlaybackNotice?
    private var pairPollTask: Task<Void, Never>?
    private var activePairRequest: (backendUrl: String, requestId: String, pollSecret: String)?

    let api = APIClient()
    let library: LibraryStore
    let downloads = DownloadManager()
    let engine = AudioEngine()
    let podcasts: PodcastStore
    let telemetry: Telemetry

    private var token: String?
    private var currentPodcastShowId: String?
    /// 401 re-sign retries per track this app session (bounded by
    /// DownloadSyncLogic.maxAuthRetries; Download now resets).
    private var authRetryCounts: [String: Int] = [:]
    private var downloadActivityThisSession = false
    private var loggedSyncComplete = false
    private var artworkPrefetchTask: Task<Void, Never>?
    private var artworkPrefetchGeneration = 0
    private var playGeneration = 0
    private enum FailedPlayRequest {
        case music(tracks: [Track], startAt: String?, context: String)
        case episode(Episode, Show)
    }
    private var lastFailedPlayRequest: FailedPlayRequest?

    init() {
        library = LibraryStore(api: api)
        podcasts = PodcastStore(api: api)
        telemetry = Telemetry(api: api)
        config = Prefs.pairingConfig
        token = KeychainStore.loadToken()
        if config != nil && token == nil {
            // Metadata without token (keychain wiped): force re-pair.
            config = nil
            Prefs.pairingConfig = nil
        }
        telemetry.configProvider = { [weak self] in
            guard let self, let config = self.config, let token = self.token
            else { return nil }
            return (config, token)
        }
        wireEngine()
        wireDownloads()
        // Views observe engine/library/downloads/podcasts directly
        // via environment objects (WaveCWatchApp injects each).
        // Build 3 bug: views observed AppState only while reading
        // nested engine/library state, so play/pause icon,
        // shuffle/repeat active state, and playlist artwork never
        // invalidated — icon stuck on pause, toggles looked dead,
        // covers stuck on placeholders.
#if DEBUG
        // Build-6 launch-crash repro: paired render against real
        // injected cache/podcast/download fixtures (sim container),
        // backend unreachable so refresh fails soft. Also seeds the
        // keychain so a Release sim build installed over this data
        // container launches paired. DEBUG only.
        if ProcessInfo.processInfo.arguments.contains("--fixture-paired") {
            config = PairingConfig(
                backendUrl: "http://127.0.0.1:8791",
                principalId: "prn_fixturewatch", kind: "watch",
                name: "Fixture Watch",
                scopes: ["device:read", "media:read"])
            token = "fixture-token"
            _ = KeychainStore.saveToken("fixture-token")
            Prefs.pairingConfig = config
        }
        if MockSeed.isEnabled { applyMockSeed() }
        if PlayStateSelfTest.isEnabled {
            config = PairingConfig(
                backendUrl: "https://mock.invalid", principalId: "mock",
                kind: "watch", name: "SelfTest Watch",
                scopes: ["device:read", "media:read"])
            token = "mock-token-in-memory-only"
            library.seedMock(
                tracks: MockSeed.tracks, playlists: MockSeed.playlists,
                coverData: MockSeed.coverArtworkDataByPlaylist)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                Task { await PlayStateSelfTest.run(state: self) }
            }
        }
#endif
    }

#if DEBUG
    private func applyMockSeed() {
        if MockSeed.screen.hasPrefix("pair") {
            config = nil
            token = nil
            switch MockSeed.screen {
            case "pairdenied": pairRequestState = .denied
            case "pairexpired": pairRequestState = .expired
            case "pairfailed": pairRequestState = .failed("Can't reach the backend. Check Wi-Fi / cellular.")
            default:
                pairRequestState = .waiting(
                    userCode: "482913",
                    expiresAt: Date().addingTimeInterval(9 * 60 + 41))
            }
            return
        }
        config = PairingConfig(
            backendUrl: "https://mock.invalid", principalId: "mock",
            kind: "watch", name: "Mock Watch",
            scopes: ["device:read", "media:read"])
        token = "mock-token-in-memory-only"
        let isSettings = MockSeed.screen.hasPrefix("settings")
        // Artwork offline proof screens get NO in-memory cover
        // data and no signed URLs: covers/rows/Now Playing can
        // only render from the persistent disk cache by identity.
        let artProof = ["artseed", "artoffline", "playlistartoffline",
                        "nowartoffline"].contains(MockSeed.screen)
        library.seedMock(
            tracks: isSettings ? MockSeed.settingsTracks : MockSeed.tracks,
            playlists: MockSeed.playlists,
            coverData: artProof ? [:]
                : MockSeed.coverArtworkDataByPlaylist)
        if MockSeed.screen == "artseed" {
            // Seed disk thumbnails through the real store path;
            // harness then terminates + relaunches artoffline.
            Task {
                guard let artworkData = MockSeed.musicArtworkData
                else { return }
                for track in MockSeed.tracks {
                    guard let identity = ArtworkIdentity.music(
                        artworkKey: track.artworkKey) else { continue }
                    await ArtworkCacheStore.shared.seedDiskForProof(
                        identity: identity,
                        data: artworkData)
                }
                let stats = ArtworkCacheStore.shared.stats
                Self.writeProofLog(
                    "artseed count=\(stats.count) bytes=\(stats.bytes)")
            }
        }
        if isSettings {
            // 23/58 · 151/386 MB · 39% baseline; state varies.
            switch MockSeed.screen {
            case "settings-waiting":
                downloads.seedMockSync(
                    downloadedCount: 23, totalCount: 58,
                    downloadedBytes: 151_000_000, totalBytes: 386_000_000,
                    activeCount: 0, queuedCount: 35, error: nil)
            case "settings-error":
                downloads.seedMockSync(
                    downloadedCount: 23, totalCount: 58,
                    downloadedBytes: 151_000_000, totalBytes: 386_000_000,
                    activeCount: 0, queuedCount: 0,
                    error: "Link keeps expiring. Tap Download now.")
            case "settings-downloading":
                downloads.seedMockSync(
                    downloadedCount: 23, totalCount: 58,
                    downloadedBytes: 151_000_000, totalBytes: 386_000_000,
                    activeCount: 2, queuedCount: 33, error: nil)
            default: // settings, settings-complete
                downloads.seedMockSync(
                    downloadedCount: 58, totalCount: 58,
                    downloadedBytes: 386_000_000, totalBytes: 386_000_000,
                    activeCount: 0, queuedCount: 0, error: nil)
            }
        }
        if MockSeed.screen == "settings-artwork" {
            ArtworkCacheStore.shared.seedMockStats(
                count: 84, bytes: 2_450_000)
        }
        podcasts.seedMock(local: MockSeed.podcastState,
                          episodesByShow: ["s1": MockSeed.episodes],
                          recentByShow: MockSeed.recentByShow)
        if MockSeed.screen == "nowempty" {
            engine.stop()
            return
        }
        if MockSeed.screen == "nowpending" {
            playbackNotice = PlaybackNotice(
                title: MockSeed.tracks[3].title,
                subtitle: MockSeed.tracks[3].artist,
                message: "Loading\u{2026}", isError: false,
                artworkData: MockSeed.musicArtworkData)
        }
        if MockSeed.screen == "nowloaderror" {
            playbackNotice = PlaybackNotice(
                title: MockSeed.tracks[3].title,
                subtitle: MockSeed.tracks[3].artist,
                message: "Offline — this track isn't downloaded.",
                isError: true,
                artworkData: MockSeed.musicArtworkData)
        }
        switch MockSeed.screen {
        case "nowartoffline":
            let track = MockSeed.tracks[2]
            engine.seedMock(
                entry: AudioEngine.Entry(
                    id: track.id, title: track.title,
                    subtitle: track.artist, album: track.albumTitle,
                    durationSec: track.durationSec,
                    url: URL(string: "https://mock.invalid/t3.mp3")!,
                    isLocal: true, artworkUrl: nil,
                    artworkIdentity: ArtworkIdentity.music(
                        artworkKey: track.artworkKey),
                    artworkData: nil),
                mode: .music, position: 83, duration: 243,
                routeName: "Apple Watch Speaker", isSpeakerRoute: true)
        case "nowpodcast", "nowpodpaused":
            let ep = MockSeed.episodes[0]
            engine.seedMock(
                entry: AudioEngine.Entry(
                    id: ep.id, title: ep.title, subtitle: "Machine Gods",
                    album: nil, durationSec: ep.durationSec,
                    url: URL(string: ep.audioUrl)!, isLocal: false,
                    artworkUrl: nil,
                    artworkData: MockSeed.podcastArtworkData),
                mode: .podcast, position: 1245, duration: 3720,
                routeName: "AirPods Pro", isSpeakerRoute: false,
                isPlaying: MockSeed.screen == "nowpodcast")
        case "nowlong", "nowpaused", "nowmissing":
            let long = MockSeed.screen == "nowlong"
            engine.seedMock(
                entry: AudioEngine.Entry(
                    id: "t-long",
                    title: long
                        ? "Let Christmas Find You (Draconia Christmas Special Extended Reprise)"
                        : MockSeed.tracks[2].title,
                    subtitle: long ? "LouieVerse" : MockSeed.tracks[2].artist,
                    album: "Morning Mix",
                    durationSec: long ? 317 : 243,
                    url: URL(string: "https://mock.invalid/long.mp3")!,
                    isLocal: true, artworkUrl: nil,
                    artworkData: MockSeed.screen == "nowmissing"
                        ? nil : MockSeed.musicArtworkData),
                mode: .music, position: 83,
                duration: long ? 317 : 243,
                routeName: "Apple Watch Speaker", isSpeakerRoute: true,
                isPlaying: MockSeed.screen != "nowpaused")
        default:
            // Shuffle/repeat screenshot states (nowshuffle /
            // nowrepeatall / nowrepeatone): set before seedMock so
            // Now Playing renders the active secondary row.
            engine.shuffleOn = MockSeed.screen == "nowshuffle"
            engine.repeatMode = MockSeed.screen == "nowrepeatall" ? .all
                : MockSeed.screen == "nowrepeatone" ? .one : .off
            let track = MockSeed.tracks[2]
            engine.seedMock(
                entry: AudioEngine.Entry(
                    id: track.id, title: track.title,
                    subtitle: track.artist, album: track.albumTitle,
                    durationSec: track.durationSec,
                    url: URL(string: "https://mock.invalid/t3.mp3")!,
                    isLocal: true, artworkUrl: nil,
                    artworkData: MockSeed.musicArtworkData),
                mode: .music, position: 83, duration: 243,
                routeName: "Apple Watch Speaker", isSpeakerRoute: true)
        }
        if MockSeed.screen == "nowvolume"
            || MockSeed.screen == "nowvolumesheet"
            || MockSeed.screen == "nowmuted"
            || MockSeed.screen == "nowvolumecap"
            || MockSeed.screen == "nowvolumelow"
            || MockSeed.screen == "nowvolumehigh"
            || MockSeed.screen == "nowquiet"
            || MockSeed.screen == "settings-quiet" {
            // Build 20 system-volume states: low/muted 5%,
            // mid 65%, high 95%; nowquiet = 65% system with
            // Quiet mode on (effective ~33%).
            engine.seedMockVolume(
                systemVolume: MockSeed.screen == "nowmuted"
                        || MockSeed.screen == "nowvolumelow"
                    ? 0.05
                    : MockSeed.screen == "nowvolumehigh"
                    ? 0.95 : 0.65,
                quietMode: MockSeed.screen == "nowquiet"
                    || MockSeed.screen == "settings-quiet")
        }
        if MockSeed.screen == "nowerror" {
            engine.seedMockPlaybackError(
                "Couldn't play — check connection or download.")
        }
        if let action = MockSeed.action {
            // Tap proof through the exact entry points row taps
            // call; delayed so RootView's onChange is mounted.
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 600_000_000)
                let beforePos = self.engine.position
                let beforePlaying = self.engine.isPlaying
                let beforeReq = self.nowPlayingRequest
                switch action {
                case "song":
                    self.playPlaylist(MockSeed.playlists[0],
                                      startAt: MockSeed.tracks[4].id)
                case "episode":
                    // Row-tap play on a not-loaded episode (legacy name).
                    if let show = self.podcasts.shows.first {
                        self.playEpisode(MockSeed.episodes[0],
                                         show: show,
                                         forcePlay: true)
                    }
                case "episode-row-tap":
                    // Build 16: plain Recent Episodes row tap
                    // entry point (forcePlay) on a not-loaded
                    // episode: must play + page to Now Playing.
                    if let show = self.podcasts.shows.first {
                        self.playEpisode(MockSeed.episodes[0],
                                         show: show,
                                         forcePlay: true)
                    }
                case "episode-play-loaded":
                    // Row tap on the loaded, paused
                    // episode (pair with --mock-screen=
                    // nowpodpaused): must resume, not just
                    // navigate (build 14 regression proof).
                    if let show = self.podcasts.shows.first {
                        self.playEpisode(MockSeed.episodes[0],
                                         show: show,
                                         forcePlay: true)
                    }
                case "same":
                    self.playPlaylist(MockSeed.playlists[0],
                                      startAt: MockSeed.tracks[2].id)
                default:
                    break
                }
                try? await Task.sleep(nanoseconds: 400_000_000)
                Self.writeProofLog(
                    "action=\(action) req \(beforeReq)->"
                    + "\(self.nowPlayingRequest) pos "
                    + "\(beforePos)->\(self.engine.position) playing "
                    + "\(beforePlaying)->\(self.engine.isPlaying) "
                    + "current=\(self.engine.current?.id ?? "nil")")
            }
        }
    }

    static func writeProofLog(_ line: String) {
        guard let docs = FileManager.default.urls(
            for: .documentDirectory, in: .userDomainMask).first
        else { return }
        let url = docs.appendingPathComponent("mock-proof.log")
        let text = line + "\n"
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(Data(text.utf8))
            try? handle.close()
        } else {
            try? text.write(to: url, atomically: true,
                            encoding: .utf8)
        }
    }
#endif

    var isPaired: Bool { config != nil && token != nil }

    func onLaunch() {
#if DEBUG
        if MockSeed.isEnabled || PlayStateSelfTest.isEnabled { return }
#endif
        // Breadcrumb first, flushed immediately: if anything later
        // in launch crashes, the session.start (with build number)
        // is already on the server. Build 5's crash left no
        // telemetry because session.start sat in the queue.
        telemetry.sessionStart()
        telemetry.flush()
        engine.publishComplicationIdleIfNoQueue()
        Storage.ensureDirectories()
        library.loadCache()
        podcasts.loadLocal()
        if !library.tracks.isEmpty {
            downloads.setLibrary(tracks: library.tracks)
        } else {
            downloads.rescan()
        }
        Task { await refreshAll(reason: "launch") }
    }

    func onForeground() {
#if DEBUG
        if MockSeed.isEnabled || PlayStateSelfTest.isEnabled { return }
#endif
        Task { await refreshAll(reason: "foreground") }
    }

    func onBackground() {
        // Final progress snapshot before suspension (throttle-forced).
        if downloads.missingCount > 0
            || downloads.activeMusicCount + downloads.queuedMusicCount > 0 {
            downloads.emitProgressSnapshot(force: true)
        }
        telemetry.flush()
        if engine.mode == .podcast {
            Task { await flushPodcastSync() }
        }
    }

    // MARK: - Pairing

    func pair(backendUrl: String, code: String) async {
        guard !isPairing else { return }
        isPairing = true
        pairingError = nil
        defer { isPairing = false }
        do {
            let deviceName = WKInterfaceDevice.current().name
            let (newConfig, newToken) = try await api.redeem(
                backendUrl: backendUrl, code: code,
                deviceName: deviceName.isEmpty ? "Apple Watch" : deviceName)
            cancelReversePairing()
            await finishPairing(config: newConfig, token: newToken)
        } catch let error as APIClient.APIError {
            pairingError = error.userMessage
            telemetry.log("backend.paired", outcome: "failed")
        } catch {
            pairingError = "Pairing failed."
        }
    }

    private func finishPairing(config newConfig: PairingConfig, token newToken: String) async {
        guard KeychainStore.saveToken(newToken) else {
            pairingError = "Couldn't save pairing to Keychain."
            pairRequestState = .failed("Couldn't save pairing to Keychain.")
            return
        }
        config = newConfig
        token = newToken
        Prefs.pairingConfig = newConfig
        Prefs.lastBackendUrl = newConfig.backendUrl
        pairRequestState = .idle
        activePairRequest = nil
        telemetry.log("backend.paired", outcome: "succeeded",
                      props: ["kind": "watch"])
        await refreshAll(reason: "paired")
    }

    /// Start (or restart) reverse pairing against the prefilled
    /// backend: create request, show code, poll every ~3s (backoff
    /// on network errors) until approved/denied/expired.
    func startReversePairing(backendUrl: String) {
#if DEBUG
        if MockSeed.isEnabled { return }
#endif
        guard !isPaired else { return }
        pairPollTask?.cancel()
        let previous = activePairRequest
        activePairRequest = nil
        pairRequestState = .creating
        pairingError = nil
        pairPollTask = Task { [weak self] in
            guard let self else { return }
            if let previous {
                await self.api.cancelPairRequest(
                    backendUrl: previous.backendUrl,
                    requestId: previous.requestId,
                    pollSecret: previous.pollSecret)
            }
            let created: APIClient.PairRequestCreated
            do {
                created = try await self.api.createPairRequest(
                    backendUrl: backendUrl, deviceName: "WaveC Watch")
            } catch let error as APIClient.APIError {
                if !Task.isCancelled { self.pairRequestState = .failed(error.userMessage) }
                return
            } catch {
                if !Task.isCancelled { self.pairRequestState = .failed("Pairing failed.") }
                return
            }
            guard !Task.isCancelled else { return }
            self.activePairRequest = (backendUrl, created.requestId, created.pollSecret)
            let expiresAt = Date(timeIntervalSince1970: created.expiresAt / 1000)
            self.pairRequestState = .waiting(userCode: created.userCode, expiresAt: expiresAt)
            var delaySec: UInt64 = 3
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: delaySec * 1_000_000_000)
                if Task.isCancelled { return }
                if Date() > expiresAt.addingTimeInterval(30) {
                    self.pairRequestState = .expired
                    self.activePairRequest = nil
                    return
                }
                do {
                    let outcome = try await self.api.pollPairRequest(
                        backendUrl: backendUrl, requestId: created.requestId,
                        pollSecret: created.pollSecret, deviceName: "WaveC Watch")
                    delaySec = 3
                    switch outcome {
                    case .pending:
                        continue
                    case .approved(let newConfig, let newToken):
                        await self.finishPairing(config: newConfig, token: newToken)
                        return
                    case .denied:
                        self.pairRequestState = .denied
                        self.activePairRequest = nil
                        return
                    case .expired, .cancelled, .consumed:
                        self.pairRequestState = .expired
                        self.activePairRequest = nil
                        return
                    }
                } catch APIClient.APIError.unauthorized {
                    // Request unknown/locked server-side: start over.
                    self.pairRequestState = .expired
                    self.activePairRequest = nil
                    return
                } catch {
                    // Network blip / rate limit: back off, keep waiting
                    // until expiry. The code on screen stays valid.
                    delaySec = min(delaySec * 2, 12)
                    continue
                }
            }
        }
    }

    /// Stop reverse pairing (manual entry chosen / view gone for good).
    func cancelReversePairing() {
        pairPollTask?.cancel()
        pairPollTask = nil
        if let active = activePairRequest {
            activePairRequest = nil
            Task { [api] in
                await api.cancelPairRequest(
                    backendUrl: active.backendUrl, requestId: active.requestId,
                    pollSecret: active.pollSecret)
            }
        }
        if case .waiting = pairRequestState { pairRequestState = .idle }
        if case .creating = pairRequestState { pairRequestState = .idle }
    }

    func unpair() {
        engine.stop()
        podcasts.stopPeriodicSync()
        KeychainStore.deleteToken()
        config = nil
        token = nil
        Prefs.pairingConfig = nil
        library.clearSignedUrls()
        podcasts.forgetSyncMeta()
        // Downloaded files stay (re-pairing reuses them); token is gone.
    }

    // MARK: - Refresh

    func refreshAll(reason: String) async {
#if DEBUG
        if MockSeed.isEnabled { return }
#endif
        guard let config, let token else { return }
        await library.refresh(config: config, token: token)
        if !library.tracks.isEmpty {
            downloads.setLibrary(tracks: library.tracks)
        }
        if library.refreshError == nil {
            telemetry.log("library.refresh", outcome: "succeeded",
                          props: ["libraryCount": library.tracks.count,
                                  "downloadedCount": downloads.downloadedLibraryCount])
            await ensureAutoCache()
            logSyncSucceededIfNeeded()
            if downloads.missingCount > 0
                || downloads.activeMusicCount
                    + downloads.queuedMusicCount > 0 {
                downloads.emitProgressSnapshot(force: false)
            }
        }
        await podcasts.syncNow(config: config, token: token)
        // Recent Episodes feed heads: bounded, throttled 6h,
        // background so refresh never waits on 26 feeds.
        Task { await podcasts.refreshRecentIfStale() }
        // Persistent artwork: sign only missing thumbnails and
        // prefetch in background, sequenced behind urgent music
        // sync (see ArtworkCacheLogic.shouldPrefetch).
        scheduleArtworkPrefetch()
        telemetry.flush()
    }

    // MARK: - Artwork prefetch

    /// Background thumbnail prefetch for the whole music library
    /// (unique artworkKeys, deduped) + synced podcast shows.
    /// Low concurrency (2), utility priority. Defers while a
    /// large urgent music sync is actively transferring; download
    /// events and foreground refresh re-check, and the task also
    /// re-checks every 15 s while the app stays alive. `force`
    /// is the Settings clear/refresh path.
    func scheduleArtworkPrefetch(force: Bool = false) {
#if DEBUG
        if MockSeed.isEnabled { return }
#endif
        guard isPaired else { return }
        if artworkPrefetchTask != nil, !force { return }
        artworkPrefetchTask?.cancel()
        artworkPrefetchGeneration += 1
        let generation = artworkPrefetchGeneration
        artworkPrefetchTask = Task { [weak self] in
            for _ in 0..<80 {
                guard let self, !Task.isCancelled,
                      generation == self.artworkPrefetchGeneration
                else { return }
                if ArtworkCacheLogic.shouldPrefetch(
                    missingMusicCount: self.downloads.missingCount,
                    activeMusicDownloads:
                        self.downloads.activeMusicCount,
                    force: force) {
                    await self.performArtworkPrefetch()
                    break
                }
                try? await Task.sleep(nanoseconds: 15_000_000_000)
            }
            if let self,
               generation == self.artworkPrefetchGeneration {
                self.artworkPrefetchTask = nil
            }
        }
    }

    private func performArtworkPrefetch() async {
        guard let config, let token else { return }
        let cache = ArtworkCacheStore.shared
        let missingKeys = library.missingArtworkKeys(cache: cache)
        if !missingKeys.isEmpty {
            await library.ensureSigned(
                config: config, token: token, keys: missingKeys)
            await cache.prefetch(
                library.artworkRequests(forKeys: missingKeys),
                concurrency: 2)
        }
        // Podcast show artwork for synced shows (public URLs,
        // identity = hash of URL). Episode artwork is fetched on
        // tap/download/Continue Listening, not for whole feeds.
        var seen = Set<ArtworkIdentity>()
        let showRequests: [ArtworkRequest] = podcasts.shows.compactMap {
            guard let identity =
                    ArtworkIdentity.remote(urlString: $0.artworkUrl),
                  let urlString = $0.artworkUrl,
                  let url = URL(string: urlString),
                  seen.insert(identity).inserted
            else { return nil }
            return ArtworkRequest(identity: identity, url: url)
        }
        if !showRequests.isEmpty {
            await cache.prefetch(showRequests, concurrency: 2)
        }
        await cache.refreshStats()
    }

    /// Settings clear/refresh: same-key artwork content changes
    /// have no manifest hash/version to invalidate on, so this
    /// is the manual path. Clears disk+memory, then re-prefetches.
    func clearArtworkCacheAndRefetch() async {
        await ArtworkCacheStore.shared.clear()
        scheduleArtworkPrefetch(force: true)
    }

    private func prefetchArtwork(identity: ArtworkIdentity?,
                                 url: URL?) {
        guard let identity, let url else { return }
        Task(priority: .utility) {
            _ = await ArtworkCacheStore.shared.image(
                identity: identity, url: url)
        }
    }

    /// Whole-library auto-cache. Classification (build 3): first
    /// sync / >half missing / >3 missing / explicit Download now
    /// goes to the urgent non-discretionary session; small top-ups
    /// (<=3 tracks) ride the discretionary session. Runs on every
    /// launch/foreground refresh, so the first open after updating
    /// from build 2 starts the urgent sync automatically — no tap
    /// required. Batch-signs missing keys in one request.
    func ensureAutoCache(explicit: Bool = false) async {
#if DEBUG
        if MockSeed.isEnabled { return }
#endif
        guard let config, let token else { return }
        if !explicit, !Prefs.autoCacheLibrary { return }
        await downloads.awaitReattach()
        downloads.setLibrary(tracks: library.tracks)
        let total = downloads.libraryTotalCount
        let missingCount = downloads.missingCount
        guard total > 0, missingCount > 0 else { return }
        let urgent = DownloadSyncLogic.isUrgentSync(
            downloadedCount: downloads.downloadedLibraryCount,
            totalCount: total, missingCount: missingCount,
            explicit: explicit)
        if urgent {
            // Promote any discretionary top-up jobs (incl. ones a
            // small sync queued earlier) into the urgent session.
            await downloads.cancelTopupMusicJobs()
        }
        let missing = library.tracks.filter {
            $0.isWatchPlayable && !downloads.isDownloaded(track: $0)
                && downloads.activeJobs[$0.id] == nil
        }
        guard !missing.isEmpty else { return }
        await library.ensureSigned(
            config: config, token: token, keys: missing.map(\.key))
        let enqueued = downloads.autoCacheLibrary(
            tracks: library.tracks, orderedIds: library.autoCacheOrder,
            signedUrlForKey: { library.cachedSignedUrl(forKey: $0) },
            urgent: urgent)
        if enqueued > 0 {
            downloadActivityThisSession = true
            loggedSyncComplete = false
            telemetry.log("music.download", outcome: "started",
                          props: ["kind": "music", "count": enqueued,
                                  "totalCount": total])
        }
    }

    /// Settings "Download now": explicit tap overrides the
    /// auto-cache toggle and the top-up classification — everything
    /// missing goes urgent now, and the 401 retry budget resets.
    func downloadNow() async {
        authRetryCounts.removeAll()
        await ensureAutoCache(explicit: true)
        downloads.emitProgressSnapshot(force: false)
    }

    /// Manual single-track download (swipe action): always urgent,
    /// promoting the track out of the top-up session if queued
    /// there. Signs fresh if the cached URL is stale.
    func downloadTrack(_ track: Track) async {
#if DEBUG
        if MockSeed.isEnabled { return }
#endif
        guard let config, let token else { return }
        await downloads.awaitReattach()
        if downloads.activeJobs[track.id] != nil {
            let promoted = await downloads.cancelTopupMusicJobs(
                onlyId: track.id)
            if promoted == 0 { return } // already urgent/in flight
        }
        guard let url = await library.signedUrl(
            config: config, token: token, key: track.key)
        else { return }
        downloads.downloadTrack(track, signedUrl: url)
        prefetchArtwork(identity: library.artworkIdentity(for: track),
                        url: library.artworkUrl(for: track))
        downloadActivityThisSession = true
        telemetry.log("music.download", outcome: "started",
                      props: ["kind": "music", "count": 1,
                              "totalCount": downloads.libraryTotalCount])
    }

    // MARK: - Download events / 401 self-heal

    private func wireDownloads() {
        downloads.onAuthFailure = { [weak self] job in
            self?.handleDownloadAuthFailure(job)
        }
        downloads.onEvent = { [weak self] event in
            self?.handleDownloadEvent(event)
        }
    }

    private func handleDownloadEvent(_ event: DownloadManager.Event) {
        // A draining/finished urgent sync may unblock deferred
        // artwork prefetch (no-op while one is already running).
        if ArtworkCacheLogic.shouldPrefetch(
            missingMusicCount: downloads.missingCount,
            activeMusicDownloads: downloads.activeMusicCount) {
            scheduleArtworkPrefetch()
        }
        switch event {
        case .progress(let snap, let flush):
            if snap.activeCount + snap.queuedCount > 0 {
                downloadActivityThisSession = true
            }
            telemetry.log("music.download", outcome: "observed",
                          props: ["kind": "music",
                                  "downloadedCount": snap.downloadedCount,
                                  "totalCount": snap.totalCount,
                                  "bytesDownloaded": Int(snap.progressBytes),
                                  "totalBytes": Int(snap.totalBytes),
                                  "percent": snap.percent,
                                  "activeCount": snap.activeCount,
                                  "queuedCount": snap.queuedCount])
            if flush { telemetry.flush() }
        case .completed(let job, let snap):
            authRetryCounts.removeValue(forKey: job.id)
            downloadActivityThisSession = true
            if job.kind == .episode {
                telemetry.log("music.download", outcome: "succeeded",
                              props: ["kind": "podcast", "count": 1,
                                      "downloadedCount": snap.downloadedCount,
                                      "totalCount": snap.totalCount,
                                      "bytesDownloaded": Int(snap.progressBytes),
                                      "totalBytes": Int(snap.totalBytes),
                                      "percent": snap.percent])
                telemetry.flush()
            } else {
                logSyncSucceededIfNeeded(snap)
            }
        case .failed(let job, let code, let snap):
            downloadActivityThisSession = true
            telemetry.log("music.download", outcome: "failed",
                          severity: "error",
                          props: ["kind": DownloadSyncLogic.telemetryKind(
                                    jobKind: job.kind.rawValue),
                                  "errorCode": code, "count": 1,
                                  "downloadedCount": snap.downloadedCount,
                                  "totalCount": snap.totalCount])
            // Flush when the batch drains, not per failure (a mass
            // 401 would otherwise flush 58 times; the queue also
            // auto-flushes at 20 events).
            if downloads.activeJobs.isEmpty { telemetry.flush() }
        }
    }

    /// One `succeeded` per completed library sync per session, and
    /// only if this session actually saw download activity (not on
    /// every launch of an already-complete library).
    private func logSyncSucceededIfNeeded(
        _ snap: DownloadProgressSnapshot? = nil) {
        let snap = snap ?? downloads.snapshot
        guard downloadActivityThisSession, !loggedSyncComplete,
              snap.totalCount > 0,
              snap.downloadedCount >= snap.totalCount
        else { return }
        loggedSyncComplete = true
        telemetry.log("music.download", outcome: "succeeded",
                      props: ["kind": "music",
                              "downloadedCount": snap.downloadedCount,
                              "totalCount": snap.totalCount,
                              "bytesDownloaded": Int(snap.progressBytes),
                              "totalBytes": Int(snap.totalBytes),
                              "percent": snap.percent])
        telemetry.flush()
    }

    /// Signed URL expired before the task ran (401/403): force
    /// re-sign that one track and re-enqueue urgent, bounded to
    /// DownloadSyncLogic.maxAuthRetries with 5/30/120s backoff.
    /// Episode 401/403 never reaches here (RSS URL, no re-sign);
    /// DownloadManager surfaces those as errors directly.
    private func handleDownloadAuthFailure(_ job: DownloadManager.Job) {
        guard job.kind == .music,
              let track = library.trackById[job.id] else { return }
        let attempt = (authRetryCounts[job.id] ?? 0) + 1
        guard let delay = DownloadSyncLogic.retryDelay(
            afterFailure: attempt) else {
            downloads.noteAuthRetryExhausted(jobId: job.id)
            return
        }
        authRetryCounts[job.id] = attempt
        Task { [weak self] in
            try? await Task.sleep(
                nanoseconds: UInt64(delay * 1_000_000_000))
            guard let self, let config = self.config,
                  let token = self.token,
                  !self.downloads.isDownloaded(track: track),
                  self.downloads.activeJobs[track.id] == nil
            else { return }
            let fresh = await self.library.signedUrl(
                config: config, token: token, key: track.key, force: true)
            guard let fresh,
                  !SignedURL.needsResign(url: fresh, now: Date(), margin: 60)
            else {
                // Sign endpoint unreachable/stale fallback: counts
                // against the same bounded budget, no busy loop.
                self.handleDownloadAuthFailure(job)
                return
            }
            self.downloads.downloadTrack(
                track, signedUrl: fresh, ignoreResume: true)
        }
    }

    // MARK: - Music playback

    private func requestNowPlaying() {
        nowPlayingRequest += 1
    }

    func clearPlaybackNotice() {
        playbackNotice = nil
        lastFailedPlayRequest = nil
    }

    func retryLastPlayback() {
        switch lastFailedPlayRequest {
        case .music(let tracks, let startAt, let context):
            playTracks(tracks, startAt: startAt, context: context)
        case .episode(let episode, let show):
            playEpisode(episode, show: show)
        case nil:
            break
        }
    }

    var hasFailedPlaybackRetry: Bool { lastFailedPlayRequest != nil }

    func playPlaylist(_ playlist: LibraryPlaylist,
                      startAt trackId: String? = nil,
                      shuffle: Bool? = nil) {
        let tracks = library.tracks(in: playlist).filter(\.isWatchPlayable)
        playTracks(tracks, startAt: trackId, context: playlist.id,
                   shuffle: shuffle)
    }

    func playAllTracks(startAt trackId: String? = nil,
                       shuffle: Bool? = nil) {
        playTracks(library.tracks.filter(\.isWatchPlayable),
                   startAt: trackId, context: "library",
                   shuffle: shuffle)
    }

    private func playTracks(_ tracks: [Track], startAt trackId: String?,
                            context: String, shuffle: Bool? = nil) {
        // Playlist Play/Shuffle buttons (build 25): Play forces
        // ordered playback from the top, Shuffle forces shuffle
        // on. Row taps pass nil and keep the current mode.
        if let shuffle { engine.setShuffle(shuffle) }
        playGeneration += 1
        let generation = playGeneration
        requestNowPlaying()
        // Tapping the loaded track: navigate only. No restart,
        // no play/pause change, position preserved.
        if let trackId,
           NavigationLogic.isSameLoadedItem(
               currentId: engine.current?.id,
               currentMode: engine.mode == .music ? "music" : "other",
               tappedId: trackId, tappedMode: "music") {
            playbackNotice = nil
            lastFailedPlayRequest = nil
            return
        }
        guard !tracks.isEmpty else {
            playbackNotice = PlaybackNotice(
                title: "Nothing to play", subtitle: "Music",
                message: "No playable tracks in this list.",
                isError: true)
            lastFailedPlayRequest = nil
            return
        }
        // Playlist Play/Shuffle (no explicit track): shuffle picks
        // a random opener, Play starts at the top.
        let startTrack: Track
        if let trackId, let tapped = tracks.first(where: { $0.id == trackId }) {
            startTrack = tapped
        } else if trackId == nil, engine.shuffleOn,
                  let random = tracks.randomElement() {
            startTrack = random
        } else {
            startTrack = tracks[0]
        }
        playbackNotice = PlaybackNotice(
            title: startTrack.title, subtitle: startTrack.artist,
            message: "Loading\u{2026}", isError: false,
            artworkIdentity: library.artworkIdentity(for: startTrack),
            artworkUrl: library.artworkUrl(for: startTrack))
        lastFailedPlayRequest = nil
#if DEBUG
        if MockSeed.isEnabled {
            engine.seedMock(
                entry: AudioEngine.Entry(
                    id: startTrack.id, title: startTrack.title,
                    subtitle: startTrack.artist,
                    album: startTrack.albumTitle,
                    durationSec: startTrack.durationSec,
                    url: URL(string: "https://mock.invalid/\(startTrack.id).mp3")!,
                    isLocal: true, artworkUrl: nil,
                    artworkData: MockSeed.musicArtworkData),
                mode: .music, position: 0,
                duration: startTrack.durationSec ?? 200,
                routeName: "Apple Watch Speaker", isSpeakerRoute: true,
                isPlaying: true)
            playbackNotice = nil
            return
        }
#endif
        guard let config, let token else {
            playbackNotice = PlaybackNotice(
                title: startTrack.title, subtitle: startTrack.artist,
                message: "Pair WaveC first, then tap again.",
                isError: true,
                artworkIdentity: library.artworkIdentity(for: startTrack),
                artworkUrl: library.artworkUrl(for: startTrack))
            lastFailedPlayRequest = .music(
                tracks: tracks, startAt: trackId, context: context)
            return
        }
        podcasts.stopPeriodicSync()
        Task {
            // One batch sign for the queue's streaming tracks.
            // Artwork is NOT signed here anymore: Now Playing reads
            // the persistent thumbnail cache by artworkKey, and
            // missing thumbnails prefetch in the background, so a
            // downloaded song starts instantly offline.
            let streamingKeys = tracks
                .filter { downloads.localUrl(track: $0) == nil }
                .map(\.key)
            await library.ensureSigned(
                config: config, token: token, keys: streamingKeys)
            guard generation == playGeneration else { return }
            let entries: [AudioEngine.Entry] = tracks.compactMap { track in
                if let local = downloads.localUrl(track: track) {
                    return entry(for: track, url: local, isLocal: true)
                }
                guard let signed = library.cachedSignedUrl(forKey: track.key)
                else { return nil }
                return entry(for: track, url: signed, isLocal: false)
            }
            // Never silently play a different song: if the tapped
            // track could not be signed (offline + not downloaded),
            // land on Now Playing with an honest error + retry.
            guard let start = entries.firstIndex(
                    where: { $0.id == startTrack.id }) else {
                playbackNotice = PlaybackNotice(
                    title: startTrack.title,
                    subtitle: startTrack.artist,
                    message: downloads.isDownloaded(track: startTrack)
                        ? "Couldn't start this track. Tap Retry."
                        : "Offline — this track isn't downloaded.",
                    isError: true,
                    artworkIdentity:
                        library.artworkIdentity(for: startTrack),
                    artworkUrl: library.artworkUrl(for: startTrack))
                lastFailedPlayRequest = .music(
                    tracks: tracks, startAt: trackId, context: context)
                telemetry.log("playback.error", screen: "music",
                              outcome: "failed", severity: "error",
                              props: ["kind": "music"])
                return
            }
            engine.playMusic(entries: entries, startIndex: start)
            playbackNotice = nil
            lastFailedPlayRequest = nil
            scheduleArtworkPrefetch()
            telemetry.log("playback.start", screen: "music",
                          props: ["kind": "music", "queueLength": entries.count,
                                  "downloaded": entries[start].isLocal])
        }
    }

    private func entry(for track: Track, url: URL, isLocal: Bool) -> AudioEngine.Entry {
        AudioEngine.Entry(
            id: track.id, title: track.title, subtitle: track.artist,
            album: track.albumTitle, durationSec: track.durationSec,
            url: url, isLocal: isLocal,
            artworkUrl: library.artworkUrl(for: track),
            artworkIdentity: library.artworkIdentity(for: track))
    }

    // MARK: - Podcast playback

    /// `forcePlay` is for explicit Play controls (the revealed
    /// swipe Play button, Continue Listening): on the loaded
    /// episode it resumes when paused instead of only
    /// navigating (build 14; the owner Dec 26: tapping Play on
    /// a slid-open episode row did nothing). A plain row tap
    /// keeps navigate-only for the loaded episode.
    func playEpisode(_ episode: Episode, show: Show,
                     forcePlay: Bool = false) {
        playGeneration += 1
        requestNowPlaying()
        if NavigationLogic.isSameLoadedItem(
            currentId: engine.current?.id,
            currentMode: engine.mode == .podcast ? "podcast" : "other",
            tappedId: episode.id, tappedMode: "podcast") {
            if NavigationLogic.shouldResumeLoaded(
                forcePlay: forcePlay, isPlaying: engine.isPlaying) {
#if DEBUG
                if MockSeed.isEnabled {
                    // Mock engine has no real player item to
                    // resume; re-seed as playing at position.
                    engine.seedMock(
                        entry: engine.current!,
                        mode: .podcast,
                        position: engine.position,
                        duration: engine.duration,
                        routeName: "AirPods Pro",
                        isSpeakerRoute: false, isPlaying: true)
                } else {
                    engine.resume()
                }
#else
                engine.resume()
#endif
            }
            playbackNotice = nil
            lastFailedPlayRequest = nil
            return
        }
        let artworkString = episode.artworkUrl ?? show.artworkUrl
        let artworkIdentity = ArtworkIdentity.remote(
            urlString: artworkString)
        let artworkUrl = artworkString.flatMap(URL.init(string:))
#if DEBUG
        if MockSeed.isEnabled {
            engine.seedMock(
                entry: AudioEngine.Entry(
                    id: episode.id, title: episode.title,
                    subtitle: show.title, album: nil,
                    durationSec: episode.durationSec,
                    url: URL(string: "https://mock.invalid/ep.mp3")!,
                    isLocal: false, artworkUrl: nil,
                    artworkData: MockSeed.podcastArtworkData),
                mode: .podcast,
                position: podcasts.progress(for: episode.id),
                duration: episode.durationSec ?? 3600,
                routeName: "AirPods Pro", isSpeakerRoute: false,
                isPlaying: true)
            playbackNotice = nil
            lastFailedPlayRequest = nil
            return
        }
#endif
        guard let config, let token else {
            playbackNotice = PlaybackNotice(
                title: episode.title, subtitle: show.title,
                message: "Pair WaveC first, then tap again.",
                isError: true, artworkIdentity: artworkIdentity,
                artworkUrl: artworkUrl)
            lastFailedPlayRequest = .episode(episode, show)
            return
        }
        currentPodcastShowId = show.id
        let local = downloads.localUrl(episode: episode)
        guard let url = local ?? URL(string: episode.audioUrl),
              url.scheme == "https" || url.isFileURL
        else {
            playbackNotice = PlaybackNotice(
                title: episode.title, subtitle: show.title,
                message: "This episode's audio link isn't playable.",
                isError: true, artworkIdentity: artworkIdentity,
                artworkUrl: artworkUrl)
            lastFailedPlayRequest = .episode(episode, show)
            telemetry.log("playback.error", screen: "podcasts",
                          outcome: "failed", severity: "error",
                          props: ["kind": "podcast"])
            return
        }
        let entry = AudioEngine.Entry(
            id: episode.id, title: episode.title, subtitle: show.title,
            album: nil, durationSec: episode.durationSec, url: url,
            isLocal: local != nil, artworkUrl: artworkUrl,
            artworkIdentity: artworkIdentity)
        prefetchArtwork(identity: artworkIdentity, url: artworkUrl)
        let resumeAt = podcasts.isPlayed(episode.id)
            ? 0 : podcasts.progress(for: episode.id)
        engine.playPodcast(entry: entry, startAt: resumeAt,
                           speed: podcasts.local.speed)
        playbackNotice = nil
        lastFailedPlayRequest = nil
        podcasts.recordProgress(
            episode: episode, showId: show.id, position: resumeAt)
        podcasts.startPeriodicSync(config: config, token: token)
        telemetry.log("playback.start", screen: "podcasts",
                      props: ["kind": "podcast", "downloaded": local != nil])
    }

    /// Manual episode download (swipe action): urgent download +
    /// episode artwork into the persistent cache, so downloaded
    /// episodes keep their art offline. Never navigates.
    func downloadEpisode(_ episode: Episode, show: Show) {
        downloads.downloadEpisode(episode)
        let artworkString = episode.artworkUrl ?? show.artworkUrl
        prefetchArtwork(
            identity: ArtworkIdentity.remote(urlString: artworkString),
            url: artworkString.flatMap(URL.init(string:)))
    }

    func flushPodcastSync() async {
        guard let config, let token else { return }
        await podcasts.syncNow(config: config, token: token)
    }

    // MARK: - Engine callbacks

    private func wireEngine() {
        engine.onProgress = { [weak self] entry, position in
            guard let self, let showId = self.currentPodcastShowId else { return }
            // Rebuild a minimal episode record for lastPlayed snapshot.
            let episode = Episode(
                id: entry.id, showId: showId, title: entry.title,
                audioUrl: entry.isLocal
                    ? (self.podcasts.local.lastPlayedEpisode?.audioUrl ?? "")
                    : entry.url.absoluteString,
                publishedAt: self.podcasts.local.lastPlayedEpisode?.publishedAt ?? "",
                durationSec: entry.durationSec,
                artworkUrl: entry.artworkUrl?.absoluteString,
                episodeDescription: nil)
            self.podcasts.recordProgress(
                episode: episode, showId: showId, position: position)
        }
        engine.onItemFinished = { [weak self] entry in
            guard let self else { return }
            if self.engine.mode == .podcast {
                self.podcasts.markPlayed(episodeId: entry.id)
                self.podcasts.stopPeriodicSync()
                Task { await self.flushPodcastSync() }
                self.telemetry.log("playback.finish", screen: "podcasts",
                                   props: ["kind": "podcast", "played": true])
            }
        }
        engine.onItemFailed = { [weak self] entry in
            guard let self, let config = self.config, let token = self.token
            else { return }
            Task {
                // Most likely an expired signed URL: force re-sign once.
                if self.engine.mode == .music,
                   let track = self.library.trackById[entry.id],
                   let fresh = await self.library.signedUrl(
                    config: config, token: token, key: track.key, force: true) {
                    self.engine.retryCurrent(with: fresh)
                    self.telemetry.log("playback.retry", screen: "music",
                                       outcome: "started",
                                       props: ["kind": "music", "attempt": 1])
                } else {
                    self.telemetry.log("playback.error",
                                       outcome: "failed",
                                       severity: "error",
                                       props: ["kind": self.engine.mode == .podcast
                                                ? "podcast" : "music"])
                }
            }
        }
    }
}
