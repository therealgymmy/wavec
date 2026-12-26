import SwiftUI
import WidgetKit

/// WaveC complication. Corner family is the hero (the owner Dec 25):
/// logo only, purple progress arc hugging the bezel corner —
/// no title (build 9), no play/pause badge (build 12).
/// Build 14 replaced the system widgetLabel arc with a
/// self-drawn outlined ring around the logo to get a light
/// border + thinner bar; on-wrist (build 17, owner Dec 26)
/// that read as "app icon surrounded by a circle" with no
/// visible progress — the 1.7pt fill inside a white border
/// vanished at corner size, and the approved mock harness
/// drew a bezel arc the shipped widget never drew. Build 18
/// restores the system widgetLabel arc (builds <=13, proven
/// on-wrist): system-orients per corner, system-animates
/// from the timer interval, thin via vertical scale. The
/// outline is dropped — a visible bar beats an outlined
/// invisible one. Playing vs paused reads from the arc only
/// (advancing bright purple vs static purple); idle is logo
/// + empty track. Tap opens the app. Real face is final proof.
struct WaveCEntry: TimelineEntry {
    var date: Date
    var snapshot: NowPlayingSnapshot
}

struct WaveCProvider: TimelineProvider {
    func placeholder(in context: Context) -> WaveCEntry {
        WaveCEntry(date: Date(), snapshot: NowPlayingSnapshot(
            title: "Morning Mix", artist: "WaveC",
            kind: "music", isPlaying: true, elapsed: 90,
            duration: 240, rate: 1, updatedAt: Date()))
    }

    func getSnapshot(in context: Context,
                     completion: @escaping (WaveCEntry) -> Void) {
        completion(WaveCEntry(date: Date(),
                              snapshot: NowPlayingSnapshotStore.load()))
    }

    func getTimeline(in context: Context,
                     completion: @escaping (Timeline<WaveCEntry>) -> Void) {
        let now = Date()
        let snapshot = NowPlayingSnapshotStore.load()
        // Build 18: corner arc is system-rendered again via
        // widgetLabel ProgressView(timerInterval:) — the system
        // animates it along the bezel with zero reloads between
        // transitions, and orients it per corner (a self-drawn
        // view cannot know which corner it sits in). Wake at
        // track end as fallback; paused/idle: never — the app
        // reloads on the next transition.
        let entry = WaveCEntry(date: now, snapshot: snapshot)
        if let end = ComplicationProgress.endDate(snapshot, now: now) {
            completion(Timeline(
                entries: [entry],
                policy: .after(end.addingTimeInterval(2))))
        } else {
            completion(Timeline(entries: [entry], policy: .never))
        }
    }
}

