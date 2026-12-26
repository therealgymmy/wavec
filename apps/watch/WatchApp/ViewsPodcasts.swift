import SwiftUI
import WatchKit

enum PodcastRoute: Hashable {
    case show(String)
}

/// Build 16: immediate visual acknowledgement for tap-to-play
/// rows. The default watchOS List button highlight was not
/// registering on Recent Episode rows (see rowTouchGesture),
/// so the press state is explicit: pink wash + slight shrink
/// while the finger is down, before playback starts.
struct RowPressButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .background(
                Color.pink.opacity(configuration.isPressed ? 0.30 : 0),
                in: RoundedRectangle(cornerRadius: 10))
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12),
                       value: configuration.isPressed)
    }
}

/// Podcasts home order (the owner Dec 25, 14:19 PT):
/// 1) Continue Listening, 2) Recent Episodes across shows,
/// 3) Shows. Crown/touch scrolls the whole list; crown pages
/// to Music at the top boundary (vertical-page TabView).
struct PodcastsHomeView: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var podcasts: PodcastStore
    @EnvironmentObject private var downloads: DownloadManager
    @EnvironmentObject private var engine: AudioEngine
    @State private var scrollAnchor: String?
    /// Owned by RootView: pager swipes only at this root; show
    /// detail keeps native back + episode swipe actions.
    @Binding var path: [PodcastRoute]
    /// Build 11: Recent Episode rows claim their touch so the
    /// root pager never slides while swipe actions reveal.
    /// Build 12: touches originating in the screen edge zones
    /// are NOT claimed — they belong to the pager (edge swipe
    /// changes screen even over this list), and row swipe
    /// actions are suppressed for the duration of such a
    /// touch so Download/Mark never reveal mid-page-slide.
    @Binding var rowOwnsTouch: Bool
    @State private var rowTouchActive = false
    @State private var rowTouchGeneration = 0
    @State private var edgeTouchActive = false

    var body: some View {
        NavigationStack(path: $path) {
            ScrollViewReader { proxy in
            List {
                if let cont = podcasts.continueListening {
                    Section("Continue Listening") {
                        Button {
                            // Continue Listening is an explicit
                            // Play control: start/resume (incl.
                            // resuming the loaded episode when
                            // paused) and page to Now Playing.
                            state.playEpisode(cont.episode,
                                              show: cont.show,
                                              forcePlay: true)
                        } label: {
                            HStack(spacing: 9) {
                                ArtworkView(
                                    identity: ArtworkIdentity.remote(
                                        urlString: cont.episode.artworkUrl
                                            ?? cont.show.artworkUrl),
                                    url: (cont.episode.artworkUrl
                                            ?? cont.show.artworkUrl)
                                        .flatMap(URL.init(string:)),
                                    size: 28, symbol: "mic.fill")
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(cont.episode.title)
                                        .font(.footnote.bold())
                                        .lineLimit(3)
                                        .minimumScaleFactor(0.85)
                                    Text("\(cont.show.title) · \(TimeFormat.clock(cont.progress)) in")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                        .minimumScaleFactor(0.45)
                                }
                                Spacer()
                                Image(systemName: "play.circle.fill")
                                    .foregroundStyle(.pink)
                                    .font(.title3)
                            }
                        }
                        .buttonStyle(RowPressButtonStyle())
                        .id("pod-continue")
                    }
                }
                Section("Recent Episodes") {
                    if podcasts.recentEpisodes.isEmpty {
                        Text(podcasts.recentRefreshing
                             ? "Checking your shows\u{2026}"
                             : "No recent episodes yet.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    ForEach(podcasts.recentEpisodes,
                            id: \.episode.id) { item in
                        recentRow(show: item.show,
                                  episode: item.episode)
                            .id("recent-\(item.episode.id)")
                    }
                }
                Section("Shows") {
                    if podcasts.shows.isEmpty {
                        Text("No shows yet. Subscriptions sync from your phone.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    ForEach(podcasts.shows) { show in
                        // Show tap opens detail only, never playback.
                        NavigationLink(value: PodcastRoute.show(show.id)) {
                            HStack(spacing: 9) {
                                ArtworkView(
                                    identity: ArtworkIdentity.remote(
                                        urlString: show.artworkUrl),
                                    url: show.artworkUrl.flatMap(URL.init(string:)),
                                    size: 40, symbol: "mic.fill")
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(show.title)
                                        .bold()
                                        .lineLimit(2)
                                    if !show.author.isEmpty {
                                        Text(show.author)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }
                            }
                        }
                        .id("show-\(show.id)")
                    }
                }
            }
            .contentMargins(.bottom, 34, for: .scrollContent)
            .scrollPosition(id: $scrollAnchor, anchor: .center)
            .navigationTitle("Podcasts")
            .onAppear {
#if DEBUG
                // Screenshot matrix: crown-equivalent scroll to
                // Recent middle / Shows through scrollPosition.
                if MockSeed.isEnabled {
                    let target = MockSeed.screen == "podcasts-mid"
                        ? podcasts.recentEpisodes.dropFirst(2).first
                            .map { "recent-\($0.episode.id)" }
                        : MockSeed.screen == "podcasts-shows"
                        ? podcasts.shows.last.map { "show-\($0.id)" }
                        : nil
                    if let target {
                        DispatchQueue.main.asyncAfter(
                            deadline: .now() + 0.8) {
                            withAnimation {
                                proxy.scrollTo(target, anchor: .bottom)
                            }
                        }
                    }
                }
#endif
            }
            .navigationDestination(for: PodcastRoute.self) { route in
                switch route {
                case .show(let id):
                    if let show = podcasts.shows.first(
                        where: { $0.id == id }) {
                        ShowDetailView(show: show)
                    } else {
                        Text("Show unavailable.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .refreshable {
                await state.flushPodcastSync()
            }
            }
        }
    }
}

extension PodcastsHomeView {
    /// Claims the touch for a swipe-action row once the finger
    /// has travelled horizontally past the claim threshold,
    /// still before the root pager's 18pt drag threshold, and holds
    /// ownership 0.4s past release so the pager's onEnded
    /// cannot page from the same flick. A plain tap is never
    /// claimed: builds 11–13 claimed at touch-down, so tapping
    /// a revealed action at the screen edge read as an
    /// edge-origin touch, emptied the swipe-action content
    /// mid-tap, and the button never fired (the owner Dec 26:
    /// slid-open episode, Play tap did nothing). Build 16:
    /// the gesture itself also needs a non-zero minimum
    /// distance — DragGesture(minimumDistance: 0) simultaneous
    /// with a List row Button cancels the button press at
    /// touch-down on watchOS, so plain Recent Episode row taps
    /// did nothing at all (no press highlight, no play), while
    /// Continue/show/music rows without this gesture tapped
    /// fine. 10pt leaves taps with the button and still claims
    /// row swipes before the pager's 18pt threshold. Vertical
    /// list scroll still works (simultaneous gesture).
    /// Build 12: origin is read in global screen coordinates;
    /// an edge-zone origin is yielded to the pager (row does
    /// not claim it) and swipe actions are suppressed until
    /// 0.4s after release so they cannot reveal while the
    /// page slides. Generation counter guards both tails
    /// against a following touch.
    private var rowTouchGesture: some Gesture {
        DragGesture(minimumDistance: CGFloat(
                NavigationLogic.rowTouchGestureMinimumDistance),
                        coordinateSpace: .global)
            .onChanged { value in
                guard !rowTouchActive,
                      NavigationLogic.shouldClaimRowTouch(
                        translationX: Double(value.translation.width),
                        translationY: Double(value.translation.height))
                else { return }
                rowTouchActive = true
                rowTouchGeneration += 1
                let edgeOrigin = NavigationLogic.isEdgeOrigin(
                    startX: Double(value.startLocation.x),
                    width: Double(WKInterfaceDevice.current()
                        .screenBounds.width))
                if edgeOrigin {
                    edgeTouchActive = true
                } else {
                    rowOwnsTouch = true
                }
            }
            .onEnded { _ in
                guard rowTouchActive else { return }
                rowTouchActive = false
                let generation = rowTouchGeneration
                DispatchQueue.main.asyncAfter(
                    deadline: .now() + 0.4) {
                    if generation == rowTouchGeneration {
                        rowOwnsTouch = false
                        edgeTouchActive = false
                    }
                }
            }
    }

    // Not DEBUG-gated: the forced-reveal branch above compiles
    // in Release too (forceSwipeReveal is just false there).
    @ViewBuilder
    private func swipeMockAction(_ symbol: String, label: String,
                                 color: Color) -> some View {
#if DEBUG
        if MockSeed.screen == "podcasts-swipe-short" {
            VStack(spacing: 1) {
                Image(systemName: symbol)
                Text(label).font(.system(size: 9, weight: .semibold))
            }
            .foregroundStyle(.white)
            .frame(width: 46, height: 44)
            .background(color,
                        in: RoundedRectangle(cornerRadius: 10))
        } else {
            Image(systemName: symbol)
                .foregroundStyle(.white)
                .frame(width: 36, height: 44)
                .background(color,
                            in: RoundedRectangle(cornerRadius: 10))
        }
#else
        Image(systemName: symbol)
            .foregroundStyle(.white)
            .frame(width: 36, height: 44)
            .background(color,
                        in: RoundedRectangle(cornerRadius: 10))
#endif
    }

    private func recentRow(show: Show, episode: Episode) -> some View {
        let played = podcasts.isPlayed(episode.id)
        let progress = podcasts.progress(for: episode.id)
        let downloaded = downloads.localUrl(episode: episode) != nil
#if DEBUG
        // Screenshot proof only: forced revealed-actions state
        // (swipeActions has no programmatic reveal in sim).
        let forceSwipeReveal = MockSeed.isEnabled
            && (MockSeed.screen == "podcasts-swipe"
                || MockSeed.screen == "podcasts-swipe-short")
            && podcasts.recentEpisodes.first?.episode.id == episode.id
#else
        let forceSwipeReveal = false
#endif
        if forceSwipeReveal {
            // DEBUG screenshot state: actions revealed, page
            // stationary (home dots/label unchanged below).
            return AnyView(HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(episode.title)
                        .font(.footnote.bold()).lineLimit(2)
                    Text(show.title)
                        .font(.caption2)
                        .foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
                // Revealed: Mark · Download only (build 16,
                // no Play action — row tap plays). Icon-only
                // 36pt shipped after comparing icon+short-
                // label 46pt (--mock-screen=podcasts-swipe-short).
                swipeMockAction("checkmark.circle.fill",
                                label: "Mark", color: .green)
                swipeMockAction("arrow.down.circle.fill",
                                label: "Save", color: .blue)
            })
        }
        return AnyView(Button {
            // Tap = play/resume + jump to Now Playing (same
            // entry point as Continue / show detail rows).
            // forcePlay: tapping the loaded, paused episode
            // resumes it instead of only navigating.
            state.playEpisode(episode, show: show,
                              forcePlay: true)
        } label: {
            HStack(spacing: 9) {
                ArtworkView(
                    identity: ArtworkIdentity.remote(
                        urlString: episode.artworkUrl
                            ?? show.artworkUrl),
                    url: (episode.artworkUrl ?? show.artworkUrl)
                        .flatMap(URL.init(string:)),
                    size: 32, symbol: "mic.fill")
                VStack(alignment: .leading, spacing: 1) {
                    Text(episode.title)
                        .font(.footnote.bold())
                        .lineLimit(2)
                        .foregroundStyle(played ? .secondary : .primary)
                    Text(recentSubtitle(show: show, episode: episode,
                                        progress: progress,
                                        played: played))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                }
                Spacer()
                if engine.current?.id == episode.id
                    && engine.mode == .podcast {
                    Image(systemName: engine.isPlaying
                          ? "waveform" : "pause.fill")
                        .foregroundStyle(.pink)
                } else if downloaded {
                    Image(systemName: "arrow.down.circle.fill")
                        .foregroundStyle(.green)
                        .font(.caption)
                } else if played {
                    Image(systemName: "checkmark.circle")
                        .foregroundStyle(.secondary)
                        .font(.caption)
                }
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            // Build 12: an edge-origin touch belongs to the
            // pager; suppress row actions for its duration.
            if !edgeTouchActive {
                // Build 16 (owner correction): swipe actions
                // are Download + Mark only — NO Play action.
                // Playing is tapping the episode row itself.
                // Icon-only so the two actions are smaller /
                // less crammed on the Ultra screen.
                if downloaded {
                    Button(role: .destructive) {
                        downloads.deleteEpisode(
                            id: episode.id,
                            audioUrl: episode.audioUrl)
                    } label: {
                        Image(systemName: "trash")
                    }
                    .accessibilityLabel("Remove download")
                } else {
                    Button {
                        // Secondary: download only, never
                        // navigates.
                        state.downloadEpisode(episode, show: show)
                    } label: {
                        Image(systemName: "arrow.down.circle")
                    }
                    .tint(.blue)
                    .accessibilityLabel("Download")
                }
                Button {
                    podcasts.markPlayed(episodeId: episode.id,
                                        played: !played)
                    Task { await state.flushPodcastSync() }
                } label: {
                    Image(systemName: played
                          ? "circle" : "checkmark.circle")
                }
                .tint(.green)
                .accessibilityLabel(played ? "Mark unplayed"
                                    : "Mark played")
            }
        }
        .buttonStyle(RowPressButtonStyle())
        .simultaneousGesture(rowTouchGesture))
    }

    private func recentSubtitle(show: Show, episode: Episode,
                                progress: Double,
                                played: Bool) -> String {
        var parts = [show.title]
        if let date = ISO8601DateFormatter()
            .date(from: episode.publishedAt) {
            let f = DateFormatter()
            f.dateFormat = "MMM d"
            parts.append(f.string(from: date))
        }
        if let duration = episode.durationSec {
            parts.append(TimeFormat.clock(duration))
        }
        if progress > 1 && !played {
            parts.append("\(TimeFormat.clock(progress)) in")
        }
        return parts.joined(separator: " \u{00B7} ")
    }
}

struct ShowDetailView: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var podcasts: PodcastStore
    @EnvironmentObject private var downloads: DownloadManager
    @EnvironmentObject private var engine: AudioEngine
    var show: Show

    private var episodes: [Episode] {
        podcasts.episodesByShow[show.id] ?? []
    }

    var body: some View {
        List {
            if podcasts.loadingShowId == show.id && episodes.isEmpty {
                HStack {
                    ProgressView()
                    Text("Loading feed…").font(.caption)
                }
            } else if let error = podcasts.feedError, episodes.isEmpty {
                VStack(spacing: 6) {
                    Text(error).font(.caption)
                        .multilineTextAlignment(.center)
                    Button("Retry") {
                        Task {
                            await podcasts.loadEpisodes(
                                for: show, force: true)
                        }
                    }
                }
                .frame(maxWidth: .infinity)
            }
            ForEach(episodes) { episode in
                episodeRow(episode)
            }
        }
        .navigationTitle(show.title)
        .task {
            await podcasts.loadEpisodes(for: show)
        }
        .refreshable {
            await podcasts.loadEpisodes(for: show, force: true)
        }
    }

    private func episodeRow(_ episode: Episode) -> some View {
        let played = podcasts.isPlayed(episode.id)
        let progress = podcasts.progress(for: episode.id)
        let downloaded = downloads.localUrl(episode: episode) != nil
        return Button {
            state.playEpisode(episode, show: show,
                              forcePlay: true)
        } label: {
            HStack(spacing: 9) {
                ArtworkView(
                    identity: ArtworkIdentity.remote(
                        urlString: episode.artworkUrl ?? show.artworkUrl),
                    url: (episode.artworkUrl ?? show.artworkUrl)
                        .flatMap(URL.init(string:)),
                    size: 32, symbol: "mic.fill")
                VStack(alignment: .leading, spacing: 2) {
                    Text(episode.title)
                        .font(.callout)
                        .lineLimit(3)
                        .foregroundStyle(played ? .secondary : .primary)
                    HStack(spacing: 6) {
                        if let duration = episode.durationSec {
                            Text(TimeFormat.clock(duration))
                        }
                        if progress > 1 && !played {
                            Text("\(TimeFormat.clock(progress)) in")
                                .foregroundStyle(.pink)
                        }
                        if played {
                            Text("Played")
                        }
                    }
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    if progress > 1, let duration = episode.durationSec,
                       duration > 0, !played {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule().fill(Color.pink.opacity(0.25))
                                Capsule().fill(Color.pink)
                                    .frame(width: geo.size.width
                                           * min(progress / duration, 1))
                            }
                        }
                        .frame(height: 4)
                    }
                }
                Spacer()
                if engine.current?.id == episode.id
                    && engine.mode == .podcast {
                    Image(systemName: engine.isPlaying
                          ? "waveform" : "pause.fill")
                        .foregroundStyle(.pink)
                } else if let fraction = downloads.activeJobs[episode.id] {
                    if fraction > 0.001 {
                        ProgressView(value: fraction).frame(width: 22)
                    } else {
                        Image(systemName: "clock")
                            .foregroundStyle(.secondary)
                            .font(.caption)
                    }
                } else if downloaded {
                    Image(systemName: "arrow.down.circle.fill")
                        .foregroundStyle(.green)
                        .font(.caption)
                }
            }
        }
        .buttonStyle(RowPressButtonStyle())
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            // Build 16: Download + Mark only, no Play swipe
            // action — row tap plays (same as Recent rows).
            if downloaded {
                Button(role: .destructive) {
                    downloads.deleteEpisode(
                        id: episode.id, audioUrl: episode.audioUrl)
                } label: {
                    Image(systemName: "trash")
                }
                .accessibilityLabel("Remove download")
            } else {
                Button {
                    // Secondary control: download + artwork cache,
                    // never navigates to Now Playing.
                    state.downloadEpisode(episode, show: show)
                } label: {
                    Image(systemName: "arrow.down.circle")
                }
                .tint(.blue)
                .accessibilityLabel("Download")
            }
            Button {
                podcasts.markPlayed(
                    episodeId: episode.id, played: !played)
                Task { await state.flushPodcastSync() }
            } label: {
                Image(systemName: played
                      ? "circle" : "checkmark.circle")
            }
            .tint(.green)
            .accessibilityLabel(played ? "Mark unplayed"
                                : "Mark played")
        }
    }
}
