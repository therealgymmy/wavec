import AVFoundation
import Combine
import Foundation
import UIKit
import MediaPlayer
import WidgetKit

/// Playback engine. Music and podcasts never mix: separate modes,
/// separate queues, mirroring the phone. Progressive MP3 + HTTP Range
/// streaming (signed URLs) or local files; AVPlayer handles Range.
/// Cellular streaming is first-class (Ultra 3 plan); downloads are the
/// battery-saver path, not a requirement.
@MainActor
final class AudioEngine: NSObject, ObservableObject {
    enum Mode: Equatable { case idle, music, podcast }
    enum RepeatMode: Int { case off = 0, all = 1, one = 2 }

    struct Entry: Identifiable, Equatable {
        var id: String          // trackId or episodeId
        var title: String
        var subtitle: String    // artist or show
        var album: String?
        var durationSec: Double?
        var url: URL            // local file or signed/publisher https
        var isLocal: Bool
        var artworkUrl: URL?
        /// Stable disk-cache identity (music artworkKey hash /
        /// podcast artwork URL hash). Lets Now Playing + system
        /// Now Playing artwork render offline after relaunch,
        /// when the signed artworkUrl no longer exists.
        var artworkIdentity: ArtworkIdentity? = nil
        /// Locally generated/bundled artwork (DEBUG mock seed);
        /// real tracks/podcasts use artworkUrl/artworkIdentity.
        var artworkData: Data? = nil
    }

    @Published private(set) var mode: Mode = .idle
    @Published private(set) var current: Entry?
    @Published private(set) var isPlaying = false
    @Published private(set) var isBuffering = false
    @Published private(set) var position: Double = 0
    @Published private(set) var duration: Double = 0
    @Published private(set) var routeName = ""
    @Published private(set) var isSpeakerRoute = false
    @Published var shuffleOn = Prefs.shuffleOn
    @Published var repeatMode = RepeatMode(rawValue: Prefs.repeatMode) ?? .off
    @Published private(set) var podcastSpeed: Double = 1
    /// App gain (AVPlayer.volume), persisted, default 1.0. This
    /// is NOT system volume: watchOS gives apps no public
    /// system-volume setter (outputVolume is read-only,
    /// MPVolumeView unavailable), so gain is capped by the
    /// system/route level. Crown on Now Playing adjusts this.
    /// Build 15: discrete levels 1-10. A legacy continuous
    /// stored gain snaps to the nearest level at launch so
    /// the pill UI is always exact.
    @Published private(set) var appVolumeGain: Double =
        VolumeLogic.gain(
            forLevel: VolumeLogic.level(
                forGain: Prefs.appVolumeGain))

    var volumeLevel: Int {
        VolumeLogic.level(forGain: appVolumeGain)
    }
    /// Read-only system/route output volume, observed so the
    /// volume sheet/HUD can show an honest effective level and
    /// stay truthful across speaker <-> AirPods route changes.
    @Published private(set) var systemOutputVolume: Double = 1
    /// Honest playback failure for Now Playing (stream failed
    /// after re-sign/watchdog recovery). Cleared on new load /
    /// successful resume; never a silent stuck pause icon.
    @Published private(set) var playbackError: String?

    var effectiveVolume: Double {
        VolumeLogic.effective(appGain: appVolumeGain,
                              systemVolume: systemOutputVolume)
    }

    /// Podcast episode finished (mark played + sync flush upstream).
    var onItemFinished: ((Entry) -> Void)?
    /// Item failed to load (likely expired signed URL): upstream
    /// re-signs and calls retryCurrent(with:) once.
    var onItemFailed: ((Entry) -> Void)?
    /// Throttled progress for podcast resume/sync (every ~5 s + pause).
    var onProgress: ((Entry, Double) -> Void)?

