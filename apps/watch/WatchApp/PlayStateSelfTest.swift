#if DEBUG
import Foundation

/// DEBUG-only real-AVPlayer play/pause sequence proof (build 5,
/// the owner Dec 25: icon stuck on play after pause/resume).
/// Launch: --playstate-selftest
/// Plays a locally generated WAV through the REAL engine/player
/// (no mock seed, playerStatusSuppressed stays false), then:
/// play -> pause -> resume -> rapid pause/resume (stale status
/// race) -> external player.pause() -> resume -> short track to
/// end -> resume-at-end replay -> unplayable URL (must not stick
/// on pause icon). Each stage appends one line to
/// Documents/playstate-selftest.log + NSLog for the Mac harness.
/// In-memory/tmp only; excluded from Release.
enum PlayStateSelfTest {
    static var isEnabled: Bool {
        ProcessInfo.processInfo.arguments.contains("--playstate-selftest")
    }

    @MainActor
    static func run(state: AppState) async {
        let engine = state.engine
        let logUrl = FileManager.default.urls(
            for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("playstate-selftest.log")
        try? FileManager.default.removeItem(at: logUrl)
        log("START \(engine.debugStateLine())")
        guard let tone = makeToneWav(seconds: 30),
              let short = makeToneWav(seconds: 3, name: "short")
        else { log("FAIL wav generation"); return }
        func entry(_ id: String, _ title: String, _ url: URL,
                   _ dur: Double, local: Bool = true) -> AudioEngine.Entry {
            AudioEngine.Entry(
                id: id, title: title, subtitle: "SelfTest",
                album: "PlayState", durationSec: dur, url: url,
                isLocal: local, artworkUrl: nil,
                artworkData: MockSeed.musicArtworkData)
        }
        // 1. Real local playback.
        engine.playMusic(
            entries: [entry("st-tone", "SelfTest Tone", tone, 30)],
            startIndex: 0)
        await sleep(2.5)
        log("A playing \(engine.debugStateLine())")
        // 2. Pause: icon must flip to play.
        engine.togglePlayPause()
        await sleep(1.2)
        log("B paused \(engine.debugStateLine())")
        // Hold paused so the harness screenshot lands inside the
        // paused window (build-5 review: shot raced the toggle
        // and showed the pre-pause glyph).
        await sleep(2.5)
        // 3. Resume: icon must flip back to pause.
        engine.togglePlayPause()
        await sleep(2.0)
        log("C resumed \(engine.debugStateLine())")
        await sleep(1.5)
        // 4. Rapid pause/resume: stale .paused status events must
        // not clobber the fresh resume.
        engine.togglePlayPause()
        await sleep(0.15)
        engine.togglePlayPause()
        await sleep(2.0)
        log("D rapid-resume \(engine.debugStateLine())")
        // 5. External pause (system/AirPods): icon to play.
        engine.debugExternalPause()
        await sleep(1.2)
        log("E external-pause \(engine.debugStateLine())")
        // 6. Resume after external pause: icon to pause.
        engine.togglePlayPause()
        await sleep(2.0)
        log("F resume-after-external \(engine.debugStateLine())")
        // 7. Short track plays to end: icon to play, then
        // resume-at-end replays from top (icon pause, pos small).
        engine.playMusic(
            entries: [entry("st-short", "SelfTest Short", short, 3)],
            startIndex: 0)
        await sleep(4.5)
        log("G ended \(engine.debugStateLine())")
        engine.togglePlayPause()
        await sleep(1.5)
        log("H replay-at-end \(engine.debugStateLine())")
        // 8. Unplayable URL: must settle on play icon, never stick
        // claiming pause while silent.
        engine.playMusic(
            entries: [entry("st-bad", "SelfTest Bad URL",
                            URL(string: "https://127.0.0.1:9/x.mp3")!,
                            30, local: false)],
            startIndex: 0)
        await sleep(14)
        log("I bad-url \(engine.debugStateLine())")
        log("DONE")
    }

    private static func sleep(_ seconds: Double) async {
        try? await Task.sleep(
            nanoseconds: UInt64(seconds * 1_000_000_000))
    }

    private static func log(_ line: String) {
        NSLog("PLAYSTATE %@", line)
        let stamp = String(format: "%.3f", Date().timeIntervalSince1970)
        let text = "\(stamp) \(line)\n"
        let url = FileManager.default.urls(
            for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("playstate-selftest.log")
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(Data(text.utf8))
            try? handle.close()
        } else {
            try? Data(text.utf8).write(to: url)
        }
    }

    /// 16 kHz mono 16-bit PCM sine WAV in tmp.
    private static func makeToneWav(seconds: Double,
                                    name: String = "tone") -> URL? {
        let sampleRate = 16_000
        let frames = Int(seconds * Double(sampleRate))
        var data = Data()
        func append32(_ v: UInt32) {
            withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) }
        }
        func append16(_ v: UInt16) {
            withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) }
        }
        let byteCount = frames * 2
        data.append(Data("RIFF".utf8)); append32(UInt32(36 + byteCount))
        data.append(Data("WAVEfmt ".utf8)); append32(16); append16(1)
        append16(1); append32(UInt32(sampleRate))
        append32(UInt32(sampleRate * 2)); append16(2); append16(16)
        data.append(Data("data".utf8)); append32(UInt32(byteCount))
        for i in 0..<frames {
            let t = Double(i) / Double(sampleRate)
            let sample = Int16(8_000 * sin(2 * Double.pi * 440 * t))
            append16(UInt16(bitPattern: sample))
        }
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("playstate-\(name).wav")
        do { try data.write(to: url); return url } catch { return nil }
    }
}
#endif
