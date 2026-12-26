import SwiftUI

enum MusicRoute: Hashable {
    case allSongs
    case playlist(String)
}

struct MusicHomeView: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var library: LibraryStore
    @EnvironmentObject private var downloads: DownloadManager
    /// Owned by RootView so it knows root vs detail (horizontal
    /// pager swipes only act at the root; in detail, swipe-right
    /// is native back and swipe-left is row actions).
    @Binding var path: [MusicRoute]

    var body: some View {
        NavigationStack(path: $path) {
            ScrollViewReader { proxy in
            List {
                if library.tracks.isEmpty {
                    VStack(spacing: 8) {
                        if library.isRefreshing {
                            ProgressView()
                            Text("Loading library…").font(.caption)
                        } else {
                            Image(systemName: "music.note.list")
                                .font(.title2)
                                .foregroundStyle(.secondary)
                            Text(library.refreshError ?? "No tracks yet.")
                                .font(.caption)
                                .multilineTextAlignment(.center)
                            Button("Retry") {
                                Task { await state.refreshAll(reason: "retry") }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                } else {
                    NavigationLink(value: MusicRoute.allSongs) {
                        Label {
                            VStack(alignment: .leading, spacing: 1) {
                                Text("All Songs").bold()
                                Text("\(library.tracks.count) tracks")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        } icon: {
                            Image(systemName: "music.note.list")
                                .foregroundStyle(.pink)
                        }
                    }
                    ForEach(library.playlists) { playlist in
                        NavigationLink(
                            value: MusicRoute.playlist(playlist.id)) {
                            let tracks = library.tracks(in: playlist)
                            HStack(spacing: 10) {
                                ArtworkView(
                                    identity: library
                                        .coverArtworkIdentity(for: playlist),
                                    url: library.coverArtworkUrl(for: playlist),
                                    data: library.coverArtworkData(for: playlist),
                                    size: 40)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(playlist.title)
                                        .font(.callout.bold())
                                        .lineLimit(2)
                                        .minimumScaleFactor(0.85)
                                    Text("\(tracks.count) tracks")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .id(playlist.id)
                    }
                }
            }
            .contentMargins(.bottom, 34, for: .scrollContent)
            .navigationTitle("Music")
            .navigationDestination(for: MusicRoute.self) { route in
                switch route {
                case .allSongs:
                    TrackListView(
                        title: "All Songs", tracks: library.tracks,
                        onPlayTrack: { track in
                            state.playAllTracks(startAt: track.id)
                        },
                        onPlayPlaylist: { state.playAllTracks() })
                case .playlist(let id):
                    if let playlist = library.playlists.first(
                        where: { $0.id == id }) {
                        TrackListView(
                            title: playlist.title,
                            tracks: library.tracks(in: playlist),
                            coverIdentity: library
                                .coverArtworkIdentity(for: playlist),
                            coverUrl: library.coverArtworkUrl(for: playlist),
                            coverData: library.coverArtworkData(for: playlist),
                            onPlayTrack: { track in
                                state.playPlaylist(
                                    playlist, startAt: track.id)
                            },
                            onPlayPlaylist: {
                                state.playPlaylist(playlist)
                            })
                    } else {
                        Text("Playlist unavailable.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .refreshable {
                await state.refreshAll(reason: "pull")
            }
            .onAppear {
#if DEBUG
                // Screenshot matrix: scrolled state proving covers
                // for playlists below the fold.
                if MockSeed.isEnabled && MockSeed.screen == "musicbottom",
                   let last = library.playlists.last {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                        proxy.scrollTo(last.id, anchor: .bottom)
                    }
                }
#endif
            }
            }
        }
    }
}

struct TrackListView: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var library: LibraryStore
    @EnvironmentObject private var downloads: DownloadManager
    @EnvironmentObject private var engine: AudioEngine
    var title: String
    var tracks: [Track]
    var coverIdentity: ArtworkIdentity? = nil
    var coverUrl: URL? = nil
    var coverData: Data? = nil
    /// Song-row tap: start (or navigate only if already loaded)
    /// and page to Now Playing. Swipe download/delete actions
    /// below never call this, so they never navigate.
    var onPlayTrack: (Track) -> Void
    /// Playlist Play/Shuffle button: starts the playlist context
    /// (shuffle = random opener) and pages to Now Playing.
    var onPlayPlaylist: () -> Void

    var body: some View {
        List {
            if coverIdentity != nil || coverUrl != nil || coverData != nil {
                HStack(spacing: 10) {
                    ArtworkView(identity: coverIdentity, url: coverUrl,
                                data: coverData, size: 44)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title).font(.callout.bold()).lineLimit(2)
                        Text("\(tracks.count) tracks")
                            .font(.caption2).foregroundStyle(.secondary)
                    }
                }
                .listRowBackground(Color.clear)
            }
            Button {
                onPlayPlaylist()
            } label: {
                Label(engine.shuffleOn ? "Shuffle play" : "Play",
                      systemImage: engine.shuffleOn
                        ? "shuffle" : "play.fill")
                    .bold()
                    .foregroundStyle(.pink)
            }
            ForEach(tracks) { track in
                Button {
                    onPlayTrack(track)
                } label: {
                    HStack(spacing: 9) {
                        ArtworkView(
                            identity: library.artworkIdentity(for: track),
                            url: library.artworkUrl(for: track),
                            size: 32)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(track.title)
                                .font(.callout)
                                .lineLimit(2)
                            Text(track.artist)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer()
                        if engine.current?.id == track.id
                            && engine.mode == .music {
                            Image(systemName: engine.isPlaying
                                  ? "waveform" : "pause.fill")
                                .foregroundStyle(.pink)
                                .font(.caption)
                        } else if let progress = downloads.activeJobs[track.id] {
                            if progress > 0.001 {
                                ProgressView(value: progress)
                                    .frame(width: 22)
                            } else {
                                Image(systemName: "clock")
                                    .foregroundStyle(.secondary)
                                    .font(.caption)
                            }
                        } else if downloads.isDownloaded(track: track) {
                            Image(systemName: "arrow.down.circle.fill")
                                .foregroundStyle(.green)
                                .font(.caption)
                        } else if !track.isWatchPlayable {
                            Image(systemName: "exclamationmark.circle")
                                .foregroundStyle(.orange)
                                .font(.caption)
                        }
                    }
                }
                .disabled(!track.isWatchPlayable)
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    if downloads.isDownloaded(track: track) {
                        Button(role: .destructive) {
                            downloads.deleteTrack(track)
                        } label: {
                            Label("Remove download", systemImage: "trash")
                        }
                    } else {
                        Button {
                            // Manual download: urgent session, fresh
                            // signed URL, promotes out of top-up.
                            // Secondary control: never navigates.
                            Task { await state.downloadTrack(track) }
                        } label: {
                            Label("Download", systemImage: "arrow.down.circle")
                        }
                    }
                }
            }
        }
        // Cover header already carries the playlist title; avoid
        // repeating it in the nav bar. No-cover lists keep it.
        .navigationTitle(coverIdentity == nil && coverUrl == nil
                         && coverData == nil ? title : "")
    }
}

/// Now Playing — ONE page, no scrolling, on Ultra 49mm (205x251pt).
/// Height budget: header 84 + progress 20 + transport 56 +
/// secondary 30 + spacing 21 = ~211pt under the clock. the owner
/// rejected the scrolling version Dec 25, 2026: secondary controls
/// peeking below the fold is not acceptable, and artwork must be
/// prominent (84pt), not a 40pt thumbnail. The bulky watchOS Slider
/// (~56pt) is replaced by a thin seek bar with drag-to-seek.
///
/// Build 7 navigation (the owner Dec 25 13:07 PT): swipe RIGHT from
/// home lands here, swipe LEFT returns home (back chevron too,
/// revealing the exact list/scroll position left behind). The
/// Digital Crown here is VOLUME (app gain, HUD + speaker sheet);
/// it never scrolls this page and never fights seek (touch drag).
struct NowPlayingView: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var engine: AudioEngine
    @EnvironmentObject private var podcasts: PodcastStore
    /// True only while this is the visible pager page: crown
    /// focus (volume) must never steal crown input from home
    /// section paging or Settings/detail list scrolling.
    var isActive: Bool = true
    var onBack: () -> Void = {}
    /// Root pager suppression while the volume sheet is open or
    /// a seek drag is in flight (horizontal drags there must not
    /// page home).
    @Binding var suppressPager: Bool
    var forceVolumeHUD: Bool = false
    var forceVolumeSheet: Bool = false

    @State private var showVolumeSheet = false
    @State private var showVolumeHUD = false
    @State private var hudHideTask: Task<Void, Never>?
    @FocusState private var crownFocused: Bool

    init(isActive: Bool = true,
         onBack: @escaping () -> Void = {},
         suppressPager: Binding<Bool> = .constant(false),
         forceVolumeHUD: Bool = false,
         forceVolumeSheet: Bool = false) {
        self.isActive = isActive
        self.onBack = onBack
        self._suppressPager = suppressPager
        self.forceVolumeHUD = forceVolumeHUD
        self.forceVolumeSheet = forceVolumeSheet
        self._showVolumeSheet = State(initialValue: forceVolumeSheet)
        self._showVolumeHUD = State(initialValue: forceVolumeHUD)
    }

    /// Crown position space (build 9 perceptual curve): the
    /// crown steps position by VolumeLogic.crownStep
    /// (1/300, 300 detents/full sweep); gain is
    /// position^1.5, 4.5x slower than build 8.
    private var crownVolume: Binding<Double> {
        Binding(
            get: { VolumeLogic.crownBindingValue(
                forGain: engine.appVolumeGain) },
            set: { engine.applyCrownVolumeInput(
                requestedGain: VolumeLogic.gain(
                    forCrownBindingValue: $0)) })
    }

    var body: some View {
        ZStack {
            VStack(spacing: 4) {
                if let notice = state.playbackNotice {
                    noticeView(notice)
                } else if let current = engine.current {
                    header(current,
                           size: engine.playbackError == nil ? 84 : 60)
                    if let error = engine.playbackError {
                        Text(error)
                            .font(.caption2.bold())
                            .foregroundStyle(.orange)
                            .multilineTextAlignment(.center)
                            .lineLimit(2)
                            .minimumScaleFactor(0.8)
                            .frame(maxWidth: .infinity)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    progressSection
                    transportSection
                    secondarySection
                } else {
                    emptyView
                }
            }
            .padding(.horizontal, 8)
            // NP ignores safe area (below) like the old vertical
            // TabView page did; explicit clock inset here.
            // Safe-area height alone clips the secondary row
            // (screenshot QA build 7).
            .padding(.top, engine.playbackError == nil ? 36 : 30)
            // Bottom clearance for the pager's page dots overlay:
            // secondary row must end above them, never under.
            .padding(.bottom, 14)
            .frame(maxWidth: .infinity, maxHeight: .infinity,
                   alignment: .top)

            if showVolumeHUD && !showVolumeSheet {
                volumeHUD
                    .transition(.opacity.combined(
                        with: .scale(scale: 0.92)))
            }
        }
        .simultaneousGesture(TapGesture().onEnded {
            // Button taps can move focus; any tap on Now Playing
            // re-arms crown-volume.
            if isActive && !showVolumeSheet { crownFocused = true }
        })
        // Crown = volume on this page only. focusable MUST precede
        // digitalCrownRotation or rotation silently does nothing.
        .focusable(isActive && !showVolumeSheet)
        .focused($crownFocused)
        .digitalCrownRotation(
            crownVolume, from: 0, through: 1,
            by: VolumeLogic.crownStep,
            sensitivity: .low, isContinuous: false,
            isHapticFeedbackEnabled: true)
        // Build 11: hide the green system crown/scroll bar
        // that overlapped the volume HUD (the owner 15:30 PT).
        .digitalCrownAccessory(.hidden)
        .focusEffectDisabled()
        .scrollIndicators(.hidden)
        .onAppear {
            crownFocused = isActive
            if forceVolumeHUD { showVolumeHUD = true }
            suppressPager = showVolumeSheet
        }
        .onChange(of: isActive) { _, active in
            crownFocused = active && !showVolumeSheet
            if !active { showVolumeHUD = false }
        }
        .onChange(of: engine.appVolumeGain) { _, _ in
            guard isActive, !showVolumeSheet else { return }
            flashVolumeHUD()
        }
        .onChange(of: showVolumeSheet) { _, open in
            suppressPager = open
            crownFocused = isActive && !open
            if !open && isActive { flashVolumeHUD() }
        }
        .sheet(isPresented: $showVolumeSheet) {
            VolumeSheetView()
        }
    }

    private func flashVolumeHUD() {
        withAnimation(.easeOut(duration: 0.15)) {
            showVolumeHUD = true
        }
        hudHideTask?.cancel()
        hudHideTask = Task {
            try? await Task.sleep(nanoseconds: 1_400_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeIn(duration: 0.25)) {
                showVolumeHUD = false
            }
        }
    }

    /// Transient crown-volume HUD: speaker glyph + bar + app-gain
    /// percent, centered over the artwork/transport boundary so
    /// the one-page layout never shifts. Muted at zero.
    private var volumeHUD: some View {
        VStack(spacing: 5) {
            HStack(spacing: 8) {
                Image(systemName: VolumeLogic.symbolName(
                    appGain: engine.appVolumeGain))
                    .font(.system(size: 15, weight: .semibold))
                    .frame(width: 22)
                // Horizontal bar, fill left -> right as volume
                // rises (the owner Dec 25 15:30 PT correction).
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.white.opacity(0.25))
                        Capsule().fill(Color.pink)
                            .frame(width: max(
                                engine.appVolumeGain <= 0.001 ? 0 : 6,
                                geo.size.width
                                    * VolumeLogic
                                        .horizontalFillFraction(
                                            appGain: engine
                                                .appVolumeGain)))
                    }
                }
                .frame(width: 72, height: 10)
                Text("\(VolumeLogic.percent(engine.appVolumeGain))%")
                    .font(.footnote.bold().monospacedDigit())
                    .lineLimit(1)
                    .frame(width: 42, alignment: .trailing)
            }
            if VolumeLogic.isSystemCapped(
                appGain: engine.appVolumeGain,
                systemVolume: engine.systemOutputVolume) {
                Text("System \(VolumeLogic.percent(engine.systemOutputVolume))% caps it")
                    .font(.caption2.bold())
                    .foregroundStyle(.orange)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            } else {
                Text("WaveC \u{00B7} System \(VolumeLogic.percent(engine.systemOutputVolume))%")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial,
                    in: RoundedRectangle(cornerRadius: 16))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "WaveC volume \(VolumeLogic.percent(engine.appVolumeGain)) percent, system volume \(VolumeLogic.percent(engine.systemOutputVolume)) percent")
    }

    private var emptyView: some View {
        VStack(spacing: 5) {
            Spacer(minLength: 0)
            Image(systemName: "play.circle")
                .font(.title2)
                .foregroundStyle(.secondary)
            Text("Nothing playing")
                .font(.headline)
            Text("Tap a song or episode.\nSwipe left for Music & Podcasts.")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                onBack()
            } label: {
                Label("Music & Podcasts", systemImage: "music.note.list")
                    .font(.callout.bold())
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .buttonStyle(.borderedProminent)
            .tint(.pink)
            // No volume button in empty state: it clipped under
            // the page dots (build-7 screenshot QA) and crown
            // volume + Now Playing speaker cover the need.
            Spacer(minLength: 0)
        }
    }

    /// Loading / failed-start state: the tapped item itself, not
    /// the previous track and not a silent stay-on-list.
    private func noticeView(_ notice: AppState.PlaybackNotice) -> some View {
        VStack(spacing: 6) {
            HStack(spacing: 10) {
                ArtworkView(identity: notice.artworkIdentity,
                            url: notice.artworkUrl,
                            data: notice.artworkData, size: 72)
                VStack(alignment: .leading, spacing: 3) {
                    Text(notice.title)
                        .font(.footnote.bold())
                        .lineLimit(3)
                        .minimumScaleFactor(0.75)
                    Text(notice.subtitle)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: 72)
            if notice.isError {
                Image(systemName: "wifi.exclamationmark")
                    .font(.title3)
                    .foregroundStyle(.orange)
                Text(notice.message)
                    .font(.caption)
                    .multilineTextAlignment(.center)
                    .lineLimit(3)
                    .minimumScaleFactor(0.85)
                    .frame(maxWidth: .infinity)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 10) {
                    if state.hasFailedPlaybackRetry {
                        Button("Retry") { state.retryLastPlayback() }
                            .buttonStyle(.borderedProminent)
                            .tint(.pink)
                    }
                    Button("Back", action: onBack)
                        .buttonStyle(.bordered)
                    volumeButton
                }
            } else {
                ProgressView()
                Text(notice.message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                HStack(spacing: 10) {
                    Button("Back", action: onBack)
                        .buttonStyle(.bordered)
                    volumeButton
                }
            }
            Spacer(minLength: 0)
        }
    }

    private func header(_ current: AudioEngine.Entry,
                        size: CGFloat = 84) -> some View {
        HStack(spacing: 10) {
            ArtworkView(identity: current.artworkIdentity,
                        url: current.artworkUrl,
                        data: current.artworkData,
                        size: size,
                        symbol: engine.mode == .podcast
                            ? "mic.fill" : "music.note")
            VStack(alignment: .leading, spacing: 3) {
                Text(current.title)
                    .font(.footnote.bold())
                    .lineLimit(3)
                    .minimumScaleFactor(0.75)
                    .fixedSize(horizontal: false, vertical: true)
                Text(current.subtitle)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(height: size)
    }

    private var progressSection: some View {
        HStack(spacing: 6) {
            Text(TimeFormat.clock(engine.position))
                .frame(width: 40, alignment: .leading)
            seekBar
            ZStack {
                Text("-" + TimeFormat.clock(
                    max(engine.duration - engine.position, 0)))
                if engine.isBuffering {
                    ProgressView().scaleEffect(0.6)
                        .offset(y: -11)
                }
            }
            .frame(width: 46, alignment: .trailing)
        }
        .font(.caption2.monospacedDigit())
        .foregroundStyle(.secondary)
        .frame(height: 20)
    }

    private var seekBar: some View {
        GeometryReader { geo in
            let fraction = engine.duration > 0
                ? min(max(engine.position / engine.duration, 0), 1) : 0
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.22))
                    .frame(height: 5)
                Capsule().fill(Color.pink)
                    .frame(width: max(5, geo.size.width * fraction),
                           height: 5)
            }
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { value in
                    // Seek drags are horizontal too: suppress the
                    // root pager until shortly after release.
                    suppressPager = true
                    guard engine.duration > 0, geo.size.width > 0
                    else { return }
                    let f = min(max(value.location.x / geo.size.width, 0), 1)
                    engine.seek(to: f * engine.duration)
                }
                .onEnded { _ in
                    Task {
                        try? await Task.sleep(
                            nanoseconds: 350_000_000)
                        if !showVolumeSheet { suppressPager = false }
                    }
                })
        }
        .frame(height: 20)
        .accessibilityLabel("Seek")
        .accessibilityValue(
            "\(TimeFormat.clock(engine.position)) of \(TimeFormat.clock(engine.duration))")
        .accessibilityAdjustableAction { direction in
            engine.skip(by: direction == .increment ? 15 : -15)
        }
    }

    private var transportSection: some View {
        HStack(spacing: 14) {
            if engine.mode == .podcast {
                transportButton("gobackward.15") { engine.skip(by: -15) }
            } else {
                transportButton("backward.fill") { engine.previous() }
            }
            Button {
                engine.togglePlayPause()
            } label: {
                Image(systemName: engine.isPlaying
                      ? "pause.circle.fill" : "play.circle.fill")
                    .font(.system(size: 46))
                    .foregroundStyle(.pink)
                    .frame(width: 50, height: 50)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(engine.isPlaying ? "Pause" : "Play")
            if engine.mode == .podcast {
                transportButton("goforward.30") { engine.skip(by: 30) }
            } else {
                transportButton("forward.fill") { engine.next() }
            }
        }
        .frame(height: 50)
    }

    private func transportButton(_ symbol: String,
                                 action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 24))
                .frame(width: 46, height: 46)
        }
        .buttonStyle(.plain)
    }

    private var secondarySection: some View {
        HStack(spacing: 6) {
            // Back to the exact list/scroll position left behind
            // (swipe left does the same). In-row, not an overlay:
            // the overlay chevron clipped under the clock/artwork
            // in screenshot QA.
            secondaryButton("chevron.left", active: false,
                            label: "Back to Music and Podcasts",
                            action: onBack)
            if engine.mode == .music {
                secondaryButton("shuffle", active: engine.shuffleOn,
                                label: engine.shuffleOn
                                    ? "Shuffle on" : "Shuffle off") {
                    engine.setShuffle(!engine.shuffleOn)
                }
                secondaryButton(
                    engine.repeatMode == .one ? "repeat.1" : "repeat",
                    active: engine.repeatMode != .off,
                    label: engine.repeatMode == .one ? "Repeat one"
                        : engine.repeatMode == .all ? "Repeat all"
                        : "Repeat off") {
                    let next = AudioEngine.RepeatMode(
                        rawValue: QueueLogic.nextRepeatRaw(
                            engine.repeatMode.rawValue)) ?? .off
                    engine.setRepeat(next)
                }
            } else if engine.mode == .podcast {
                Button {
                    let speeds = [0.8, 1.0, 1.25, 1.5, 1.75, 2.0]
                    let current = podcasts.local.speed
                    let next = speeds.first { $0 > current + 0.01 } ?? speeds[0]
                    podcasts.setSpeed(next)
                    engine.setPodcastSpeed(next)
                    Task { await state.flushPodcastSync() }
                } label: {
                    Text(Self.speedLabel(podcasts.local.speed))
                        .font(.caption.bold())
                        .frame(width: 48, height: 28)
                        .background(.ultraThinMaterial, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Playback speed")
            }
            volumeButton
        }
        .frame(height: 28)
    }

    /// Discoverable volume fallback (crown is primary): speaker /
    /// AirPods glyph opens the compact volume sheet with drag
    /// bar, steppers, crown, route + system/effective levels.
    private var volumeButton: some View {
        secondaryButton(
            volumeSymbol, active: engine.appVolumeGain <= 0.001,
            label: "Volume") {
            showVolumeSheet = true
        }
        .accessibilityLabel(
            "Volume \(VolumeLogic.percent(engine.appVolumeGain)) percent. "
            + "Rotate Digital Crown or tap for volume controls. "
            + "Audio route \(engine.routeName.isEmpty ? "Apple Watch Speaker" : engine.routeName)")
        .accessibilityAdjustableAction { direction in
            engine.adjustAppVolumeGain(
                by: direction == .increment ? 0.1 : -0.1)
        }
    }

    private var volumeSymbol: String {
        if engine.appVolumeGain <= 0.001 {
            return "speaker.slash.fill"
        }
        if !engine.isSpeakerRoute {
            return engine.routeName
                .localizedCaseInsensitiveContains("airpods")
                ? "airpods" : "headphones"
        }
        return VolumeLogic.symbolName(appGain: engine.appVolumeGain)
    }

    /// 1.25 -> "1.25×", 1.5 -> "1.5×", 2 -> "2×" (%.2g showed 1.2×).
    private static func speedLabel(_ speed: Double) -> String {
        var text = String(format: "%.2f", speed)
        while text.hasSuffix("0") { text.removeLast() }
        if text.hasSuffix(".") { text.removeLast() }
        return text + "×"
    }

    /// Active = filled pink capsule + white bold glyph (build 3
    /// tint-only change was invisible on wrist, compounded by the
    /// nested-observation bug). Inactive = dim glyph on material.
    private func secondaryButton(_ symbol: String, active: Bool,
                                 label: String,
                                 action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 16, weight: active ? .bold : .regular))
                .foregroundStyle(active ? Color.white : Color.secondary)
                .frame(width: 38, height: 28)
                .background(active ? AnyShapeStyle(Color.pink)
                                   : AnyShapeStyle(.ultraThinMaterial),
                            in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// Compact volume sheet (speaker-tap fallback; crown also works
/// here). Honest mechanism: this is WaveC app gain capped by
/// system/route volume — watchOS has no public system-volume
/// setter for apps. Route switching stays in Control Center;
/// the sheet shows the current route, never a fake toggle.
struct VolumeSheetView: View {
    @EnvironmentObject private var engine: AudioEngine
    @FocusState private var crownFocused: Bool

    /// Crown position space (build 9 perceptual curve): the
    /// crown steps position by VolumeLogic.crownStep
    /// (1/300, 300 detents/full sweep); gain is
    /// position^1.5, 4.5x slower than build 8.
    private var crownVolume: Binding<Double> {
        Binding(
            get: { VolumeLogic.crownBindingValue(
                forGain: engine.appVolumeGain) },
            set: { engine.applyCrownVolumeInput(
                requestedGain: VolumeLogic.gain(
                    forCrownBindingValue: $0)) })
    }

    var body: some View {
        // No title/Done row: the sheet's system close (X) is the
        // return path, and a Done capsule clipped under the clock
        // in screenshot QA. Crown, drag bar, and steppers all
        // adjust the same app gain.
        VStack(spacing: 5) {
            HStack(spacing: 8) {
                Image(systemName: VolumeLogic.symbolName(
                    appGain: engine.appVolumeGain))
                    .font(.system(size: 20, weight: .semibold))
                    .frame(width: 28)
                Text("\(VolumeLogic.percent(engine.appVolumeGain))%")
                    .font(.system(size: 32, weight: .bold,
                                  design: .rounded).monospacedDigit())
            }
            volumeBar
            HStack(spacing: 18) {
                stepper("minus", label: "Volume down") {
                    engine.adjustAppVolumeGain(by: -0.1)
                }
                stepper("plus", label: "Volume up") {
                    engine.adjustAppVolumeGain(by: 0.1)
                }
            }
            VStack(spacing: 2) {
                Label(
                    engine.routeName.isEmpty
                        ? "Apple Watch Speaker" : engine.routeName,
                    systemImage: engine.isSpeakerRoute
                        ? "applewatch" : "airpods")
                    .font(.caption.bold())
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Text("System \(VolumeLogic.percent(engine.systemOutputVolume))% · "
                     + "Effective ~\(VolumeLogic.percent(engine.effectiveVolume))%")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                if VolumeLogic.isSystemCapped(
                    appGain: engine.appVolumeGain,
                    systemVolume: engine.systemOutputVolume) {
                    Text("At WaveC max — system level caps it.")
                        .font(.caption2.bold())
                        .foregroundStyle(.orange)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
                Text("Route: Control Center.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, 40)
        .padding(.bottom, 6)
        .ignoresSafeArea(.container, edges: [.top, .bottom])
        .simultaneousGesture(TapGesture().onEnded {
            crownFocused = true
        })
        .focusable(true)
        .focused($crownFocused)
        .digitalCrownRotation(
            crownVolume, from: 0, through: 1,
            by: VolumeLogic.crownStep,
            sensitivity: .low, isContinuous: false,
            isHapticFeedbackEnabled: true)
        // Build 11: hide the green system crown/scroll bar
        // that overlapped the volume HUD (the owner 15:30 PT).
        .digitalCrownAccessory(.hidden)
        .focusEffectDisabled()
        .scrollIndicators(.hidden)
        .onAppear { crownFocused = true }
    }

    private var volumeBar: some View {
        // Horizontal bar matching the HUD: fill left -> right,
        // drag right = louder (the owner Dec 25 15:30 PT).
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.22))
                Capsule().fill(Color.pink)
                    .frame(width: max(
                        12, geo.size.width
                            * VolumeLogic.horizontalFillFraction(
                                appGain: engine.appVolumeGain)))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                engine.setAppVolumeGain(
                    VolumeLogic.gain(
                        forHorizontalDragX: value.location.x,
                        width: geo.size.width))
            })
        }
        .frame(height: 26)
        .accessibilityLabel("Volume")
        .accessibilityValue(
            "\(VolumeLogic.percent(engine.appVolumeGain)) percent")
        .accessibilityAdjustableAction { direction in
            engine.adjustAppVolumeGain(
                by: direction == .increment ? 0.1 : -0.1)
        }
    }

    private func stepper(_ symbol: String, label: String,
                         action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .bold))
                .frame(width: 52, height: 34)
                .background(.ultraThinMaterial, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}