    private let player = AVQueuePlayer()
    private var entries: [Entry] = []       // play order
    private var originalOrderIds: [String] = [] // pre-shuffle order
    private var currentIndex = 0
    private var itemEntry: [ObjectIdentifier: Entry] = [:]
    private var cancellables: Set<AnyCancellable> = []
    private var timeObserver: Any?
    private var itemStatusObservation: NSKeyValueObservation?
    private var lastProgressReport: Double = -10
    private var failedEntryIds: Set<String> = []
    private var wasPlayingBeforeInterruption = false
    private var artworkCache: [String: UIImage] = [:]
    private var lastSnapshotSignature: String?
    /// DEBUG mock seed has no AVPlayer item; the player's initial
    /// paused status must not overwrite the seeded play state.
    private var playerStatusSuppressed = false
    /// User/system intent, separate from the published icon state.
    /// Build 5 (the owner Dec 25): after a track ends or an item
    /// fails, AVQueuePlayer empties (currentItem == nil) while
    /// `current` is retained; build 4 resume() guard-failed on
    /// the nil item and the play button was a dead no-op — icon
    /// stuck on play, music paused. Intent + reload-on-resume +
    /// watchdog below fix both directions.
    private var wantsToPlay = false
    private var lastExplicitResumeAt: Date?
    private var resumeWatchdog: Task<Void, Never>?
    private var transportGeneration = 0

    override init() {
        super.init()
        player.automaticallyWaitsToMinimizeStalling = true
        player.volume = Float(appVolumeGain)
        configureSession()
        updateSystemVolume()
        configureRemoteCommands()
        observePlayer()
        observeSessionNotifications()
        updateRoute()
    }

#if DEBUG
    /// Self-test only: pause the player behind the engine's back
    /// (system/AirPods external-pause simulation).
    func debugExternalPause() { player.pause() }

    func debugStateLine() -> String {
        let item = player.currentItem
        return "isPlaying=\(isPlaying) wants=\(wantsToPlay) buffering=\(isBuffering) "
            + "status=\(player.timeControlStatus.rawValue) "
            + "rate=\(player.rate) pos=\(String(format: "%.2f", position)) "
            + "dur=\(String(format: "%.2f", duration)) "
            + "item=\(item == nil ? "nil" : String(item!.status.rawValue)) "
            + "current=\(current?.id ?? "nil")"
    }

    func seedMock(entry: Entry, mode: Mode, position: Double,
                  duration: Double, routeName: String,
                  isSpeakerRoute: Bool, isPlaying: Bool = true) {
        playerStatusSuppressed = true
        self.mode = mode
        current = entry
        entries = [entry]
        currentIndex = 0
        self.position = position
        self.duration = duration
        self.isPlaying = isPlaying
        wantsToPlay = isPlaying
        self.routeName = routeName
        self.isSpeakerRoute = isSpeakerRoute
        if mode == .podcast { podcastSpeed = 1.25 }
    }

    /// Screenshot matrix: volume HUD / sheet / error states.
    func seedMockVolume(appGain: Double, systemVolume: Double) {
        appVolumeGain = VolumeLogic.clamp(appGain)
        systemOutputVolume = VolumeLogic.clamp(systemVolume)
        player.volume = Float(appVolumeGain)
    }

    func seedMockPlaybackError(_ message: String?) {
        playbackError = message
    }
#endif

    // MARK: - Session / route

