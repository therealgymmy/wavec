import Foundation

/// Now-playing snapshot shared app -> widget via App Group.
/// The widget never networks; the app writes this on every state
/// transition (track change, play/pause, seek, speed, stop) and
/// asks WidgetCenter to reload. Between reloads the system
/// animates the corner gauge itself from the timer interval
/// derived here, so progress costs no reload budget.
struct NowPlayingSnapshot: Codable, Equatable {
    var title: String
    var artist: String
    var kind: String        // "music" | "podcast" | "idle"
    var isPlaying: Bool
    var elapsed: Double     // seconds at updatedAt
    var duration: Double    // seconds, 0 = unknown
    var rate: Double        // playback rate (podcast speed)
    var updatedAt: Date

    static let idle = NowPlayingSnapshot(
        title: "WaveC", artist: "", kind: "idle", isPlaying: false,
        elapsed: 0, duration: 0, rate: 1, updatedAt: Date(timeIntervalSince1970: 0))

    var isIdle: Bool { kind == "idle" || duration <= 0 }
}

enum NowPlayingSnapshotStore {
    /// From Info.plist WaveCAppGroup (build setting WAVEC_APP_GROUP in
    /// project.yml, patched by scripts/configure.sh), so the group follows the
    /// household's bundle ID instead of a hardcoded identifier.
    static var appGroup: String {
        if let g = Bundle.main.object(
            forInfoDictionaryKey: "WaveCAppGroup") as? String,
           !g.isEmpty, !g.contains("$(") {
            return g
        }
        // Fallback derived from the bundle ID. Build 18 root
        // cause: WaveCAppGroup was nested inside the widget
        // Info.plist NSExtension dict, so the widget read nil,
        // fell back to a wrong suite, and the complication
        // rendered idle forever (logo + empty circle) while
        // the app wrote the real group. Never fall back to a
        // hardcoded suite again.
        return derivedAppGroup(
            bundleID: Bundle.main.bundleIdentifier ?? "")
    }

    /// group.<container bundle id>: strip .watchkitapp and
    /// .watchkitapp.widget suffixes from app/widget bundle IDs.
    static func derivedAppGroup(bundleID: String) -> String {
        var base = bundleID
        for suffix in [".watchkitapp.widget", ".watchkitapp"] {
            if base.hasSuffix(suffix) {
                base = String(base.dropLast(suffix.count))
                break
            }
        }
        return "group." + base
    }
    static let key = "nowPlayingSnapshot.v1"

    /// Persisted state must never be able to crash launch or the
    /// widget: non-finite/absurd numbers (NaN duration into
    /// Int()/Gauge, infinite rate into timerInterval) reset to
    /// idle. Build 6 hardening after the build-5 launch-crash
    /// report (root cause unproven; see README incident note).
    static func sanitized(_ s: NowPlayingSnapshot) -> NowPlayingSnapshot {
        guard s.elapsed.isFinite, s.duration.isFinite, s.rate.isFinite,
              s.duration >= 0, s.duration <= 7 * 24 * 3600,
              s.elapsed >= 0, s.rate > 0, s.rate <= 4,
              s.title.count <= 500, s.artist.count <= 500
        else { return .idle }
        var out = s
        out.elapsed = min(out.elapsed, max(out.duration, 0))
        return out
    }

    static func save(_ snapshot: NowPlayingSnapshot) {
        guard let defaults = UserDefaults(suiteName: appGroup),
              let data = try? JSONEncoder().encode(sanitized(snapshot))
        else { return }
        defaults.set(data, forKey: key)
    }

    static func load() -> NowPlayingSnapshot {
        guard let defaults = UserDefaults(suiteName: appGroup),
              let data = defaults.data(forKey: key), data.count <= 65_536,
              let snapshot = try? JSONDecoder().decode(
                NowPlayingSnapshot.self, from: data)
        else { return .idle }
        return sanitized(snapshot)
    }
}

/// Progress math for the complication. Pure + unit-tested.
enum ComplicationProgress {
    static func fraction(elapsed: Double, duration: Double) -> Double {
        guard duration > 0, duration.isFinite, elapsed.isFinite else { return 0 }
        return min(max(elapsed / duration, 0), 1)
    }

    /// Elapsed at `now`, advancing at `rate` while playing.
    static func effectiveElapsed(_ s: NowPlayingSnapshot, now: Date) -> Double {
        guard s.duration > 0, s.duration.isFinite, s.elapsed.isFinite,
              s.rate.isFinite else { return 0 }
        var elapsed = s.elapsed
        if s.isPlaying {
            elapsed += now.timeIntervalSince(s.updatedAt) * max(s.rate, 0.1)
        }
        return min(max(elapsed, 0), s.duration)
    }

    static func fraction(_ s: NowPlayingSnapshot, now: Date) -> Double {
        fraction(elapsed: effectiveElapsed(s, now: now), duration: s.duration)
    }

    /// Wall-clock interval for ProgressView(timerInterval:): the
    /// system renders fraction (now-start)/(end-start) and animates
    /// it without timeline reloads. Rate-adjusted so podcast speed
    /// fills the arc in real listening time. Nil when paused/idle
    /// (static fraction instead).
    static func timerInterval(_ s: NowPlayingSnapshot,
                              now: Date) -> ClosedRange<Date>? {
        guard s.isPlaying, s.duration > 0, s.duration.isFinite,
              s.rate.isFinite else { return nil }
        let rate = max(s.rate, 0.1)
        let elapsed = effectiveElapsed(s, now: now)
        let start = now.addingTimeInterval(-elapsed / rate)
        let end = start.addingTimeInterval(s.duration / rate)
        guard end > now else { return nil }
        return start...end
    }

    /// When the current item ends (timeline reload fallback if the
    /// app somehow doesn't publish the next track first).
    static func endDate(_ s: NowPlayingSnapshot, now: Date) -> Date? {
        guard s.isPlaying, s.duration > 0 else { return nil }
        let remaining = s.duration - effectiveElapsed(s, now: now)
        guard remaining > 0 else { return nil }
        return now.addingTimeInterval(remaining / max(s.rate, 0.1))
    }

    /// Build 14: the corner arc is drawn by the widget itself
    /// (outlined, thinner — the owner Dec 26), so the system
    /// no longer animates it from a timer interval. While
    /// playing, precompute timeline entries every ~20s until
    /// the item ends (step grows for very long items so the
    /// entry count stays bounded); paused/idle needs one.
    static func timelineDates(_ s: NowPlayingSnapshot,
                              now: Date) -> [Date] {
        guard let end = endDate(s, now: now) else { return [now] }
        let remaining = end.timeIntervalSince(now)
        let step = max(20.0, remaining / 360.0)
        var dates = [now]
        var t = now.addingTimeInterval(step)
        while t < end {
            dates.append(t)
            t = t.addingTimeInterval(step)
        }
        dates.append(end)
        return dates
    }

    /// Playing snapshot whose end passed long ago with no app
    /// update (app killed mid-track): render idle, not a stuck
    /// full arc claiming playback.
    static func isStale(_ s: NowPlayingSnapshot, now: Date) -> Bool {
        guard s.isPlaying, s.duration > 0 else { return false }
        return effectiveElapsed(s, now: now) >= s.duration
            && now.timeIntervalSince(s.updatedAt) > s.duration / max(s.rate, 0.1) + 5
    }
}
