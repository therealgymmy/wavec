import SwiftUI
import WatchKit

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
    /// Crown accessory (TabView page/scroll indicator) only
    /// while Home is the visible pager page; otherwise it
    /// bleeds over Now Playing/Settings (build 24).
    var showsCrownAccessory: Bool = true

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
            .digitalCrownAccessory(
                showsCrownAccessory ? .visible : .hidden)
            .scrollIndicators(.visible)
            .navigationTitle("Music")
            .navigationDestination(for: MusicRoute.self) { route in
                switch route {
                case .allSongs:
                    TrackListView(
                        title: "All Songs", tracks: library.tracks,
                        onPlayTrack: { track in
                            state.playAllTracks(startAt: track.id)
                        },
                        onPlayPlaylist: { shuffle in
                            state.playAllTracks(shuffle: shuffle)
                        })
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
                            onPlayPlaylist: { shuffle in
                                state.playPlaylist(playlist,
                                                   shuffle: shuffle)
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
    /// Playlist Play/Shuffle buttons (build 25): Play starts
    /// ordered from the top, Shuffle starts shuffled with a
    /// random opener; both page to Now Playing.
    var onPlayPlaylist: (Bool) -> Void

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
            HStack(spacing: 8) {
                Button {
                    onPlayPlaylist(false)
                } label: {
                    Label("Play", systemImage: "play.fill")
                        .font(.footnote.bold())
                        .lineLimit(1)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(.pink)
                .accessibilityLabel("Play")
                Button {
                    onPlayPlaylist(true)
                } label: {
                    Label("Shuffle", systemImage: "shuffle")
                        .font(.footnote.bold())
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .tint(.pink)
                .accessibilityLabel("Shuffle play")
            }
            .listRowBackground(Color.clear)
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
                                .font(.footnote.bold())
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
                .buttonStyle(RowPressButtonStyle())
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
/// Digital Crown here is SYSTEM volume (build 20:
/// WKInterfaceVolumeControl(.local), HUD shows true %);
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
    /// Pager-level Crown ownership (build 24): the volume
    /// ring is the Crown target while Now Playing is visible.
    var crownFocus: FocusState<CrownTarget?>.Binding? = nil
    @FocusState private var localCrownFocus: CrownTarget?

    @State private var showVolumeSheet = false
    @State private var showVolumeHUD = false
    @State private var hudHideTask: Task<Void, Never>?
    init(isActive: Bool = true,
         onBack: @escaping () -> Void = {},
         suppressPager: Binding<Bool> = .constant(false),
         forceVolumeHUD: Bool = false,
         forceVolumeSheet: Bool = false,
         crownFocus: FocusState<CrownTarget?>.Binding? = nil) {
        self.isActive = isActive
        self.onBack = onBack
        self._suppressPager = suppressPager
        self.forceVolumeHUD = forceVolumeHUD
        self.forceVolumeSheet = forceVolumeSheet
        self.crownFocus = crownFocus
        self._showVolumeSheet = State(initialValue: forceVolumeSheet)
        self._showVolumeHUD = State(initialValue: forceVolumeHUD)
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
        .scrollIndicators(.hidden)
        .onAppear {
            if forceVolumeHUD { showVolumeHUD = true }
            suppressPager = showVolumeSheet
            engine.refreshSystemVolume()
        }
        .onChange(of: isActive) { _, active in
            if !active { showVolumeHUD = false }
            if active { engine.refreshSystemVolume() }
        }
        .onChange(of: engine.systemOutputVolume) { _, value in
            guard isActive, !showVolumeSheet else { return }
            // Wrist-proof telemetry: a Crown turn that moves
            // system volume lands here (App Health verifiable).
            state.telemetry.log(
                "volume.system_changed", screen: "nowplaying",
                outcome: "observed",
                props: ["percent": VolumeLogic.percent(value)])
            flashVolumeHUD()
        }
        .onChange(of: showVolumeSheet) { _, open in
            suppressPager = open
            if !open && isActive {
                engine.refreshSystemVolume()
                flashVolumeHUD()
            }
        }
        // Poll fallback: outputVolume KVO can lag when the
        // audio session is inactive; while Now Playing is the
        // visible page, re-read twice a second so the HUD %
        // tracks Crown/Control Center changes honestly.
        .task(id: isActive) {
            guard isActive else { return }
            while !Task.isCancelled {
                engine.refreshSystemVolume()
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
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

    /// Transient system-volume HUD (build 20): speaker glyph
    /// + true system % + fill bar; moon + effective % when
    /// Quiet mode halves the gain.
    private var volumeHUD: some View {
        VStack(spacing: 5) {
            HStack(spacing: 8) {
                Image(systemName: VolumeLogic.symbolName(
                    systemVolume: engine.systemOutputVolume))
                    .font(.system(size: 15, weight: .semibold))
                    .frame(width: 22)
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.white.opacity(0.22))
                        Capsule().fill(Color.pink)
                            .frame(width: max(
                                5, geo.size.width
                                    * engine.systemOutputVolume))
                    }
                }
                .frame(width: 72, height: 8)
                Text("\(VolumeLogic.percent(engine.systemOutputVolume))%")
                    .font(.footnote.bold().monospacedDigit())
                    .lineLimit(1)
                    .frame(width: 46, alignment: .trailing)
            }
            if engine.quietMode {
                Label("Quiet \u{00B7} effective ~\(VolumeLogic.percent(engine.effectiveVolume))%",
                      systemImage: "moon.fill")
                    .font(.caption2.bold())
                    .foregroundStyle(.indigo)
                    .lineLimit(1)
            } else {
                Text("System volume")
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
            "System volume \(VolumeLogic.percent(engine.systemOutputVolume)) percent"
            + (engine.quietMode ? ", quiet mode on" : ""))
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
                .overlay(alignment: .topLeading) {
                    // Quiet mode glanceable state: moon badge
                    // on artwork so a halved gain never reads
                    // as a volume bug at night.
                    if engine.quietMode {
                        Image(systemName: "moon.fill")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 20, height: 20)
                            .background(Color.indigo, in: Circle())
                            .offset(x: -4, y: -4)
                            .accessibilityLabel("Quiet mode on")
                    }
                }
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

    /// System volume ring (build 20): the visible
    /// WKInterfaceVolumeControl owns Crown input on this page
    /// and moves the real system volume. Tap opens the sheet
    /// (route + Quiet mode). The ring sits in the secondary
    /// row where the old app-gain speaker button was.
    private var volumeButton: some View {
        // Build 21 fix: NO tap overlay over the ring. Build 20
        // covered the WKInterfaceVolumeControl with a clear
        // tap target; the system control never got selected/
        // focused and Crown did nothing on-wrist. The ring
        // itself now receives taps (select = Crown focus);
        // long-press opens the sheet.
        SystemVolumeControl(
            isActive: isActive && !showVolumeSheet,
            onFocusAttempt: {
                state.telemetry.log(
                    "volume.focus_attempt", screen: "nowplaying",
                    outcome: "observed",
                    props: ["percent": VolumeLogic.percent(
                        engine.systemOutputVolume)])
            })
            .frame(width: 38, height: 28)
            // Build 24: SwiftUI Crown ownership for the ring.
            // Builds 21-23 relied on WKInterfaceVolumeControl
            // .focus() alone while Home's list stayed mounted
            // and kept Crown ownership (scroll bar over Now
            // Playing, tap required on-wrist). RootView now
            // assigns crownFocus = .nowPlaying on the swipe;
            // the WatchKit focus() timer below then selects
            // the system control inside an already-owned page.
            .focusable(true)
            .focused(crownFocus ?? $localCrownFocus,
                     equals: .nowPlaying)
            .digitalCrownAccessory(.hidden)
            .simultaneousGesture(
                LongPressGesture(minimumDuration: 0.6)
                    .onEnded { _ in showVolumeSheet = true })
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "System volume \(VolumeLogic.percent(engine.systemOutputVolume)) percent. "
            + "Rotate Digital Crown to change. Tap for volume and quiet mode. "
            + "Audio route \(engine.routeName.isEmpty ? "Apple Watch Speaker" : engine.routeName)"
            + (engine.quietMode ? ". Quiet mode on" : ""))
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

/// Volume sheet (ring-tap fallback; Crown works here too via
/// the same system control). Shows true system %, route, and
/// the Quiet mode toggle. No steppers: apps cannot set system
/// volume programmatically — Crown/Control Center own it.
struct VolumeSheetView: View {
    @EnvironmentObject private var engine: AudioEngine

    var body: some View {
        VStack(spacing: 6) {
            SystemVolumeControl(isActive: true)
                .frame(width: 92, height: 92)
            Text("\(VolumeLogic.percent(engine.systemOutputVolume))%")
                .font(.system(size: 30, weight: .bold,
                              design: .rounded).monospacedDigit())
                .lineLimit(1)
            Label(
                engine.routeName.isEmpty
                    ? "Apple Watch Speaker" : engine.routeName,
                systemImage: engine.isSpeakerRoute
                    ? "applewatch" : "airpods")
                .font(.caption.bold())
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Toggle(isOn: Binding(
                get: { engine.quietMode },
                set: { engine.setQuietMode($0) })) {
                Label("Quiet mode", systemImage: "moon.fill")
                    .font(.callout)
                    .lineLimit(1)
            }
            .tint(.indigo)
            Text(engine.quietMode
                 ? "Half of system volume \u{00B7} effective ~\(VolumeLogic.percent(engine.effectiveVolume))%"
                 : "Crown = system volume.")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
        }
        .padding(.horizontal, 12)
        .padding(.top, 36)
        .padding(.bottom, 6)
        .ignoresSafeArea(.container, edges: [.top, .bottom])
        .onAppear { engine.refreshSystemVolume() }
    }
}

/// The sanctioned watchOS system-volume control (build 20).
/// WKInterfaceVolumeControl(.local) focused = Digital Crown
/// moves the real system media volume, in sync with Control
/// Center / Now Playing / AirPods. Tint matches app pink;
/// system turns it green while Crown is turning.
struct SystemVolumeControl: WKInterfaceObjectRepresentable {
    var isActive: Bool
    var onFocusAttempt: (() -> Void)? = nil

    final class Coordinator {
        weak var control: WKInterfaceVolumeControl?
        var timer: Timer?
        var wasActive = false
        var reportedFocus = false

        func setActive(_ active: Bool,
                       onFocusAttempt: (() -> Void)?) {
            if active {
                // Build 20 root cause: a single focus() on the
                // inactive->active edge, fired during the pager
                // transition while this page was still .disabled
                // and home/Settings crown focus was mounted, was
                // silently lost; Crown did nothing on-wrist.
                // Known SwiftUI pattern (dev forums): focus
                // async after appearing AND re-focus on a timer
                // while visible, because SwiftUI focus changes
                // (taps, page dots, sheet) steal it back.
                focusNow(onFocusAttempt: onFocusAttempt)
                DispatchQueue.main.asyncAfter(
                    deadline: .now() + 0.35) { [weak self] in
                    self?.focusNow(onFocusAttempt: onFocusAttempt)
                }
                if timer == nil {
                    timer = Timer.scheduledTimer(
                        withTimeInterval: 0.7, repeats: true
                    ) { [weak self] _ in
                        self?.control?.focus()
                    }
                }
            } else {
                timer?.invalidate()
                timer = nil
                reportedFocus = false
                control?.resignFocus()
            }
            wasActive = active
        }

        private func focusNow(onFocusAttempt: (() -> Void)?) {
            control?.focus()
            if !reportedFocus {
                reportedFocus = true
                onFocusAttempt?()
            }
        }

        func dismantle() {
            timer?.invalidate()
            timer = nil
            control?.resignFocus()
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeWKInterfaceObject(
        context: Self.Context) -> WKInterfaceVolumeControl {
        let control = WKInterfaceVolumeControl(origin: .local)
        control.setTintColor(UIColor(red: 1, green: 0.18, blue: 0.33, alpha: 1))
        context.coordinator.control = control
        return control
    }

    func updateWKInterfaceObject(
        _ control: WKInterfaceVolumeControl,
        context: Self.Context) {
        context.coordinator.control = control
        if isActive != context.coordinator.wasActive
            || (isActive && context.coordinator.timer == nil) {
            context.coordinator.setActive(
                isActive, onFocusAttempt: onFocusAttempt)
        }
    }

    static func dismantleWKInterfaceObject(
        _ control: WKInterfaceVolumeControl,
        coordinator: Coordinator) {
        coordinator.dismantle()
    }
}