    private func configureSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [])
        try? session.setActive(true)
    }

    private func updateRoute() {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        routeName = outputs.first?.portName ?? ""
        isSpeakerRoute = outputs.contains { $0.portType == .builtInSpeaker }
        updateSystemVolume()
    }

    private func updateSystemVolume() {
        let value = Double(AVAudioSession.sharedInstance().outputVolume)
        if value.isFinite {
            systemOutputVolume = VolumeLogic.clamp(value)
        }
    }

    /// Level entry point (sheet pills/steppers/accessibility).
    /// Applies immediately mid-playback, persists. Level 1 is
    /// the floor (quietest audible, not mute).
    func setVolumeLevel(_ level: Int) {
        crownAccumulator.reset()
        lastCrownInputAt = ProcessInfo.processInfo.systemUptime
        let gain = VolumeLogic.gain(forLevel: level)
        appVolumeGain = gain
        player.volume = Float(gain)
        Prefs.appVolumeGain = gain
    }

    func adjustVolumeLevel(by steps: Int) {
        setVolumeLevel(volumeLevel + steps)
    }

    /// Crown input (build 15 discrete levels): the binding
    /// still steps in 1/300 position detents, but detents
    /// only accumulate (with decay) toward the next level —
    /// ~30 detents per level, incidental bumps decay to
    /// nothing, fast-spin excess is discarded at input
    /// (build 12 no-momentum rule). Gain changes only in
    /// whole levels, one at a time.
    private var lastCrownInputAt: TimeInterval?
    private var crownAccumulator = CrownLevelAccumulator()
    /// Last binding position seen, to derive signed detents.
    private var lastCrownBindingPosition: Double?

    func applyCrownVolumeInput(requestedGain: Double) {
        let now = ProcessInfo.processInfo.systemUptime
        lastCrownInputAt = now
        let reqPos = VolumeLogic.crownPosition(
            forGain: requestedGain)
        let basePos = lastCrownBindingPosition
            ?? VolumeLogic.crownPosition(forGain: appVolumeGain)
        lastCrownBindingPosition = reqPos
        let detents = (reqPos - basePos) / VolumeLogic.crownStep
        let steps = crownAccumulator.add(detents: detents, now: now)
        guard steps != 0 else { return }
        let next = VolumeLogic.clampLevel(volumeLevel + steps)
        guard next != volumeLevel else { return }
        let gain = VolumeLogic.gain(forLevel: next)
        appVolumeGain = gain
        player.volume = Float(gain)
        Prefs.appVolumeGain = gain
        // Re-anchor the binding at the new level so further
        // rotation measures detents from here.
        lastCrownBindingPosition = VolumeLogic.crownPosition(
            forGain: gain)
    }

    // Speaker is first-class (the owner uses it ~half the time), but
    // watchOS has no programmatic speaker override
    // (AVAudioSessionPortOverrideSpeaker is API_UNAVAILABLE on
    // watchOS): with no Bluetooth route, playback uses the
    // built-in speaker; with AirPods connected, the route is
    // chosen in Control Center. UI shows the route honestly in
    // the volume sheet, never a fake speaker toggle.

    private func observeSessionNotifications() {
        // outputVolume is KVO-observable (read-only). Route
        // changes also refresh it via updateRoute().
        AVAudioSession.sharedInstance()
            .publisher(for: \.outputVolume)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                Task { @MainActor in self?.updateSystemVolume() }
            }
            .store(in: &cancellables)
        let center = NotificationCenter.default
        center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil, queue: .main) { [weak self] note in
            Task { @MainActor in self?.handleInterruption(note) }
        }
        center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil, queue: .main) { [weak self] note in
            Task { @MainActor in
                guard let self else { return }
                self.updateRoute()
                let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey]
                    as? UInt
                if reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
                   self.wantsToPlay {
                    // AirPods disconnected: pause rather than blast speaker.
                    self.pause()
                }
            }
        }
    }

    private func handleInterruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw)
        else { return }
        switch type {
        case .began:
            wasPlayingBeforeInterruption = wantsToPlay
            if wantsToPlay { pause() }
        case .ended:
            let optionsRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            if wasPlayingBeforeInterruption && options.contains(.shouldResume) {
                resume()
            }
            wasPlayingBeforeInterruption = false
        @unknown default:
            break
        }
    }

    // MARK: - Queue loading

    func playMusic(entries newEntries: [Entry], startIndex: Int) {
        guard !newEntries.isEmpty else { return }
        mode = .music
        failedEntryIds.removeAll()
        originalOrderIds = newEntries.map(\.id)
        var ordered = newEntries
        var start = min(max(startIndex, 0), ordered.count - 1)
        if shuffleOn {
            let first = ordered.remove(at: start)
            ordered.shuffle()
            ordered.insert(first, at: 0)
            start = 0
        }
        entries = ordered
        loadWindow(from: start, autoplay: true, startAt: 0)
    }

    func playPodcast(entry: Entry, startAt: Double, speed: Double) {
        mode = .podcast
        failedEntryIds.removeAll()
        originalOrderIds = [entry.id]
        podcastSpeed = speed
        entries = [entry]
        loadWindow(from: 0, autoplay: true, startAt: startAt)
    }

    /// Rebuild the current item with a fresh URL after a load failure
    /// (expired signed URL), preserving position and play state.
    func retryCurrent(with url: URL) {
        guard var entry = current else { return }
        entry.url = url
        entries[currentIndex] = entry
        loadWindow(from: currentIndex, autoplay: wantsToPlay, startAt: position)
    }

    /// AVQueuePlayer holds current + next only: bounds memory, lets
    /// repeat-one/shuffle/end-of-queue be decided here, and avoids
    /// minting signed URLs for a whole queue up front.
    private func loadWindow(from index: Int, autoplay: Bool, startAt: Double) {
        guard entries.indices.contains(index) else { stop(); return }
        transportGeneration += 1
        resumeWatchdog?.cancel()
        resumeWatchdog = nil
        currentIndex = index
        current = entries[index]
        playbackError = nil
        player.volume = Float(appVolumeGain)
        position = startAt
        duration = entries[index].durationSec ?? 0
        lastProgressReport = -10
        player.removeAllItems()
        itemEntry.removeAll()
        insertItem(for: entries[index])
        if let next = nextIndex(after: index) {
            insertItem(for: entries[next])
        }
        if startAt > 0 {
            player.seek(to: CMTime(seconds: startAt, preferredTimescale: 600),
                        toleranceBefore: .zero, toleranceAfter: .zero)
        }
        if autoplay {
            resumeInternal(allowReload: false)
        } else {
            wantsToPlay = false
            isPlaying = false
            isBuffering = false
            updateNowPlaying()
        }
        loadArtworkIfNeeded(for: entries[index])
        if let next = nextIndex(after: index) {
            loadArtworkIfNeeded(for: entries[next])
        }
    }

    private func insertItem(for entry: Entry) {
        let item = AVPlayerItem(url: entry.url)
        item.preferredForwardBufferDuration = entry.isLocal ? 0 : 30
        itemEntry[ObjectIdentifier(item)] = entry
        if player.canInsert(item, after: nil) {
            player.insert(item, after: nil)
        }
    }

    private func nextIndex(after index: Int) -> Int? {
        guard mode == .music else { return nil }
        return QueueLogic.nextIndex(current: index, count: entries.count,
                                    repeatRaw: repeatMode.rawValue)
    }

    /// Replace only the queued next item (shuffle/repeat toggles).
    /// Recreating the current item via loadWindow would restart
    /// buffering and risk position resets; the playing item and
    /// its position are untouched here.
    private func refreshQueuedNext() {
        guard mode == .music, player.currentItem != nil else { return }
        for item in player.items().dropFirst() {
            player.remove(item)
            itemEntry.removeValue(forKey: ObjectIdentifier(item))
        }
        if let next = nextIndex(after: currentIndex) {
            insertItem(for: entries[next])
            loadArtworkIfNeeded(for: entries[next])
        }
    }

    // MARK: - Transport

    func togglePlayPause() { wantsToPlay ? pause() : resume() }

    func resume() { resumeInternal(allowReload: true) }

    private func resumeInternal(allowReload: Bool) {
        guard current != nil, entries.indices.contains(currentIndex) else {
            wantsToPlay = false
            isPlaying = false
            return
        }
        // Dead-resume fix: queue emptied at track end / item
        // failure (currentItem nil) or item failed — reload the
        // current entry instead of guard-failing into a stuck
        // play icon. Replay from top when at/after the end.
        let atEnd = duration > 0 && position >= duration - 0.25
        if allowReload,
           player.currentItem == nil
            || player.currentItem?.status == .failed {
            failedEntryIds.remove(current!.id)
            loadWindow(from: currentIndex, autoplay: true,
                       startAt: atEnd ? 0 : position)
            return
        }
        if atEnd { seek(to: 0) }
        configureSession()
        if mode == .podcast {
            player.playImmediately(atRate: Float(podcastSpeed))
        } else {
            player.play()
        }
        wantsToPlay = true
        isPlaying = true
        lastExplicitResumeAt = Date()
        updateNowPlaying()
        scheduleResumeWatchdog()
    }

    /// A resume that genuinely never starts (failed item behind
    /// a non-nil currentItem, dead audio session, expired URL
    /// with no re-sign path) must not stick on the pause icon
    /// while silent, and a recoverable one gets exactly one
    /// reload. Checks at 2.5/5/7.5 s; loading/waiting items are
    /// left alone (slow cellular buffering is not failure).
    private func scheduleResumeWatchdog(recoveryAttempted: Bool = false) {
        resumeWatchdog?.cancel()
        let generation = transportGeneration
        resumeWatchdog = Task { [weak self] in
            for check in 0..<3 {
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                guard let self, !Task.isCancelled,
                      generation == self.transportGeneration,
                      self.wantsToPlay else { return }
                let status = self.player.timeControlStatus
                if status == .playing { return }
                let item = self.player.currentItem
                let itemDead = item == nil || item?.status == .failed
                let pausedReady = status == .paused
                    && item?.status == .readyToPlay
                guard itemDead || pausedReady else { continue }
                // Give the re-sign path (onItemFailed) a head
                // start; a definitively dead item (nil/failed)
                // acts at the second check, paused-ready at
                // the last (slow session activation).
                guard check == 2 || (check >= 1 && itemDead)
                else { continue }
                if !recoveryAttempted,
                   self.entries.indices.contains(self.currentIndex) {
                    // Keep the failed marker: if the reload fails
                    // again, observeItemStatus must see it as the
                    // second failure and settle. Removing it here
                    // looped reload->fail->reload forever with the
                    // icon stuck on pause (self-test I). Only an
                    // explicit user resume clears the marker.
                    let atEnd = self.duration > 0
                        && self.position >= self.duration - 0.25
                    self.loadWindow(from: self.currentIndex,
                                    autoplay: true,
                                    startAt: atEnd ? 0 : self.position)
                    // loadWindow bumped the generation and its
                    // resume scheduled a fresh watchdog; replace
                    // it with a settle-only one so recovery is
                    // attempted exactly once per explicit resume.
                    self.scheduleResumeWatchdog(recoveryAttempted: true)
                } else {
                    self.wantsToPlay = false
                    self.isPlaying = false
                    self.isBuffering = false
                    self.playbackError =
                        "Couldn't play — check connection or download."
                    self.player.pause()
                    self.updateNowPlaying()
                    if let current = self.current,
                       !self.failedEntryIds.contains(current.id) {
                        self.failedEntryIds.insert(current.id)
                        self.onItemFailed?(current)
                    }
                }
                return
            }
        }
    }

    private func scheduleGraceRecheck() {
        let generation = transportGeneration
        let resumeAt = lastExplicitResumeAt ?? Date()
        Task { [weak self] in
            let wait = QueueLogic.resumeGraceSec + 0.15
                - Date().timeIntervalSince(resumeAt)
            if wait > 0 {
                try? await Task.sleep(
                    nanoseconds: UInt64(wait * 1_000_000_000))
            }
            guard let self, generation == self.transportGeneration,
                  self.wantsToPlay,
                  self.player.timeControlStatus == .paused,
                  self.player.currentItem?.status == .readyToPlay
            else { return }
            // Still paused with a ready item past grace:
            // external pause inside the window. (Dead items are
            // the watchdog's job, not this recheck's.)
            self.wantsToPlay = false
            self.isPlaying = false
            self.isBuffering = false
            self.resumeWatchdog?.cancel()
            self.resumeWatchdog = nil
            self.updateNowPlaying()
        }
    }

    func pause() {
        transportGeneration += 1
        resumeWatchdog?.cancel()
        resumeWatchdog = nil
        player.pause()
        wantsToPlay = false
        isPlaying = false
        isBuffering = false
        lastExplicitResumeAt = nil
        reportProgress(force: true)
        updateNowPlaying()
    }

    func stop() {
        transportGeneration += 1
        resumeWatchdog?.cancel()
        resumeWatchdog = nil
        wantsToPlay = false
        player.pause()
        player.removeAllItems()
        mode = .idle
        current = nil
        entries = []
        originalOrderIds = []
        isPlaying = false
        playbackError = nil
        position = 0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        publishComplicationSnapshot(force: true)
    }

    func next() {
        guard mode == .music, let next = nextIndex(after: currentIndex)
            ?? (currentIndex + 1 < entries.count ? currentIndex + 1 : nil)
        else { return }
        loadWindow(from: next, autoplay: true, startAt: 0)
    }

    func previous() {
        guard mode == .music else { seek(to: 0); return }
        if position > 3 {
            seek(to: 0)
        } else if currentIndex > 0 {
            loadWindow(from: currentIndex - 1, autoplay: true, startAt: 0)
        } else {
            seek(to: 0)
        }
    }

    func seek(to seconds: Double) {
        let target = max(0, duration > 0 ? min(seconds, duration) : seconds)
        player.seek(to: CMTime(seconds: target, preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: .zero)
        position = target
        reportProgress(force: true)
        updateNowPlaying()
        publishComplicationSnapshot(force: true)
    }

    func skip(by seconds: Double) { seek(to: position + seconds) }

    func setPodcastSpeed(_ speed: Double) {
        podcastSpeed = min(max(speed, 0.8), 2.0)
        if wantsToPlay && mode == .podcast {
            player.rate = Float(podcastSpeed)
        }
        updateNowPlaying()
    }

    func setShuffle(_ on: Bool) {
        shuffleOn = on
        Prefs.shuffleOn = on
        guard mode == .music, entries.count > 1 else { return }
        // Phone semantics (shuffleQueue.ts): prefix through current
        // is immutable; ON shuffles the upcoming tail, OFF restores
        // the tail to original relative order. Only the queued
        // next item is swapped — current playback never restarts.
        if on {
            let head = Array(entries[...currentIndex])
            var tail = Array(entries[(currentIndex + 1)...])
            tail.shuffle()
            entries = head + tail
        } else {
            let order = QueueLogic.unshuffleUpcomingIds(
                queueIds: entries.map(\.id), currentIndex: currentIndex,
                originalIds: originalOrderIds)
            let byId = Dictionary(entries.map { ($0.id, $0) },
                                  uniquingKeysWith: { first, _ in first })
            entries = order.compactMap { byId[$0] }
        }
        refreshQueuedNext()
    }

    func setRepeat(_ mode: RepeatMode) {
        repeatMode = mode
        Prefs.repeatMode = mode.rawValue
        if self.mode == .music { refreshQueuedNext() }
    }

    // MARK: - Observation

    private func observePlayer() {
        player.publisher(for: \.currentItem)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] item in
                Task { @MainActor in self?.currentItemChanged(item) }
            }
            .store(in: &cancellables)
        player.publisher(for: \.timeControlStatus)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                Task { @MainActor in
                    guard let self, !self.playerStatusSuppressed else { return }
                    // Read CURRENT status, never the event payload:
                    // delivery is async, so a stale .paused from
                    // before a resume (or stale .playing from
                    // before a pause) would otherwise clobber the
                    // fresh intent and stick the icon.
                    let status = self.player.timeControlStatus
                    if status == .playing { self.wantsToPlay = true }
                    let sinceResume = self.lastExplicitResumeAt.map {
                        Date().timeIntervalSince($0)
                    }
                    let derived = QueueLogic.deriveIsPlaying(
                        intent: self.wantsToPlay,
                        timeControlRaw: status.rawValue,
                        secondsSinceExplicitResume: sinceResume)
                    if status == .paused && !derived {
                        // Genuine external pause (past grace).
                        self.wantsToPlay = false
                        self.resumeWatchdog?.cancel()
                        self.resumeWatchdog = nil
                    } else if status == .paused && derived {
                        // Paused inside resume grace: either a
                        // stale event (status will move to
                        // waiting/playing) or an external pause
                        // that landed inside the window. Recheck
                        // at grace expiry so the latter cannot
                        // stick on the pause icon.
                        self.scheduleGraceRecheck()
                    }
                    let changed = derived != self.isPlaying
                    self.isPlaying = derived
                    self.isBuffering = status == .waitingToPlayAtSpecifiedRate
                        && self.wantsToPlay
                    if changed { self.updateNowPlaying() }
                }
            }
            .store(in: &cancellables)
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600),
            queue: .main) { [weak self] time in
            Task { @MainActor in
                guard let self, self.current != nil else { return }
                self.position = time.seconds.isFinite ? time.seconds : 0
                if let itemDuration = self.player.currentItem?.duration.seconds,
                   itemDuration.isFinite, itemDuration > 0,
                   abs(itemDuration - self.duration) > 0.5 {
                    // Duration just became known (or corrected):
                    // republish, or a snapshot saved with
                    // duration 0 reads idle in the widget and
                    // the complication arc never appears.
                    self.duration = itemDuration
                    self.updateNowPlaying()
                }
                self.reportProgress(force: false)
            }
        }
        NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: nil, queue: .main) { [weak self] note in
            Task { @MainActor in
                guard let self,
                      let item = note.object as? AVPlayerItem,
                      let entry = self.itemEntry[ObjectIdentifier(item)],
                      entry.id == self.current?.id
                else { return }
                self.itemFinished(entry)
            }
        }
    }

    private func currentItemChanged(_ item: AVPlayerItem?) {
        guard let item, let entry = itemEntry[ObjectIdentifier(item)] else { return }
        if entry.id != current?.id {
            // Queue advanced to the pre-inserted next item.
            if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
                currentIndex = idx
            }
            current = entry
            position = 0
            duration = entry.durationSec ?? 0
            lastProgressReport = -10
            // Top up the window with the following entry.
            if player.items().count < 2, let next = nextIndex(after: currentIndex) {
                insertItem(for: entries[next])
            }
            loadArtworkIfNeeded(for: entry)
        }
        observeItemStatus(item, entry: entry)
        updateNowPlaying()
    }

    private func observeItemStatus(_ item: AVPlayerItem, entry: Entry) {
        itemStatusObservation?.invalidate()
        itemStatusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            guard item.status == .failed else { return }
            Task { @MainActor in
                guard let self, self.current?.id == entry.id else { return }
                if self.failedEntryIds.contains(entry.id) {
                    // Second failure (re-sign/reload already
                    // tried): settle on play icon, never stick.
                    self.wantsToPlay = false
                    self.isPlaying = false
                    self.isBuffering = false
                    self.playbackError =
                        "Couldn't play — check connection or download."
                    self.player.pause()
                    self.updateNowPlaying()
                    return
                }
                self.failedEntryIds.insert(entry.id)
                // Keep intent: upstream re-signs + retryCurrent
                // (autoplay = wantsToPlay), watchdog reloads or
                // settles if no retry lands. Icon stays pause
                // (buffering) only while recovery is plausible.
                self.isBuffering = self.wantsToPlay
                if self.wantsToPlay {
                    self.lastExplicitResumeAt = Date()
                    self.scheduleResumeWatchdog()
                } else {
                    self.isPlaying = false
                }
                self.onItemFailed?(entry)
            }
        }
    }

    private func itemFinished(_ entry: Entry) {
        if mode == .podcast {
            wantsToPlay = false
            isPlaying = false
            isBuffering = false
            player.pause()
            position = duration
            onItemFinished?(entry)
            updateNowPlaying()
            return
        }
        // Music: if a next entry exists it is already queued and
        // AVQueuePlayer auto-advances; currentItemChanged handles the
        // transition. (Queue item count races the removal of the
        // finished item, so decide from entries, not player.items().)
        if nextIndex(after: currentIndex) == nil {
            if repeatMode == .one {
                loadWindow(from: currentIndex, autoplay: true, startAt: 0)
            } else if repeatMode == .all, !entries.isEmpty {
                loadWindow(from: 0, autoplay: true, startAt: 0)
            } else {
                // End of queue: AVQueuePlayer empties and sits in
                // waiting/rate=1; pause it so status is honest,
                // and clear intent so the icon shows play.
                // Resume reloads the entry (currentItem is nil).
                wantsToPlay = false
                isPlaying = false
                isBuffering = false
                player.pause()
                onItemFinished?(entry)
                updateNowPlaying()
            }
        }
    }

    private func reportProgress(force: Bool) {
        guard mode == .podcast, let current else { return }
        if force || abs(position - lastProgressReport) >= 5 {
            lastProgressReport = position
            onProgress?(current, position)
        }
    }

    // MARK: - Now Playing + remote commands

    /// One artwork path for views + system Now Playing: the
    /// shared persistent cache (memory -> disk -> network),
    /// keyed by stable identity, never by signed URL. The small
    /// in-engine dictionary only holds the decoded image for
    /// MPMediaItemArtwork; it is not a second cache policy.
    private func artworkCacheKey(for entry: Entry) -> String {
        entry.artworkIdentity?.fileName ?? entry.id
    }

    private func loadArtworkIfNeeded(for entry: Entry) {
        let key = artworkCacheKey(for: entry)
        guard artworkCache[key] == nil else { return }
        Task { [weak self] in
            guard let image = await ArtworkCacheStore.shared.image(
                identity: entry.artworkIdentity,
                url: entry.artworkUrl, data: entry.artworkData),
                  let self
            else { return }
            self.artworkCache[key] = image
            if self.current?.id == entry.id { self.updateNowPlaying() }
        }
    }

    private func updateNowPlaying() {
        guard let current else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: current.title,
            MPMediaItemPropertyArtist: current.subtitle,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying
                ? (mode == .podcast ? podcastSpeed : 1.0) : 0.0,
            MPNowPlayingInfoPropertyMediaType: mode == .podcast
                ? MPNowPlayingInfoMediaType.audio.rawValue
                : MPNowPlayingInfoMediaType.audio.rawValue,
        ]
        if let album = current.album { info[MPMediaItemPropertyAlbumTitle] = album }
        if duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = duration }
        if let image = artworkCache[artworkCacheKey(for: current)] {
            info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(
                boundsSize: image.size) { _ in image }
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = isPlaying ? .playing : .paused
        publishComplicationSnapshot()
    }

    /// On launch with no queue (e.g. app was killed while paused),
    /// clear any stale complication snapshot to idle. A live queue
    /// (background playback) is left untouched.
    func publishComplicationIdleIfNoQueue() {
        // Force-publish either way: heals a stale/idle snapshot
        // left by a previous build or a killed app, so the
        // complication never sits on an empty track while a
        // queue exists.
        publishComplicationSnapshot(force: true)
    }

    /// Write the App Group snapshot + reload the complication, but
    /// only on real transitions (track/play-state/rate/duration
    /// signature change, or forced seek). Progress between
    /// transitions is system-animated in the widget from the
    /// timer interval, costing no reload budget.
    private func publishComplicationSnapshot(force: Bool = false) {
        let snapshot: NowPlayingSnapshot
        if let current, mode != .idle {
            snapshot = NowPlayingSnapshot(
                title: current.title, artist: current.subtitle,
                kind: mode == .podcast ? "podcast" : "music",
                isPlaying: isPlaying, elapsed: position,
                duration: duration,
                rate: mode == .podcast ? podcastSpeed : 1,
                updatedAt: Date())
        } else {
            snapshot = .idle
        }
        let signature = [
            snapshot.kind, snapshot.title,
            snapshot.isPlaying ? "1" : "0",
            String(snapshot.rate), String(Int(snapshot.duration)),
        ].joined(separator: "|")
        guard force || signature != lastSnapshotSignature else { return }
        lastSnapshotSignature = signature
        NowPlayingSnapshotStore.save(snapshot)
        WidgetCenter.shared.reloadTimelines(ofKind: "WaveCWidget")
    }

    private func configureRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.resume() }
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.pause() }
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.togglePlayPause() }
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.next() }
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.previous() }
            return .success
        }
        center.skipForwardCommand.preferredIntervals = [30]
        center.skipForwardCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.skip(by: 30) }
            return .success
        }
        center.skipBackwardCommand.preferredIntervals = [15]
        center.skipBackwardCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.skip(by: -15) }
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent
            else { return .commandFailed }
            let target = event.positionTime
            Task { @MainActor in self?.seek(to: target) }
            return .success
        }
        center.changePlaybackRateCommand.supportedPlaybackRates =
            [0.8, 1.0, 1.25, 1.5, 1.75, 2.0]
        center.changePlaybackRateCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackRateCommandEvent
            else { return .commandFailed }
            let rate = Double(event.playbackRate)
            Task { @MainActor in
                if self?.mode == .podcast { self?.setPodcastSpeed(rate) }
            }
            return .success
        }
    }
}
