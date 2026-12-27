import SwiftUI
import UIKit
import WatchKit

/// Build 7 navigation (the owner Dec 25, 13:07 PT): "Scrolling goes
/// between music, podcast. Swipe to the right is now playing.
/// Swipe to the left is setting."
///
/// Implemented literally by finger direction:
/// - Center/home: Music + Podcasts in a vertical-page TabView.
///   Digital Crown scrolling switches sections with system
///   boundary behavior (crown scrolls a long list, pages at its
///   edge; system page indicator by the crown + titles + bottom
///   indicator show where you are). Lists stay touch-scrollable.
/// - Swipe RIGHT from home root -> Now Playing; swipe LEFT
///   there returns home. Crown on Now Playing = volume.
/// - Swipe LEFT from home root -> Settings; swipe RIGHT there
///   returns home. Crown scrolls Settings.
/// Spatial order: Now Playing | Home | Settings.
/// Playlist/show detail pushes stay inside their section stack:
/// pager swipes act only at section roots, so detail keeps
/// native swipe-back and row swipe-actions (download etc. never
/// page). Returning from Now Playing reveals the exact list and
/// scroll position left behind (home stays mounted).
/// Interpretation flagged in report: "swipe right" = finger
/// moves right. Bottom indicator buttons are a tap fallback.
/// Hides Home (incl. its TabView crown indicator) when the
/// pager has settled off-home. Opacity does not hide the
/// system indicator; .hidden() does (build 24 sim proof).
struct HomeVisibility: ViewModifier {
    var visible: Bool
    func body(content: Content) -> some View {
        if visible {
            content
        } else {
            content.hidden()
        }
    }
}

/// The one Crown owner at a time (build 24). RootView's
/// @FocusState holds exactly one of these; see crownFocus.
enum CrownTarget: Hashable {
    // Home has NO explicit target: crownFocus = nil there and
    // the vertical-page TabView routes Crown natively (list
    // scroll + Music/Podcasts paging at boundaries). Putting
    // .focused on the Home lists broke that native routing
    // in sim (build 24 iteration 1: Crown dead on return
    // Home) — explicit focus only where the custom pager
    // must steal ownership from Home: Settings + volume ring.
    case settings
    case nowPlaying

    var telemetryName: String {
        switch self {
        case .settings: return "settings"
        case .nowPlaying: return "nowplaying"
        }
    }
}

