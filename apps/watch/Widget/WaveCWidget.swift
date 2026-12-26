import SwiftUI
import WidgetKit

/// WaveC complication. Corner family is the hero (the owner Dec 25):
/// logo only inside a purple progress arc — no title (build 9),
/// no play/pause badge (build 12). Build 14 (the owner Dec 26):
/// the arc gets a light border/outline and the purple bar
/// itself is thinner. A system-rendered widgetLabel arc cannot
/// be outlined (WidgetKit picks a single label view and styles
/// it itself), so the corner arc is drawn here: an outlined
/// track ring with the thinner purple fill centered in it,
/// logo inside. While playing the provider precomputes ~20s
/// timeline entries so the arc still advances between the
/// app's transition reloads (track change / play / pause /
/// seek / speed / stop). Playing vs paused reads from the arc
/// only (advancing bright purple vs static muted purple);
/// idle is logo + empty outlined track. Tap opens the app
/// (no fake interactive resume). Real face is final proof.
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
        // Build 14: self-drawn arc advances via precomputed
        // ~20s entries while playing, then wake just after the
        // end as a fallback (the app normally reloads us on
        // track change first). Paused/idle: single entry,
        // never — the app reloads on the next transition.
        let dates = ComplicationProgress.timelineDates(
            snapshot, now: now)
        let entries = dates.map {
            WaveCEntry(date: $0, snapshot: snapshot)
        }
        if let end = ComplicationProgress.endDate(snapshot, now: now) {
            completion(Timeline(
                entries: entries,
                policy: .after(end.addingTimeInterval(2))))
        } else {
            completion(Timeline(entries: entries, policy: .never))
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
                snapshot.isPlaying && !idle ? 0.7 : 0.45)
        }
        return snapshot.isPlaying && !idle
            ? Self.arcPurple : Self.arcPurple.opacity(0.55)
    }
    /// Build 14 outline: light border ring the thinner purple
    /// bar sits centered inside — reads as an outline of the
    /// bar, not a second thick ring (3.4pt track, 1.7pt bar,
    /// ~0.85pt of border showing on each side).
    private var arcBorder: Color {
        Color.white.opacity(dimmed ? 0.22 : 0.38)
    }
    private var arcTrack: Color {
        Color.white.opacity(dimmed ? 0.10 : 0.16)
    }

    private var corner: some View {
        // Build 12: logo only, no badge, no title. Build 14:
        // self-drawn outlined arc ring around the logo
        // (system widgetLabel arcs cannot be outlined);
        // logo 25x12.5 inside the 40pt ring so bar and logo
        // never touch, fixed frame so nothing jumps between
        // idle/playing/paused.
        ZStack {
            Circle()
                .stroke(arcTrack, lineWidth: 3.4)
            Circle()
                .stroke(arcBorder, lineWidth: 3.4)
                .mask {
                    Circle()
                        .trim(from: 0, to: max(fraction, 0.001))
                        .stroke(style: StrokeStyle(
                            lineWidth: 4.2, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                }
                .opacity(fraction > 0 ? 1 : 0)
            if fraction > 0 {
                Circle()
                    .trim(from: 0, to: fraction)
                    .stroke(arcTint, style: StrokeStyle(
                        lineWidth: 1.7, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            WaveCLogoMark(width: 25, height: 12.5)
                .opacity(dimmed ? 0.65 : 1)
        }
        .frame(width: 40, height: 40)
        .accessibilityLabel(idle ? "WaveC"
            : snapshot.isPlaying ? "WaveC playing"
            : "WaveC paused")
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
