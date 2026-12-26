import Combine
import CryptoKit
import Foundation
import ImageIO
import UIKit

/// Stable artwork identity. Music uses the backend artwork key;
/// podcasts use their public artwork URL. Signed music URLs are
/// deliberately never an identity: they expire and rotate, while
/// the artwork key does not. Only a SHA-256 of the identity is
/// used as the on-disk file name.
struct ArtworkIdentity: Hashable, Sendable {
    let rawValue: String

    static func music(artworkKey: String?) -> ArtworkIdentity? {
        guard let artworkKey,
              !artworkKey.trimmingCharacters(in: .whitespaces).isEmpty
        else { return nil }
        return ArtworkIdentity(rawValue: "music\u{0}\(artworkKey)")
    }

    static func remote(urlString: String?) -> ArtworkIdentity? {
        guard let urlString,
              !urlString.trimmingCharacters(in: .whitespaces).isEmpty,
              let url = URL(string: urlString),
              url.scheme == "https" || url.scheme == "http"
        else { return nil }
        return ArtworkIdentity(rawValue: "remote\u{0}\(urlString)")
    }

    var fileName: String {
        let digest = SHA256.hash(data: Data(rawValue.utf8))
        return digest.map { String(format: "%02x", $0) }.joined() + ".jpg"
    }
}

struct ArtworkRequest: Hashable, Sendable {
    var identity: ArtworkIdentity
    var url: URL
}

struct ArtworkCacheStats: Equatable, Sendable {
    var count: Int = 0
    var bytes: Int64 = 0
}

/// Persistent 300px artwork thumbnails.
///
/// Lookup order is memory -> disk -> network. Disk files live in
/// Application Support/WaveCWatch/artwork, excluded from backup,
/// and are written atomically as JPEG. A corrupt or partial file
/// is deleted and treated as a miss, never as a launch/view error.
/// The 25 MB cap is enforced LRU by modification time; reads touch
/// old files at most once per day so frequently viewed covers are
/// retained without metadata writes on every render.
@MainActor
final class ArtworkCacheStore: ObservableObject {
    static let shared = ArtworkCacheStore()
    static let capBytes: Int64 = 25_000_000
    static let maxSourceBytes = 12_000_000
    static let maxStoredBytes = 2_000_000

    @Published private(set) var stats = ArtworkCacheStats()

    private let memory = NSCache<NSString, UIImage>()
#if DEBUG
    private var mockStatsSeeded = false
#endif
    private var inFlight: [ArtworkIdentity: (token: UUID, task: Task<UIImage?, Never>)] = [:]
    private let session: URLSession

    init() {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 20
        config.timeoutIntervalForResource = 30
        config.waitsForConnectivity = false
        session = URLSession(configuration: config)
        memory.countLimit = 128
        memory.totalCostLimit = 12_000_000
        Task { await refreshStats() }
    }

    /// Synchronous memory hit so a just-rendered cover does not
    /// flash a placeholder on re-render. Disk/network stay async.
    func memoryImage(_ identity: ArtworkIdentity?) -> UIImage? {
        guard let identity else { return nil }
        return memory.object(forKey: identity.fileName as NSString)
    }

    /// Cheap existence/shape check used to decide what still needs
    /// signing/prefetching. Full decode validation happens in
    /// `image(...)`; a truncated JPEG with valid magic is removed
    /// there and refetched when a URL is available.
    func hasCachedFile(_ identity: ArtworkIdentity) -> Bool {
        let url = fileURL(for: identity)
        let size = Storage.fileSize(url)
        guard size > 4, size <= Self.maxStoredBytes,
              let handle = try? FileHandle(forReadingFrom: url)
        else { return false }
        defer { try? handle.close() }
        guard let magic = try? handle.read(upToCount: 3) else {
            return false
        }
        return magic == Data([0xFF, 0xD8, 0xFF])
    }