struct WaveCWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.isLuminanceReduced) private var dimmed
    var entry: WaveCEntry

    private var snapshot: NowPlayingSnapshot { entry.snapshot }
    private var stale: Bool {
        ComplicationProgress.isStale(snapshot, now: entry.date)
    }
    private var idle: Bool { snapshot.isIdle || stale }
    private var fraction: Double {
        idle ? 0 : ComplicationProgress.fraction(snapshot, now: entry.date)
    }
    /// Build 12: no play/pause glyph in any family — the
    /// WaveC logo/waveform mark only; state reads from the
    /// arc/progress and the accessibility label.
    private var glyph: String { "waveform" }

    var body: some View {
        switch family {
        case .accessoryCorner:
            corner
        case .accessoryCircular:
            circular
        case .accessoryRectangular:
            rectangular
        case .accessoryInline:
            Label(idle ? "WaveC" : snapshot.title,
                  systemImage: glyph)
        default:
            corner
        }
    }

    /// Purple matches the right half of the WaveC logo;
    /// paused is muted purple, always-on dimmer still, so
    /// state reads at a glance.
    private static let arcPurple = Color(
        red: 0.62, green: 0.36, blue: 1.0)
    private var arcTint: Color {
        // Always-on: keep the thin arc readable (~70% purple
        // while playing; UX review Dec 25 — 45% vanished at
        // 2.5pt). Logo stays dimmed.
        if dimmed {
            return Self.arcPurple.opacity(
                snapshot.isPlaying && !idle ? 0.85 : 0.6)
        }
        return snapshot.isPlaying && !idle
            ? Self.arcPurple : Self.arcPurple.opacity(0.85)
    }
    private var corner: some View {
        // Logo only; the progress arc is the system-rendered
        // widgetLabel below, curved along the bezel. Fixed
        // frame so nothing jumps between idle/playing/paused.
        WaveCLogoMark(width: 30, height: 15)
            .opacity(dimmed ? 0.65 : 1)
            .frame(width: 36, height: 36)
            .accessibilityLabel(idle ? "WaveC"
                : snapshot.isPlaying ? "WaveC playing"
                : "WaveC paused")
            .widgetLabel {
                if !idle, snapshot.isPlaying,
                   let interval = ComplicationProgress.timerInterval(
                       snapshot, now: entry.date) {
                    ProgressView(timerInterval: interval,
                                 countsDown: false)
                        .tint(arcTint)
                        .scaleEffect(x: 1, y: 0.55)
                } else {
                    ProgressView(value: fraction)
                        .tint(arcTint)
                        .scaleEffect(x: 1, y: 0.55)
                }
            }
    }

    private var circular: some View {
        Gauge(value: fraction) {
            WaveCLogoMark(width: 18, height: 9)
        } currentValueLabel: {
            WaveCLogoMark(width: 22, height: 11)
        }
        .gaugeStyle(.accessoryCircular)
        .tint(Self.arcPurple)
        .opacity(dimmed ? 0.75 : 1)
        .accessibilityLabel(idle ? "WaveC"
            : snapshot.isPlaying ? "WaveC playing"
            : "WaveC paused")
    }

    private var rectangular: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 5) {
                WaveCLogoMark(width: 20, height: 10)
                Text(idle ? "WaveC" : snapshot.title)
                    .font(.headline)
                    .lineLimit(1)
            }
            Text(idle ? "Music · Podcasts" : snapshot.artist)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            // Build 14: thinner bar inside a light capsule
            // outline, matching the corner arc treatment.
            Group {
                if !idle, snapshot.isPlaying,
                   let interval = ComplicationProgress.timerInterval(
                       snapshot, now: entry.date) {
                    ProgressView(timerInterval: interval,
                                 countsDown: false)
                        .tint(Self.arcPurple)
                } else {
                    ProgressView(value: fraction)
                        .tint(Self.arcPurple)
                }
            }
            .scaleEffect(x: 1, y: 0.55)
            .padding(.horizontal, 3)
            .padding(.vertical, 2)
            .background(
                Capsule().stroke(
                    Color.white.opacity(dimmed ? 0.18 : 0.32),
                    lineWidth: 0.8))
        }
        .opacity(dimmed ? 0.8 : 1)
    }
}


/// WaveC logo redrawn as vector capsules (the app-icon mark:
/// seven waveform bars, pink -> purple) so the widget needs
/// no asset catalog and stays crisp at complication size.
struct WaveCLogoMark: View {
    var width: CGFloat = 24
    var height: CGFloat = 12

    private static let fractions: [CGFloat] =
        [0.42, 0.62, 0.82, 1.0, 0.82, 0.62, 0.42]
    private static let colors: [Color] = [
        Color(red: 1.0, green: 0.36, blue: 0.62),
        Color(red: 1.0, green: 0.42, blue: 0.70),
        Color(red: 1.0, green: 0.52, blue: 0.78),
        Color(red: 1.0, green: 0.62, blue: 0.85),
        Color(red: 0.78, green: 0.48, blue: 1.0),
        Color(red: 0.62, green: 0.40, blue: 1.0),
        Color(red: 0.52, green: 0.38, blue: 1.0),
    ]

    var body: some View {
        HStack(spacing: width * 0.065) {
            ForEach(0..<Self.fractions.count, id: \.self) { i in
                Capsule()
                    .fill(Self.colors[i])
                    .frame(width: width * 0.09,
                           height: height * Self.fractions[i])
            }
        }
        .frame(width: width, height: height)
    }
}

@main
struct WaveCWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "WaveCWidget", provider: WaveCProvider()) { entry in
            WaveCWidgetView(entry: entry)
                .containerBackground(.clear, for: .widget)
                // Complication tap: Now Playing when a queue is
                // playing/paused, home when idle. The app re-checks
                // for a real engine queue on open, so a stale
                // snapshot can never land on empty Now Playing.
                .widgetURL(URL(string: entry.snapshot.isIdle
                    ? "wavecwatch://home"
                    : "wavecwatch://nowplaying"))
        }
        .configurationDisplayName("WaveC")
        .description("Now playing with a thin purple progress arc. Tap to open WaveC.")
        .supportedFamilies([
            .accessoryCircular, .accessoryCorner,
            .accessoryRectangular, .accessoryInline,
        ])
    }
}