struct RootView: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var engine: AudioEngine
    @EnvironmentObject private var library: LibraryStore
    @EnvironmentObject private var podcasts: PodcastStore
    @State private var page: WaveCPage = RootView.initialPage
    @State private var homeSection: HomeSection =
        RootView.initialSection
    @State private var musicPath: [MusicRoute] = []
    @State private var podcastPath: [PodcastRoute] = []
    @State private var dragOffset: CGFloat = 0
    @State private var suppressPager = false
    // Build 17: no row-touch claim state. Arbitration is by
    // touch origin zone (edge = pager, content = list), so
    // rows carry no competing DragGesture — the build 11-16
    // row-claim gesture killed native swipeActions reveal
    // and Podcasts finger scroll (UITests-reproduced).
    @State private var didInitialLanding = false
    // Build 24 Crown focus (owner Dec 27, builds 21-23 all
    // failed the swipe entry state on-wrist): this pager is a
    // custom ZStack — all pages stay mounted, offset offscreen.
    // watchOS binds the Crown to ONE scrollable/focusable view
    // and does NOT transfer ownership when a custom pager
    // offsets pages, toggles .disabled, delays arming (build
    // 23), or unmounts/remounts pages (build 22, Crown dead
    // everywhere). Home's list kept ownership over Now Playing
    // (its scroll bar bled through; volume needed a tap) and
    // over Settings (no default Crown scroll). Fix: ONE
    // @FocusState enum at pager level is the single source of
    // truth for Crown ownership. Settings list + volume ring
    // are .focused($crownFocus, equals:); Home is nil (native
    // TabView routing — .focused on Home lists broke it in
    // sim). Every page change explicitly assigns it — the
    // transfer the system only does for native transitions.
    @FocusState private var crownFocus: CrownTarget?
    // Build 24: Home TabView's vertical-page indicator is a
    // system overlay that renders whenever the TabView is in
    // the hierarchy — offset, .disabled and
    // digitalCrownAccessory(.hidden) (container AND list
    // level) all failed to hide it over Now Playing in sim
    // screenshots. Fade Home out after the pager settles
    // off-home; restore instantly on return so the slide
    // animation still shows it leaving.
    @State private var homeVisible =
        RootView.initialPage == .home
    @State private var showPageLabel = true
    @State private var pageLabelHideTask: Task<Void, Never>?
    @State private var showPagerHints: Bool = {
#if DEBUG
        if MockSeed.isEnabled {
            return MockSeed.screen == "music-hints"
                || MockSeed.screen == "podcasts-hints"
        }
#endif
        return !Prefs.pagerHintsSeen
    }()

    private static var initialPage: WaveCPage {
#if DEBUG
        if PlayStateSelfTest.isEnabled { return .nowPlaying }
        if MockSeed.isEnabled {
            if MockSeed.screen.hasPrefix("settings") { return .settings }
            if MockSeed.screen.hasPrefix("now") { return .nowPlaying }
            return .home
        }
#endif
        return .home
    }

    private static var initialSection: HomeSection {
#if DEBUG
        if MockSeed.isEnabled,
           ["podcasts", "podcasts-hints", "show",
             "podcasts-mid", "podcasts-shows", "podcasts-swipe",
             "podcasts-swipe-short"]
               .contains(MockSeed.screen) {
            return .podcasts
        }
#endif
        return .music
    }

    var body: some View {
#if DEBUG
        if MockSeed.isEnabled && MockSeed.screen == "crownprobe" {
            CrownProbeView()
        } else if MockSeed.isEnabled
                    && MockSeed.screen == "volprobe" {
            VolumeProbeView()
        } else if MockSeed.isEnabled
                    && MockSeed.screen == "npprobe" {
            NowPlayingProbeView()
        } else if MockSeed.isEnabled
                    && MockSeed.screen == "settingsprobe" {
            SettingsView(isActive: true)
        } else if MockSeed.isEnabled
                    && MockSeed.screen.hasPrefix("comp") {
            ComplicationPreviewView(screen: MockSeed.screen)
        } else {
            mainContent
        }
#else
        mainContent
#endif
    }

    @ViewBuilder
    private var mainContent: some View {
        if state.isPaired {
            pairedContent
        } else {
            PairingView()
        }
    }

    @ViewBuilder
    private var pairedContent: some View {
#if DEBUG
        if MockSeed.isEnabled && ["playlist", "playlistartoffline"].contains(MockSeed.screen),
           let playlist = library.playlists.first {
            NavigationStack {
                TrackListView(
                    title: playlist.title,
                    tracks: library.tracks(in: playlist),
                    coverIdentity: library
                        .coverArtworkIdentity(for: playlist),
                    coverUrl: library.coverArtworkUrl(for: playlist),
                    coverData: library.coverArtworkData(for: playlist),
                    onPlayTrack: { track in
                        state.playPlaylist(playlist, startAt: track.id)
                    },
                    onPlayPlaylist: { state.playPlaylist(playlist) })
            }
        } else if MockSeed.isEnabled && MockSeed.screen == "show",
                  let show = podcasts.shows.first {
            NavigationStack { ShowDetailView(show: show) }
        } else {
            pager
        }
#else
        pager
#endif
    }

    private var isHomeRoot: Bool {
        switch homeSection {
        case .music: return musicPath.isEmpty
        case .podcasts: return podcastPath.isEmpty
        }
    }

    private var pager: some View {
        GeometryReader { geo in
            let width = max(geo.size.width, 1)
            ZStack {
                NowPlayingView(
                    isActive: page == .nowPlaying,
                    onBack: { go(to: .home) },
                    suppressPager: $suppressPager,
                    forceVolumeHUD: forceVolumeHUD,
                    forceVolumeSheet: forceVolumeSheet,
                    crownFocus: $crownFocus)
                    .offset(x: offset(for: .nowPlaying, width: width))
                    .disabled(page != .nowPlaying)
                    .allowsHitTesting(page == .nowPlaying)
                    .accessibilityHidden(page != .nowPlaying)
                    // No scroll indicator on Now Playing, ever:
                    // Crown there is volume, not scroll. (The
                    // bleed-through bar in builds 21-23 was
                    // Home's focused list; crownFocus transfer
                    // is the fix, this keeps the accessory off
                    // this page regardless.)
                    .digitalCrownAccessory(.hidden)
                TabView(selection: $homeSection) {
                    MusicHomeView(path: $musicPath,
                                  showsCrownAccessory: page == .home)
                        .tag(HomeSection.music)
                    PodcastsHomeView(path: $podcastPath,
                                     showsCrownAccessory: page == .home)
                        .tag(HomeSection.podcasts)
                }
                .tabViewStyle(.verticalPage)
                // Pager geometry is full-screen (below) so Now
                // Playing gets full height; home/settings keep
                // safe-area height, centered between clock/dots.
                .frame(width: width,
                       height: max(geo.size.height
                                   - geo.safeAreaInsets.top
                                   - geo.safeAreaInsets.bottom - 12, 1))
                .offset(x: offset(for: .home, width: width), y: -6)
                .disabled(page != .home)
                .allowsHitTesting(page == .home)
                .accessibilityHidden(page != .home)
                .modifier(HomeVisibility(visible: homeVisible))
                // Crown accessory is a system overlay: mounted
                // Home bleeds its scroll bar over Now Playing
                // (build 21 defect). Show only on its own page;
                // native indicator returns on Music/Podcasts.
                .digitalCrownAccessory(
                    page == .home ? .automatic : .hidden)
                SettingsView(isActive: page == .settings,
                             crownFocus: $crownFocus)
                    .frame(width: width,
                           height: max(geo.size.height
                                       - geo.safeAreaInsets.top
                                       - geo.safeAreaInsets.bottom - 12, 1))
                    .offset(x: offset(for: .settings, width: width),
                            y: -6)
                    .disabled(page != .settings)
                    .allowsHitTesting(page == .settings)
                    .accessibilityHidden(page != .settings)
                    .digitalCrownAccessory(
                        page == .settings ? .automatic : .hidden)

                if page == .home && isHomeRoot && showPagerHints {
                    pagerEdgeHints
                }
            }
            .frame(width: geo.size.width, height: geo.size.height)
            .clipped()
            .simultaneousGesture(pagerGesture(width: width))
            .overlay(alignment: .bottom) {
                VStack(spacing: 3) {
                    if showPageLabel {
                        pageIndicator
                            .transition(.opacity.combined(
                                with: .move(edge: .bottom)))
                    }
                    pageDots
                }
                .padding(.bottom, 3)
            }
        }
        // Full-screen pager: safe-area height (~189pt) clips Now
        // Playing's secondary row; the old vertical TabView gave
        // it the full 251pt. Home/settings re-inset above.
        .ignoresSafeArea(.container, edges: [.top, .bottom])
        .onAppear {
            flashPageLabel()
            claimCrownFocus()
            guard !didInitialLanding else { return }
            didInitialLanding = true
#if DEBUG
            // Mock seed always loads a queue for Now Playing
            // screens; home/settings mock screens must stay put.
            if MockSeed.isEnabled || PlayStateSelfTest.isEnabled {
                return
            }
#endif
            // Relaunch/reopen with a live queue (background
            // playback) lands on Now Playing; otherwise home.
            if engine.current != nil, page == .home {
                page = NavigationLogic.landingPage(
                    hasQueue: true, openedFromComplication: false)
            }
        }
        .onChange(of: state.nowPlayingRequest) { _, _ in
            go(to: .nowPlaying)
        }
        .onChange(of: page) { _, newPage in
            flashPageLabel()
            claimCrownFocus()
            if newPage == .home {
                homeVisible = true
            } else {
                Task { @MainActor in
                    try? await Task.sleep(
                        nanoseconds: 500_000_000)
                    if page != .home { homeVisible = false }
                }
            }
        }
        .onChange(of: homeSection) { _, _ in
            flashPageLabel()
            if page == .home { claimCrownFocus() }
        }
        .onChange(of: crownFocus) { _, target in
            // Instrumented (build 24): App Health can verify
            // Crown ownership follows the visible page.
            state.telemetry.log(
                "crown.focus_changed", screen: "pager",
                outcome: "observed",
                props: ["kind": target?.telemetryName ?? "none"])
        }
        .onOpenURL { url in
            // Complication tap (wavecwatch://nowplaying|home).
            // Re-check for a real queue: a stale snapshot must
            // never land on empty Now Playing.
            if url.host == "nowplaying" {
                go(to: NavigationLogic.landingPage(
                    hasQueue: engine.current != nil,
                    openedFromComplication: true))
            } else if url.host == "settings" {
                go(to: .settings)
            } else {
                go(to: .home)
            }
        }
    }

    private var forceVolumeHUD: Bool {
#if DEBUG
        return MockSeed.isEnabled
            && (MockSeed.screen == "nowvolume"
                || MockSeed.screen == "nowmuted"
                || MockSeed.screen == "nowvolumecap"
                || MockSeed.screen == "nowvolumelow"
                || MockSeed.screen == "nowvolumehigh"
                || MockSeed.screen == "nowquiet")
#else
        return false
#endif
    }

    private var forceVolumeSheet: Bool {
#if DEBUG
        return MockSeed.isEnabled
            && MockSeed.screen == "nowvolumesheet"
#else
        return false
#endif
    }

    private func offset(for target: WaveCPage, width: CGFloat) -> CGFloat {
        CGFloat(target.rawValue - page.rawValue) * width + dragOffset
    }

    /// Explicit Crown ownership transfer (build 24). Assign
    /// immediately on page/section change AND re-assign after
    /// the pager spring settles: during the transition the
    /// incoming page is still offset/.disabled, and a focus
    /// assignment into a disabled subtree can be dropped —
    /// the settle re-assign (defocus first, so it is a real
    /// change) is what makes the claim stick. This is not
    /// build 23's delayed arming: ownership moves at swipe
    /// start, the second assign only repairs a dropped one.
    private var crownTarget: CrownTarget? {
        switch page {
        case .nowPlaying: return .nowPlaying
        case .settings: return .settings
        case .home: return nil
        }
    }

    private func claimCrownFocus() {
        crownFocus = crownTarget
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 500_000_000)
            // Recompute: page/section may have moved again.
            let target = crownTarget
            if crownFocus != target {
                crownFocus = target
            } else if target != nil {
                // Force a real focus change cycle so a claim
                // dropped during the transition is retried.
                crownFocus = nil
                try? await Task.sleep(nanoseconds: 60_000_000)
                crownFocus = crownTarget
            }
        }
    }

    private func go(to target: WaveCPage) {
        if target == .home, state.playbackNotice?.isError == true {
            state.clearPlaybackNotice()
        }
        if target != .home {
            Prefs.pagerHintsSeen = true
            showPagerHints = false
        }
        withAnimation(.spring(response: 0.32, dampingFraction: 0.88)) {
            page = target
            dragOffset = 0
        }
    }

    private func pagerGesture(width: CGFloat) -> some Gesture {
        // Global coordinates so touch origin can be classified
        // against the screen edge zones (build 12): an
        // edge-origin swipe pages even over Recent Episode
        // rows; a row-content-origin swipe stays with the row.
        DragGesture(minimumDistance: 18, coordinateSpace: .global)
            .onChanged { value in
                let edgeOrigin = NavigationLogic.isEdgeOrigin(
                    startX: Double(value.startLocation.x),
                    width: Double(width))
                // Home root: only edge-origin swipes page;
                // content-origin horizontal drags belong to
                // the list (row swipe actions). Now Playing /
                // Settings: swipe toward home from anywhere.
                guard !suppressPager,
                      page != .home || edgeOrigin else {
                    dragOffset = 0
                    return
                }
                if page == .home, !isHomeRoot {
                    dragOffset = 0
                    return
                }
                let x = value.translation.width
                let y = value.translation.height
                // Vertical list scrolling never drags the pager.
                guard abs(x) >= abs(y) * 1.2 else {
                    dragOffset = 0
                    return
                }
                switch page {
                case .nowPlaying:
                    dragOffset = min(0, max(-width, x))
                case .home:
                    dragOffset = min(width, max(-width, x))
                case .settings:
                    dragOffset = min(width, max(0, x))
                }
            }
            .onEnded { value in
                let edgeOrigin = NavigationLogic.isEdgeOrigin(
                    startX: Double(value.startLocation.x),
                    width: Double(width))
                guard !suppressPager,
                      page != .home || edgeOrigin else {
                    withAnimation(.spring(
                        response: 0.32, dampingFraction: 0.88)) {
                        dragOffset = 0
                    }
                    return
                }
                let target = NavigationLogic.pageAfterSwipe(
                    current: page, isHomeRoot: isHomeRoot,
                    translationX: Double(value.translation.width),
                    translationY: Double(value.translation.height),
                    predictedEndTranslationX: Double(
                        value.predictedEndTranslation.width),
                    touchStartedAtEdge: edgeOrigin)
                go(to: target)
            }
    }

    /// First-run edge hints (until first successful page):
    /// left edge = swipe right for Now Playing, right edge =
    /// swipe left for Settings. Non-interactive, narrow.
    private var pagerEdgeHints: some View {
        HStack {
            VStack(spacing: 3) {
                Image(systemName: "chevron.right")
                Image(systemName: "play.fill")
            }
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: 15, height: 46)
            .background(Color.pink.opacity(0.55),
                        in: Capsule())
            Spacer()
            VStack(spacing: 3) {
                Image(systemName: "gearshape.fill")
                Image(systemName: "chevron.left")
            }
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: 15, height: 46)
            .background(Color.white.opacity(0.20),
                        in: Capsule())
        }
        .padding(.horizontal, 1)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// Bottom page indicator + tap fallback. Center label is the
    /// current home section (Music/Podcasts crown paging).
    private var pageIndicator: some View {
        HStack(spacing: 4) {
            indicatorButton(
                symbol: "play.fill", label: "Now Playing",
                selected: page == .nowPlaying) {
                go(to: .nowPlaying)
            }
            Button {
                go(to: .home)
            } label: {
                Label(
                    homeSection == .music ? "Music" : "Podcasts",
                    systemImage: homeSection == .music
                        ? "music.note" : "mic.fill")
                    .font(.system(size: 10, weight: .bold))
                    .lineLimit(1)
                    .padding(.horizontal, 7)
                    .frame(height: 20)
                    .background(
                        page == .home
                            ? AnyShapeStyle(Color.pink)
                            : AnyShapeStyle(Color.white.opacity(0.18)),
                        in: Capsule())
                    .foregroundStyle(.white)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
                "Home, \(homeSection == .music ? "Music" : "Podcasts"). "
                + "Rotate Digital Crown to switch Music and Podcasts")
            indicatorButton(
                symbol: "gearshape.fill", label: "Settings",
                selected: page == .settings) {
                go(to: .settings)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .background(.ultraThinMaterial, in: Capsule())
    }

    /// Persistent tiny dots (never cover controls); the labeled
    /// indicator above flashes on page/section change, then
    /// fades so Now Playing secondary controls stay tappable.
    private var pageDots: some View {
        HStack(spacing: 4) {
            ForEach([WaveCPage.nowPlaying, .home, .settings],
                    id: \.rawValue) { target in
                Capsule()
                    .fill(target == page
                          ? Color.pink : Color.white.opacity(0.35))
                    .frame(width: target == page ? 14 : 6, height: 6)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func flashPageLabel() {
        withAnimation(.easeOut(duration: 0.15)) {
            showPageLabel = true
        }
        pageLabelHideTask?.cancel()
        pageLabelHideTask = Task {
            try? await Task.sleep(nanoseconds: 1_600_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeIn(duration: 0.3)) {
                showPageLabel = false
            }
        }
    }

    private func indicatorButton(
        symbol: String, label: String, selected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(.white)
                .frame(width: 26, height: 20)
                .background(
                    selected
                        ? AnyShapeStyle(Color.pink)
                        : AnyShapeStyle(Color.white.opacity(0.18)),
                    in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct PairingView: View {
    @EnvironmentObject private var state: AppState
    @State private var backendUrl = Prefs.lastBackendUrl
    @State private var code = ""
    @State private var showServerEditor = false
    @State private var manualEntry = false

    private var canPair: Bool {
        BackendURL.validate(backendUrl) != nil && PairingCode.isValid(code)
            && !state.isPairing
    }

    private var codeCount: Int {
        code.filter { $0 != "-" }.count
    }

    private var serverHost: String {
        URLComponents(string: backendUrl)?.host ?? backendUrl
    }

    var body: some View {
        ScrollView {
            if manualEntry {
                manualBody
            } else {
                reverseBody
            }
        }
        .scrollIndicators(.hidden)
        .digitalCrownAccessory(.hidden)
        .navigationTitle("WaveC")
        .onAppear {
            if !manualEntry, state.pairRequestState == .idle {
                state.startReversePairing(backendUrl: backendUrl)
            }
        }
    }

    // Primary flow: no typing. Watch shows a 6-digit code, the owner
    // approves in WaveC on the phone after comparing codes.
    private var reverseBody: some View {
        VStack(spacing: 5) {
            Text("Pair WaveC")
                .font(.headline)
            switch state.pairRequestState {
            case .idle, .creating:
                ProgressView()
                    .padding(.vertical, 18)
                Text("Getting a pairing code…")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            case .waiting(let userCode, let expiresAt):
                Text("\(userCode.prefix(3)) \(userCode.suffix(3))")
                    .font(.system(size: 40, weight: .bold, design: .monospaced))
                    .foregroundStyle(.pink)
                    .minimumScaleFactor(0.7)
                    .lineLimit(1)
                Text("On iPhone: WaveC Settings →\nPair another device → Approve")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let remaining = max(0, Int(expiresAt.timeIntervalSince(context.date)))
                    HStack(spacing: 6) {
                        ProgressView().scaleEffect(0.7).frame(width: 16, height: 16)
                        Text(remaining > 0
                             ? "Waiting · \(remaining / 60):\(String(format: "%02d", remaining % 60)) left"
                             : "Code expired")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }
            case .denied:
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 28))
                    .foregroundStyle(.red)
                Text("Denied on your phone.")
                    .font(.caption)
                    .multilineTextAlignment(.center)
                Button("Try again") {
                    state.startReversePairing(backendUrl: backendUrl)
                }
                .buttonStyle(.borderedProminent)
                .tint(.pink)
            case .expired:
                Image(systemName: "clock.badge.xmark")
                    .font(.system(size: 28))
                    .foregroundStyle(.orange)
                Text("That code expired.")
                    .font(.caption)
                    .multilineTextAlignment(.center)
                Button("New code") {
                    state.startReversePairing(backendUrl: backendUrl)
                }
                .buttonStyle(.borderedProminent)
                .tint(.pink)
            case .failed(let message):
                Image(systemName: "wifi.exclamationmark")
                    .font(.system(size: 28))
                    .foregroundStyle(.orange)
                Text(message)
                    .font(.caption2)
                    .multilineTextAlignment(.center)
                Button("Retry") {
                    state.startReversePairing(backendUrl: backendUrl)
                }
                .buttonStyle(.borderedProminent)
                .tint(.pink)
            }
            HStack(spacing: 8) {
                if case .waiting = state.pairRequestState {
                    Button("New code") {
                        state.startReversePairing(backendUrl: backendUrl)
                    }
                    .font(.caption2)
                }
                Button("Type code instead") {
                    manualEntry = true
                }
                .font(.caption2)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
    }

    // Fallback: phone mints XXXXX-XXXXX, typed here. Server prefilled.
    private var manualBody: some View {
        VStack(spacing: 8) {
            Text("Pair with a code")
                .font(.headline)
            Text("Phone: WaveC Settings → Pair another device → Watch → Create code. Type just the code here.")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            TextField("XXXXX-XXXXX", text: $code)
                .font(.title3.monospaced().bold())
                .multilineTextAlignment(.center)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.characters)
                .submitLabel(.go)
                .frame(minHeight: 48)
                .onChange(of: code) { _, newValue in
                    let formatted = PairingCode.formatPartial(newValue)
                    if formatted != newValue { code = formatted }
                }
                .onSubmit {
                    if canPair {
                        Task { await state.pair(backendUrl: backendUrl, code: code) }
                    }
                }
            Text(codeCount == 10
                 ? "Ready — tap Pair"
                 : "\(codeCount)/10 characters · dash added for you")
                .font(.caption2)
                .foregroundStyle(codeCount == 10 ? .green : .secondary)
            if let error = state.pairingError {
                Text(error)
                    .font(.caption2)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
            }
            Button {
                Task { await state.pair(backendUrl: backendUrl, code: code) }
            } label: {
                if state.isPairing {
                    ProgressView()
                } else {
                    Text("Pair").bold()
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(.pink)
            .frame(maxWidth: .infinity, minHeight: 44)
            .disabled(!canPair)
            VStack(spacing: 2) {
                Text("Server prefilled ✓")
                    .font(.caption2.bold())
                    .foregroundStyle(.secondary)
                Text(serverHost)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .truncationMode(.middle)
                HStack(spacing: 10) {
                    Button("Approve on phone instead") {
                        manualEntry = false
                        state.startReversePairing(backendUrl: backendUrl)
                    }
                    .font(.caption2)
                    .foregroundStyle(.pink)
                    Button(showServerEditor ? "Hide server" : "Change server") {
                        withAnimation { showServerEditor.toggle() }
                    }
                    .font(.caption2)
                    .foregroundStyle(.pink)
                }
                .buttonStyle(.plain)
            }
            if showServerEditor {
                TextField("Backend https://…", text: $backendUrl)
                    .font(.caption2)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                if BackendURL.validate(backendUrl) == nil {
                    Text("Server must be a valid https:// URL.")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .multilineTextAlignment(.center)
                }
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
    }
}

/// Build 8: explicit crown focus + deterministic row-stepped
/// crown scrolling (see SettingsScrollLogic). `isActive` is
/// true only while Settings is the visible pager page, so
/// crown focus never steals home paging / Now Playing volume.
struct SettingsView: View {
    var isActive: Bool = false
    /// Pager-level Crown ownership (build 24); nil in probes.
    var crownFocus: FocusState<CrownTarget?>.Binding? = nil
    @FocusState private var localCrownFocus: CrownTarget?
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var library: LibraryStore
    @EnvironmentObject private var downloads: DownloadManager
    @EnvironmentObject private var podcasts: PodcastStore
    @EnvironmentObject private var artworkCache: ArtworkCacheStore
    @EnvironmentObject private var engine: AudioEngine
    @State private var autoCache = Prefs.autoCacheLibrary
    @State private var telemetryOn = Telemetry.optedIn
    @State private var confirmUnpair = false
    @State private var confirmClearArtwork = false
    @State private var crownValue: Double = 0
    @State private var scrollAnchor: String?

    /// Row anchors in visual order, conditional rows included
    /// only when present so every crown detent lands on a real
    /// row and the bottom (Unpair) is reachable by crown alone.
    private var anchors: [String] {
        var ids = ["set-tracks", "set-download"]
        if downloads.missingCount > 0 { ids.append("set-download-now") }
        ids += ["set-autocache", "set-refresh", "artwork-cache",
                "set-clear-artwork"]
        if library.refreshError != nil { ids.append("set-error") }
        ids += ["set-shows", "set-episode-cache", "set-quiet",
                "set-telemetry"]
        if state.config != nil { ids.append("set-pairing") }
        ids.append("set-unpair")
        return ids
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
            List {
                Section("Library") {
                    HStack {
                        Text("Tracks")
                        Spacer()
                        Text("\(library.tracks.count)")
                            .foregroundStyle(.secondary)
                    }
                    .id("set-tracks")
                    downloadProgressRow
                        .id("set-download")
                    if downloads.missingCount > 0 {
                        Button {
                            Task { await state.downloadNow() }
                        } label: {
                            Label("Download now (\(downloads.missingCount))",
                                  systemImage: "arrow.down.circle.fill")
                                .font(.callout)
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .foregroundStyle(.pink)
                        }
                        .id("set-download-now")
                    }
                    Toggle("Auto-cache", isOn: $autoCache)
                        .id("set-autocache")
                        .onChange(of: autoCache) { _, on in
                            Prefs.autoCacheLibrary = on
                            if on { Task { await state.ensureAutoCache() } }
                        }
                    Button("Refresh now") {
                        Task { await state.refreshAll(reason: "manual") }
                    }
                    .id("set-refresh")
                    HStack {
                        Label("Artwork", systemImage: "photo.on.rectangle")
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                        Spacer()
                        Text("\(artworkCache.stats.count) \u{00B7} \(TimeFormat.bytes(artworkCache.stats.bytes))")
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .id("artwork-cache")
                    Button("Clear artwork cache") {
                        confirmClearArtwork = true
                    }
                    .disabled(artworkCache.stats.count == 0)
                    .confirmationDialog(
                        "Clear cached artwork? Covers re-download in the background.",
                        isPresented: $confirmClearArtwork) {
                        Button("Clear artwork", role: .destructive) {
                            Task {
                                await state.clearArtworkCacheAndRefetch()
                            }
                        }
                        Button("Cancel", role: .cancel) {}
                    }
                    .id("set-clear-artwork")
                    if let error = library.refreshError {
                        Text(error).font(.caption2).foregroundStyle(.orange)
                            .id("set-error")
                    }
                }
                Section("Podcasts") {
                    HStack {
                        Text("Shows")
                        Spacer()
                        Text("\(podcasts.shows.count)")
                            .foregroundStyle(.secondary)
                    }
                    .id("set-shows")
                    HStack {
                        Text("Episode cache")
                        Spacer()
                        Text(TimeFormat.bytes(downloads.episodeBytes))
                            .foregroundStyle(.secondary)
                    }
                    .id("set-episode-cache")
                }
                Section("Playback") {
                    // Quiet mode (build 20): gain 0.5 of system
                    // volume for night/sleep. Crown still moves
                    // the real system volume; this only halves
                    // WaveC's output under it. Default off.
                    Toggle(isOn: Binding(
                        get: { engine.quietMode },
                        set: { engine.setQuietMode($0) })) {
                        Label("Quiet mode", systemImage: "moon.fill")
                    }
                    .tint(.indigo)
                    .id("set-quiet")
                    Text("Half of system volume, for night listening.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Section("Diagnostics") {
                    // Default on (build 14): events go only to
                    // the household's own backend. Explicit off
                    // persists across updates.
                    Toggle("Telemetry", isOn: $telemetryOn)
                        .id("set-telemetry")
                        .onChange(of: telemetryOn) { _, on in
                            Telemetry.optedIn = on
                        }
                    Text("App-health events to your own backend only. No titles or tokens.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Section("Pairing") {
                    if let config = state.config {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(config.name).font(.caption)
                            Text(config.backendUrl)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        .id("set-pairing")
                    }
                    Button("Unpair watch", role: .destructive) {
                        confirmUnpair = true
                    }
                    .confirmationDialog(
                        "Unpair? Downloads stay; you'll need a new code.",
                        isPresented: $confirmUnpair) {
                        Button("Unpair", role: .destructive) { state.unpair() }
                        Button("Cancel", role: .cancel) {}
                    }
                    .id("set-unpair")
                }
            }
            .contentMargins(.bottom, 34, for: .scrollContent)
            // Build 24: Crown ownership is explicit — this
            // list owns the Crown only while Settings is the
            // visible pager page (RootView assigns crownFocus
            // on every page change). Native indicator stays.
            .focused(crownFocus ?? $localCrownFocus,
                     equals: .settings)
            // Native Apple indicator on Settings (owner
            // Dec 27), only while Settings is visible. Must
            // be on the List itself: container-level
            // digitalCrownAccessory does not reach the
            // scroll view that owns the accessory (build
            // 24 screenshot proof: Home TabView indicator
            // bled over Now Playing despite container
            // .hidden).
            .digitalCrownAccessory(isActive ? .visible : .hidden)
            .scrollIndicators(.visible)
            .scrollPosition(id: $scrollAnchor, anchor: .center)
            // Crown = native List scroll. Build 21 probes:
            // digitalCrownRotation on NavigationStack AND on
            // the List both never received injected Crown
            // (scrollable List claims it natively), while a
            // plain focused view does. Native scroll updates
            // scrollAnchor -> crownValue sync below. Native
            // Apple scroll indicator stays (owner Dec 27:
            // nice to see; custom pink bar removed build 22).
            .onChange(of: crownValue) { _, value in
                // Crown detent -> scroll that row into view.
                // proxy.scrollTo, not scrollPosition assignment:
                // the latter did not move this List in the
                // build-8 simulator matrix (indicator moved,
                // content didn't); scrollTo is build-7-proven.
                let idx = SettingsScrollLogic.index(
                    forValue: value, count: anchors.count)
                withAnimation(.easeOut(duration: 0.18)) {
                    proxy.scrollTo(anchors[idx], anchor: .center)
                }
            }
            .navigationTitle("Settings")
            .onAppear {
#if DEBUG
                if !(MockSeed.isEnabled
                     && MockSeed.screen == "settings-artwork") {
                    Task { await artworkCache.refreshStats() }
                }
#else
                Task { await artworkCache.refreshStats() }
#endif
#if DEBUG
                // Screenshot matrix: programmatic crown-equivalent
                // scroll to artwork / middle / bottom rows through
                // the same crownValue -> anchor path crown uses.
                if MockSeed.isEnabled {
                    let target: Double? =
                        MockSeed.screen == "settings-artwork" ? nil
                        : MockSeed.screen == "settings-diag" ? 0.92
                        : MockSeed.screen == "settings-quiet" ? 0.66
                        : MockSeed.screen == "settings-mid" ? 0.5
                        : MockSeed.screen == "settings-bottom" ? 1
                        : nil
                    if MockSeed.screen == "settings-artwork"
                        || target != nil {
                        DispatchQueue.main.asyncAfter(
                            deadline: .now() + 0.4) {
                            if let target {
                                crownValue = target
                            } else if let idx = anchors.firstIndex(
                                of: "artwork-cache") {
                                crownValue = SettingsScrollLogic
                                    .value(forIndex: idx,
                                           count: anchors.count)
                            }
                        }
                    }
                }
#endif
            }
            }
        }
        .onChange(of: scrollAnchor) { _, anchor in
            // Touch scroll -> re-sync crown position so the next
            // detent continues from where the finger left off.
            guard let anchor,
                  let idx = anchors.firstIndex(of: anchor)
            else { return }
            let synced = SettingsScrollLogic.value(
                forIndex: idx, count: anchors.count)
            if abs(synced - crownValue)
                > SettingsScrollLogic.detentStep(
                    count: anchors.count) / 2 {
                crownValue = synced
            }
        }
    }

    /// Downloaded X/Y · MB/total MB · NN% with progress bar and a
    /// one-line sync state. Error text shows in place of the state
    /// line when idle-with-error, and as its own row while a sync
    /// is still running/waiting so failures are never hidden.
    @ViewBuilder
    private var downloadProgressRow: some View {
        let snap = downloads.snapshot
        VStack(alignment: .leading, spacing: 4) {
            if snap.totalCount > 0 {
                Text("\(snap.downloadedCount)/\(snap.totalCount) downloaded \u{00B7} \(snap.percent)%")
                    .font(.callout)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                HStack(spacing: 8) {
                    ProgressView(value: snap.fraction)
                        .tint(.pink)
                    if snap.totalBytes > 0 {
                        Text("\(mb(snap.progressBytes))/\(mb(snap.totalBytes)) MB")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }
                Text(syncStateLine)
                    .font(downloads.syncState == .error
                          ? .caption2 : .caption)
                    .foregroundStyle(syncStateColor)
                    .lineLimit(downloads.syncState == .error ? nil : 1)
                    .minimumScaleFactor(0.85)
                if downloads.syncState == .downloading
                    || downloads.syncState == .waiting,
                   let error = downloads.lastError {
                    Text(error)
                        .font(.caption2)
                        .foregroundStyle(.orange)
                }
            } else {
                HStack {
                    Text("Downloaded")
                    Spacer()
                    Text("\(downloads.downloadedTrackIds.count) \u{00B7} \(TimeFormat.bytes(downloads.musicBytes))")
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func mb(_ bytes: Int64) -> Int {
        Int((Double(bytes) / 1_000_000).rounded())
    }

    private var syncStateLine: String {
        switch downloads.syncState {
        case .complete:
            return "All downloaded \u{2713}"
        case .downloading:
            return downloads.queuedMusicCount > 0
                ? "Downloading\u{2026} \(downloads.queuedMusicCount) queued"
                : "Downloading\u{2026}"
        case .waiting:
            return "Waiting for network/system"
        case .error:
            return downloads.lastError ?? "Download failed."
        case .idle:
            return downloads.missingCount > 0
                ? "\(downloads.missingCount) to download"
                : "Not downloaded yet"
        }
    }

    private var syncStateColor: Color {
        switch downloads.syncState {
        case .complete: return .green
        case .error: return .orange
        case .downloading: return .pink
        case .waiting, .idle: return .secondary
        }
    }
}

/// Square artwork with graceful placeholder. One persistent
/// cache for every surface (playlist covers, track/episode rows,
/// Continue Listening, Now Playing, system Now Playing):
/// memory -> disk thumbnail (stable identity) -> network.
/// Signed URLs are only a fetch source, never an identity and
/// never persisted, so covers survive relaunch/offline.
struct ArtworkView: View {
    var identity: ArtworkIdentity? = nil
    var url: URL? = nil
    var data: Data? = nil
    var size: CGFloat = 44
    var symbol: String = "music.note"

    @State private var image: UIImage?

    private var taskId: String {
        [
            identity?.fileName ?? "no-identity",
            url?.absoluteString ?? "no-url",
            data == nil ? "no-data" : "data-\(data!.count)",
        ].joined(separator: "|")
    }

    var body: some View {
        Group {
            if let shown = image
                ?? ArtworkCacheStore.shared.memoryImage(identity) {
                Image(uiImage: shown).resizable().scaledToFill()
            } else {
                placeholder
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.18))
        .task(id: taskId) {
            image = await ArtworkCacheStore.shared.image(
                identity: identity, url: url, data: data)
        }
    }

    private var placeholder: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.18)
                .fill(LinearGradient(
                    colors: [.pink.opacity(0.55), .purple.opacity(0.55)],
                    startPoint: .topLeading, endPoint: .bottomTrailing))
            Image(systemName: symbol)
                .font(.system(size: size * 0.36))
                .foregroundStyle(.white.opacity(0.9))
        }
    }
}

#if DEBUG
/// Design-proof harness for the corner complication.
/// Fixed Ultra 3 portrait frame 205x251pt (screenshots
/// 410x502px) — GeometryReader proposal stretched the build-4
/// mock wide, so geometry is explicit here. Build 14 mirror:
/// logo only (no title, no badge), purple progress arc
/// following the bezel corner radius with a light border/
/// outline around a thinner bar (3.4pt outlined track,
/// 1.7pt purple fill centered in it). The shipped widget
/// draws the same outlined arc as a ring around the logo;
/// this harness shows it at face-corner scale for review —
/// on-wrist is final proof.
/// Screens: comp0 comp25 comp50 comp95 comppaused compidle
/// compaod comp50br (bottom-right) comprect (rectangular).
/// Build 18: shipped corner is the system widgetLabel bezel
/// arc again; this harness mirrors that geometry (it cannot
/// render widgetLabel itself). The gate also greps the
/// widget source for widgetLabel so mock and shipped design
/// cannot silently diverge again (build 14-17 ring bug).
struct ComplicationPreviewView: View {
    var screen: String
    private let faceW: CGFloat = 205
    private let faceH: CGFloat = 251

    private var fraction: Double {
        switch screen {
        case "comp0": return 0.02
        case "comp25": return 0.25
        case "comp95": return 0.95
        case "compidle": return 0
        default: return 0.5
        }
    }
    private var arcColor: Color {
        Color(red: 0.62, green: 0.36, blue: 1.0)
    }
    private var arcOpacity: Double {
        if dimmed {
            return screen == "comppaused" || screen == "compidle"
                ? 0.45 : 0.7
        }
        return screen == "comppaused" || screen == "compidle"
            ? 0.55 : 1
    }
    private var dimmed: Bool { screen == "compaod" }
    private var bottomRight: Bool { screen.hasSuffix("br") }

    var body: some View {
        ZStack {
            Color.black
            RoundedRectangle(cornerRadius: 48)
                .stroke(Color.white.opacity(0.14), lineWidth: 1.5)
                .frame(width: faceW - 4, height: faceH - 4)
                .position(x: faceW / 2, y: faceH / 2)
            VStack(spacing: 1) {
                Text("10:09")
                    .font(.system(size: 42, weight: .semibold,
                                  design: .rounded))
                    .foregroundStyle(.white.opacity(dimmed ? 0.55 : 0.95))
                Text("THU 25")
                    .font(.caption2.bold())
                    .foregroundStyle(.pink.opacity(dimmed ? 0.5 : 0.9))
            }
            .position(x: faceW / 2, y: 74)
            VStack(spacing: 1) {
                Image(systemName: "cloud.sun.fill")
                    .font(.system(size: 15))
                    .foregroundStyle(.white.opacity(dimmed ? 0.3 : 0.75))
                Text("58\u{00B0}")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white.opacity(dimmed ? 0.3 : 0.75))
            }
            .position(x: 32, y: 42)
            VStack(spacing: 1) {
                Image(systemName: "heart.fill")
                    .font(.system(size: 14))
                    .foregroundStyle(.red.opacity(dimmed ? 0.35 : 0.8))
                Text("72")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white.opacity(dimmed ? 0.3 : 0.75))
            }
            .position(x: bottomRight ? 32 : faceW - 32, y: faceH - 32)
            if screen == "comprect" {
                rectangularComplication
            } else {
                cornerComplication
            }
        }
        .frame(width: faceW, height: faceH)
        .ignoresSafeArea()
    }

    /// Bezel-corner geometry: arc/label concentric around the
    /// corner-radius center (48pt from each edge), glyph tucked
    /// inside at 30pt from each edge.
    private var cornerComplication: some View {
        let center = CGPoint(x: bottomRight ? faceW - 48 : 48,
                             y: faceH - 48)
        let glyphCenter = CGPoint(x: bottomRight ? faceW - 33 : 33,
                                  y: faceH - 33)
        // Circle trim: 0=right, 0.25=bottom, 0.5=left (clockwise).
        let trackStart = bottomRight ? 0.0 : 0.25
        let fillStart = bottomRight ? 0.25 - 0.25 * fraction : 0.25
        let fillEnd = bottomRight ? 0.25 : 0.25 + 0.25 * fraction
        return ZStack {
            // Outlined track (build 14): light border ring,
            // thinner purple bar centered inside it.
            Circle()
                .trim(from: trackStart, to: trackStart + 0.25)
                .stroke(Color.white.opacity(dimmed ? 0.10 : 0.16),
                        style: StrokeStyle(lineWidth: 3.4,
                                           lineCap: .round))
                .frame(width: 88, height: 88)
                .position(center)
            if fraction > 0 {
                Circle()
                    .trim(from: fillStart, to: fillEnd)
                    .stroke(Color.white.opacity(dimmed ? 0.22 : 0.38),
                            style: StrokeStyle(lineWidth: 3.4,
                                               lineCap: .round))
                    .frame(width: 88, height: 88)
                    .position(center)
                Circle()
                    .trim(from: fillStart, to: fillEnd)
                    .stroke(arcColor.opacity(arcOpacity),
                            style: StrokeStyle(lineWidth: 1.7,
                                               lineCap: .round))
                    .frame(width: 88, height: 88)
                    .position(center)
            }
            logoMark
                .opacity(dimmed ? 0.65 : 1)
                .position(glyphCenter)
        }
    }


    /// Rectangular family mirror: logo + title, artist,
    /// progress bar in capsule outline (build 14 treatment,
    /// kept — rectangular has room for it).
    private var rectangularComplication: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 5) {
                logoMark
                Text("Morning Mix").font(.headline).lineLimit(1)
            }
            Text("Example Artist")
                .font(.caption2).foregroundStyle(.secondary)
                .lineLimit(1)
            ProgressView(value: 0.5)
                .tint(arcColor)
                .scaleEffect(x: 1, y: 0.55)
                .padding(.horizontal, 3)
                .padding(.vertical, 2)
                .background(
                    Capsule().stroke(
                        Color.white.opacity(0.32), lineWidth: 0.8))
        }
        .frame(width: 150)
        .position(x: faceW / 2, y: faceH - 60)
    }

    /// WaveC logo capsules (mirrors Widget/WaveCLogoMark,
    /// which the app target cannot import).
    private var logoMark: some View {
        let fractions: [CGFloat] =
            [0.42, 0.62, 0.82, 1.0, 0.82, 0.62, 0.42]
        let colors: [Color] = [
            Color(red: 1.0, green: 0.36, blue: 0.62),
            Color(red: 1.0, green: 0.42, blue: 0.70),
            Color(red: 1.0, green: 0.52, blue: 0.78),
            Color(red: 1.0, green: 0.62, blue: 0.85),
            Color(red: 0.78, green: 0.48, blue: 1.0),
            Color(red: 0.62, green: 0.40, blue: 1.0),
            Color(red: 0.52, green: 0.38, blue: 1.0),
        ]
        return HStack(spacing: 25 * 0.065) {
            ForEach(0..<fractions.count, id: \.self) { i in
                Capsule()
                    .fill(colors[i])
                    .frame(width: 25 * 0.09,
                           height: 12.5 * fractions[i])
            }
        }
        .frame(width: 25, height: 12.5)
    }
}
#endif

#if DEBUG
/// Crown diagnostic (build 21): minimal focused
/// digitalCrownRotation with NO pager/TabView mounted.
/// If injected Crown cannot move this, Crown input is not
/// reaching the app in this simulator/session at all; if
/// it moves, the pager focus architecture is the culprit.
struct CrownProbeView: View {
    @State private var value: Double = 0
    @FocusState private var focused: Bool
    var body: some View {
        VStack {
            Text("CrownProbe")
            Text("value \(Int(value))")
                .accessibilityLabel("CrownProbe value \(Int(value))")
        }
        .focusable(true)
        .focused($focused)
        .digitalCrownRotation(
            $value, from: -100, through: 100, by: 1,
            sensitivity: .high, isContinuous: true,
            isHapticFeedbackEnabled: false)
        .onAppear { focused = true }
        .onTapGesture { focused = true }
    }
}

/// Volume diagnostic (build 21): WKInterfaceVolumeControl
/// alone, no pager/TabView/Settings competing for Crown
/// focus. Percent label reads outputVolume via engine poll.
struct VolumeProbeView: View {
    @EnvironmentObject private var engine: AudioEngine
    var body: some View {
        VStack {
            Text("VolumeProbe")
            SystemVolumeControl(isActive: true)
                .frame(width: 92, height: 92)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(
                    "VolumeProbe system volume "
                    + "\(VolumeLogic.percent(engine.systemOutputVolume)) percent")
            Text("\(VolumeLogic.percent(engine.systemOutputVolume))%")
        }
        .task {
            // Real long-form playback: WKInterfaceVolumeControl
            // (.local) may only claim Crown while audio plays.
            if let tone = PlayStateSelfTest.makeToneWav(
                seconds: 120, name: "volprobe") {
                engine.playMusic(
                    entries: [AudioEngine.Entry(
                        id: "volprobe", title: "Volume Probe",
                        subtitle: "Probe", album: "Probe",
                        durationSec: 120, url: tone,
                        isLocal: true, artworkUrl: nil,
                        artworkData: nil)],
                    startIndex: 0)
            }
            while !Task.isCancelled {
                engine.refreshSystemVolume()
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
    }
}
#endif


#if DEBUG
/// System NowPlayingView diagnostic (build 21): Crown =
/// volume by system design, non-scrolling controller.
struct NowPlayingProbeView: View {
    @EnvironmentObject private var engine: AudioEngine
    var body: some View {
        VStack {
            NowPlayingView()
            Text("NPProbe \(VolumeLogic.percent(engine.systemOutputVolume)) percent")
                .accessibilityLabel(
                    "NPProbe system volume "
                    + "\(VolumeLogic.percent(engine.systemOutputVolume)) percent")
        }
        .task {
            if let tone = PlayStateSelfTest.makeToneWav(
                seconds: 120, name: "npprobe") {
                engine.playMusic(
                    entries: [AudioEngine.Entry(
                        id: "npprobe", title: "NP Probe",
                        subtitle: "Probe", album: "Probe",
                        durationSec: 120, url: tone,
                        isLocal: true, artworkUrl: nil,
                        artworkData: nil)],
                    startIndex: 0)
            }
            while !Task.isCancelled {
                engine.refreshSystemVolume()
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
    }
}
#endif
