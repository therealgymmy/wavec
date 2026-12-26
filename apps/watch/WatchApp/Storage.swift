import Foundation

/// On-watch file layout (Application Support, excluded from backup —
/// everything here is re-downloadable):
///   WaveCWatch/library-cache.json   metadata only, no signed URLs
///   WaveCWatch/podcast-local.json   local podcast state + sync meta
///   WaveCWatch/music/<trackId>.<ext>
///   WaveCWatch/episodes/<episodeId>.<ext>
///   WaveCWatch/artwork/<sha256>.jpg  300px thumbnails, stable-id keyed
///   WaveCWatch/resume/<id>.resume   URLSession resume data
enum Storage {
    static let musicBudgetBytes: Int64 = 900_000_000   // library ≈310–420 MB
    static let episodeBudgetBytes: Int64 = 1_200_000_000

    static var root: URL {
        let base = FileManager.default.urls(
            for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("WaveCWatch", isDirectory: true)
    }
    static var musicDir: URL { root.appendingPathComponent("music", isDirectory: true) }
    static var episodeDir: URL { root.appendingPathComponent("episodes", isDirectory: true) }
    static var resumeDir: URL { root.appendingPathComponent("resume", isDirectory: true) }
    static var artworkDir: URL { root.appendingPathComponent("artwork", isDirectory: true) }
    static var libraryCacheFile: URL { root.appendingPathComponent("library-cache.json") }
    static var podcastLocalFile: URL { root.appendingPathComponent("podcast-local.json") }

    static func ensureDirectories() {
        for dir in [root, musicDir, episodeDir, resumeDir, artworkDir] {
            try? FileManager.default.createDirectory(
                at: dir, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var mutable = dir
            try? mutable.setResourceValues(values)
        }
    }

    /// Filesystem-safe file name from an id + extension hint.
    static func safeFileName(id: String, extHint: String) -> String {
        let ext = extHint.lowercased().filter { $0.isLetter || $0.isNumber }
        let base = id.map { ch -> Character in
            (ch.isLetter || ch.isNumber || ch == "-" || ch == "_") ? ch : "-"
        }
        let trimmed = String(base).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return (trimmed.isEmpty ? "item" : trimmed) + "." + (ext.isEmpty ? "mp3" : ext)
    }

    static func musicFile(track: Track) -> URL {
        musicDir.appendingPathComponent(safeFileName(
            id: track.id, extHint: (track.key as NSString).pathExtension))
    }

    static func episodeFile(episodeId: String, audioUrl: String) -> URL {
        let ext = URL(string: audioUrl)?.pathExtension ?? "mp3"
        return episodeDir.appendingPathComponent(
            safeFileName(id: episodeId, extHint: ext))
    }

    static func fileExists(_ url: URL) -> Bool {
        FileManager.default.fileExists(atPath: url.path)
    }

    static func fileSize(_ url: URL) -> Int64 {
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attrs?[.size] as? NSNumber)?.int64Value ?? 0
    }

    static func directoryBytes(_ dir: URL) -> Int64 {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: dir.path)
        else { return 0 }
        return names.reduce(Int64(0)) {
            $0 + fileSize(dir.appendingPathComponent($1))
        }
    }

    static func writeJSON<T: Encodable>(_ value: T, to url: URL) {
        ensureDirectories()
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(value) else { return }
        // Atomic write: a kill mid-write must not corrupt the cache.
        let tmp = url.appendingPathExtension("tmp")
        try? data.write(to: tmp, options: .atomic)
        _ = try? FileManager.default.replaceItemAt(url, withItemAt: tmp)
    }

    static func readJSON<T: Decodable>(_ type: T.Type, from url: URL) -> T? {
        // Corrupt/runaway state files must not OOM launch.
        if let size = (try? FileManager.default.attributesOfItem(
            atPath: url.path))?[.size] as? Int, size > 25_000_000 {
            return nil
        }
        guard let data = try? Data(contentsOf: url) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(type, from: data)
    }
}