    func image(identity: ArtworkIdentity?, url: URL?,
               data: Data? = nil) async -> UIImage? {
        if let data {
            return await Task.detached(priority: .utility) {
                Self.downsample(data: data)
            }.value
        }
        guard let identity else { return nil }
        let memoryKey = identity.fileName as NSString
        if let hit = memory.object(forKey: memoryKey) { return hit }
        if let existing = inFlight[identity] {
            return await existing.task.value
        }

        let task = Task<UIImage?, Never> { [weak self] in
            guard let self else { return nil }
            if let disk = await self.loadFromDisk(identity) {
                self.remember(disk, for: identity)
                return disk
            }
            guard let url,
                  let fetched = await self.fetchAndStore(
                    identity: identity, url: url)
            else { return nil }
            self.remember(fetched, for: identity)
            return fetched
        }
        let token = UUID()
        inFlight[identity] = (token, task)
        let result = await task.value
        if inFlight[identity]?.token == token {
            inFlight.removeValue(forKey: identity)
        }
        return result
    }

    /// Low-priority bounded-concurrency prefetch. Existing valid
    /// files are skipped without decoding the whole cache on every
    /// foreground; corrupt-magic files fall through to `image`.
    @discardableResult
    func prefetch(_ requests: [ArtworkRequest],
                  concurrency: Int = 2) async -> ArtworkCacheStats {
        var seen = Set<ArtworkIdentity>()
        let missing = requests.filter {
            seen.insert($0.identity).inserted && !hasCachedFile($0.identity)
        }
        guard !missing.isEmpty else {
            await refreshStats()
            return stats
        }
        let width = max(1, min(concurrency, 4))
        await withTaskGroup(of: Void.self) { group in
            var iterator = missing.makeIterator()
            for _ in 0..<width {
                guard let request = iterator.next() else { break }
                group.addTask(priority: .utility) { [weak self] in
                    _ = await self?.image(
                        identity: request.identity, url: request.url)
                }
            }
            while await group.next() != nil {
                if Task.isCancelled {
                    group.cancelAll()
                    break
                }
                if let request = iterator.next() {
                    group.addTask(priority: .utility) { [weak self] in
                        _ = await self?.image(
                            identity: request.identity, url: request.url)
                    }
                }
            }
        }
        await refreshStats()
        return stats
    }

    func clear() async {
        for entry in inFlight.values { entry.task.cancel() }
        inFlight.removeAll()
        memory.removeAllObjects()
        let dir = Storage.artworkDir
        await Task.detached(priority: .utility) {
            let fm = FileManager.default
            let names = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
            for name in names {
                try? fm.removeItem(at: dir.appendingPathComponent(name))
            }
        }.value
        stats = ArtworkCacheStats()
    }

#if DEBUG
    /// Screenshot matrix only: Settings artwork row with a
    /// realistic full-library count/size, no disk writes.
    func seedMockStats(count: Int, bytes: Int64) {
        mockStatsSeeded = true
        stats = ArtworkCacheStats(count: count, bytes: bytes)
    }

    /// Offline-proof harness: write a thumbnail through the real
    /// downsample+atomic-store path so a later relaunch with no
    /// network/data must render it from disk by identity alone.
    @discardableResult
    func seedDiskForProof(identity: ArtworkIdentity,
                          data: Data) async -> Bool {
        guard let image = await Task.detached(priority: .utility, operation: {
            Self.downsample(data: data)
        }).value else { return false }
        let destination = fileURL(for: identity)
        let stored = await Task.detached(priority: .utility) {
            Self.store(image: image, to: destination)
        }.value
        if stored { await refreshStats() }
        return stored
    }
#endif

    func refreshStats() async {
#if DEBUG
        if mockStatsSeeded { return }
#endif
        let dir = Storage.artworkDir
        var scanned = await Task.detached(priority: .utility) {
            Self.scanStats(in: dir)
        }.value
        // Enforce cap on launch/refresh too, not only after a
        // network fetch: an over-cap cache inherited from an
        // older build must shrink without waiting for new art.
        if scanned.bytes > Self.capBytes {
            await evictIfNeeded(protecting: "")
            scanned = await Task.detached(priority: .utility) {
                Self.scanStats(in: dir)
            }.value
        }
        stats = scanned
    }

    // MARK: - Disk

    private func fileURL(for identity: ArtworkIdentity) -> URL {
        Storage.artworkDir.appendingPathComponent(identity.fileName)
    }

    private func loadFromDisk(_ identity: ArtworkIdentity) async -> UIImage? {
        let url = fileURL(for: identity)
        return await Task.detached(priority: .utility) {
            let fm = FileManager.default
            guard let attrs = try? fm.attributesOfItem(atPath: url.path),
                  let size = (attrs[.size] as? NSNumber)?.int64Value,
                  size > 4, size <= Int64(Self.maxStoredBytes),
                  let data = try? Data(contentsOf: url),
                  let image = Self.downsample(data: data)
            else {
                // Partial/corrupt/oversized: remove so the next
                // network fetch can replace it atomically.
                if fm.fileExists(atPath: url.path) {
                    try? fm.removeItem(at: url)
                }
                return nil
            }
            // LRU touch, throttled to once per day per file.
            if let modified = attrs[.modificationDate] as? Date,
               Date().timeIntervalSince(modified) > 86_400 {
                try? fm.setAttributes(
                    [.modificationDate: Date()], ofItemAtPath: url.path)
            }
            return image
        }.value
    }

    private func fetchAndStore(
        identity: ArtworkIdentity, url: URL
    ) async -> UIImage? {
        guard url.scheme == "https" || url.scheme == "http" else {
            return nil
        }
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 20
        request.setValue("WaveCWatch/1.0", forHTTPHeaderField: "User-Agent")
        guard let (data, response) = try? await session.data(for: request),
              data.count <= Self.maxSourceBytes,
              (response as? HTTPURLResponse)?.statusCode == 200,
              let image = await Task.detached(priority: .utility, operation: {
                  Self.downsample(data: data)
              }).value
        else { return nil }

        let destination = fileURL(for: identity)
        let stored = await Task.detached(priority: .utility) {
            Self.store(image: image, to: destination)
        }.value
        if stored {
            await evictIfNeeded(protecting: identity.fileName)
            await refreshStats()
        }
        return image
    }

    private func remember(_ image: UIImage, for identity: ArtworkIdentity) {
        let cost = max(1, Int(image.size.width * image.size.height * 4))
        memory.setObject(
            image, forKey: identity.fileName as NSString, cost: cost)
    }

    private func evictIfNeeded(protecting protectedName: String) async {
        let dir = Storage.artworkDir
        await Task.detached(priority: .utility) {
            let fm = FileManager.default
            let names = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
            let files: [ArtworkCacheFileInfo] = names.compactMap { name in
                guard name.hasSuffix(".jpg") else { return nil }
                let url = dir.appendingPathComponent(name)
                guard let attrs = try? fm.attributesOfItem(atPath: url.path),
                      let size = (attrs[.size] as? NSNumber)?.int64Value
                else { return nil }
                return ArtworkCacheFileInfo(
                    name: name, bytes: size,
                    modifiedAt: attrs[.modificationDate] as? Date
                        ?? .distantPast)
            }
            for name in ArtworkCacheLogic.evictions(
                files: files, capBytes: Self.capBytes,
                protectedName: protectedName) {
                try? fm.removeItem(at: dir.appendingPathComponent(name))
            }
        }.value
    }

    private nonisolated static func scanStats(in dir: URL) -> ArtworkCacheStats {
        let fm = FileManager.default
        let names = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
        var count = 0
        var bytes: Int64 = 0
        for name in names where name.hasSuffix(".jpg") {
            let size = Storage.fileSize(dir.appendingPathComponent(name))
            if size > 0 {
                count += 1
                bytes += size
            }
        }
        return ArtworkCacheStats(count: count, bytes: bytes)
    }

    private nonisolated static func store(image: UIImage, to url: URL) -> Bool {
        Storage.ensureDirectories()
        var jpeg = image.jpegData(compressionQuality: 0.82)
        if let data = jpeg, data.count > 750_000 {
            jpeg = image.jpegData(compressionQuality: 0.62)
        }
        guard let jpeg, jpeg.count <= maxStoredBytes else { return false }
        do {
            try jpeg.write(to: url, options: .atomic)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var mutable = url
            try? mutable.setResourceValues(values)
            return true
        } catch {
            return false
        }
    }

    nonisolated static func downsample(
        data: Data, maxPixel: Int = 300
    ) -> UIImage? {
        let options = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, options)
        else { return nil }
        let thumbOptions = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
            kCGImageSourceShouldCacheImmediately: true,
        ] as CFDictionary
        guard let cg = CGImageSourceCreateThumbnailAtIndex(
            source, 0, thumbOptions) else { return nil }
        return UIImage(cgImage: cg)
    }
}
