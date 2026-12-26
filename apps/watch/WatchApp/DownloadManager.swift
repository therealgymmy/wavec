import Foundation

/// Background downloads, build 3 design (the owner approved Dec 25):
///
/// Two background sessions:
/// - urgent `<bundle-id>.downloads` (non-discretionary):
///   first/initial library sync, any sync with >3 tracks missing,
///   ALL manual track/episode downloads, and Download now. This
///   identifier is build 2's only session, kept deliberately so
///   in-flight build-2 tasks reattach here on upgrade instead of
///   being orphaned; their low task priority is bumped on reattach.
///   Already-downloaded files, pairing and cache are untouched.
/// - topup `<bundle-id>.downloads.topup` (discretionary):
///   small auto-cache top-ups (<=3 new tracks) that can wait for a
///   charger/Wi-Fi window. Download now / an urgent sync promotes
///   queued top-up jobs into the urgent session (cancel with resume
///   data, re-enqueue with a fresh signed URL).
///
/// Build 2 put a whole-library initial sync on one discretionary
/// session: the system deferred it indefinitely, signed URLs (12 h
/// TTL) expired before tasks ran, and Settings showed no progress.
/// Non-discretionary is still system-managed — charger/Wi-Fi is
/// fastest — but tasks start promptly instead of waiting for an
/// ideal window. Cellular is allowed on both sessions (the owner is
/// cellular-first; the system still prefers Wi-Fi when available),
/// so a first sync off Wi-Fi can use hundreds of MB of cellular data;
/// Download now / auto-cache classification is the control.
///
/// Robustness: delegate callbacks parse `taskDescription` directly
/// and never discard a finished file for missing in-memory
/// bookkeeping (finish-before-reattach after a relaunch); reattach
/// runs at init on both sessions; enqueue dedupes against known
/// job ids; finalize is idempotent. Signed URLs are used to create
/// tasks and then forgotten — descriptions carry only ids/sizes.
@MainActor
final class DownloadManager: NSObject, ObservableObject {
    enum Kind: String { case music, episode }

    struct Job: Equatable {
        var kind: Kind
        var id: String        // trackId or episodeId
        var fileName: String
        var expectedBytes: Int64 = 0

        var descriptor: DownloadJobDescriptor {
            DownloadJobDescriptor(kind: kind.rawValue, id: id,
                                  fileName: fileName,
                                  expectedBytes: expectedBytes)
        }
        init(kind: Kind, id: String, fileName: String,
             expectedBytes: Int64 = 0) {
            self.kind = kind
            self.id = id
            self.fileName = fileName
            self.expectedBytes = expectedBytes
        }
        init?(descriptor: DownloadJobDescriptor) {
            guard let kind = Kind(rawValue: descriptor.kind) else { return nil }
            self.init(kind: kind, id: descriptor.id,
                      fileName: descriptor.fileName,
                      expectedBytes: descriptor.expectedBytes)
        }
    }

    /// Telemetry/lifecycle events for AppState (keeps this class
    /// decoupled from Telemetry). Snapshots are music-library
    /// aggregates; counts/bytes only, no titles or ids in props.
    enum Event {
        case progress(DownloadProgressSnapshot, flush: Bool)
        case completed(Job, DownloadProgressSnapshot)
        case failed(Job, code: Int, DownloadProgressSnapshot)
    }
    var onEvent: ((Event) -> Void)?
    /// Music 401/403 (signed URL expired): AppState re-signs that
    /// track and re-enqueues urgent with bounded backoff.
    var onAuthFailure: ((Job) -> Void)?

    nonisolated static var urgentSessionId: String {
        (Bundle.main.bundleIdentifier ?? "wavecwatch") + ".downloads"
    }
    nonisolated static var topupSessionId: String { urgentSessionId + ".topup" }

    @Published private(set) var downloadedTrackIds: Set<String> = []
    @Published private(set) var downloadedEpisodeIds: Set<String> = []
    /// All in-flight jobs (queued + transferring), id -> 0...1.
    /// Per-track/episode rows read this; Settings uses the
    /// active/queued split below.
    @Published private(set) var activeJobs: [String: Double] = [:]
    @Published private(set) var musicBytes: Int64 = 0
    @Published private(set) var episodeBytes: Int64 = 0
    @Published var lastError: String?

    // Music-sync aggregates for Settings + telemetry.
    @Published private(set) var libraryTotalCount = 0
    @Published private(set) var libraryTotalBytes: Int64 = 0
    @Published private(set) var downloadedLibraryCount = 0
    @Published private(set) var downloadedLibraryBytes: Int64 = 0
    @Published private(set) var inFlightBytes: Int64 = 0
    @Published private(set) var activeMusicCount = 0
    @Published private(set) var queuedMusicCount = 0

    /// Music jobs on the urgent session (queued or transferring).
    /// Artwork prefetch sequencing reads this + activeMusicCount
    /// so thumbnails never compete with an urgent library sync.
    var urgentMusicJobCount: Int {
        jobKindById.filter {
            $0.value == .music && jobIsUrgentById[$0.key] == true
        }.count
    }

    var missingCount: Int {
        max(0, libraryTotalCount - downloadedLibraryCount)
    }
    var snapshot: DownloadProgressSnapshot {
        DownloadSyncLogic.snapshot(
            downloadedCount: downloadedLibraryCount,
            totalCount: libraryTotalCount,
            downloadedBytes: downloadedLibraryBytes,
            totalBytes: libraryTotalBytes,
            inFlightBytes: inFlightBytes,
            activeCount: activeMusicCount,
            queuedCount: queuedMusicCount)
    }
    var syncState: DownloadSyncState {
        DownloadSyncLogic.syncState(
            totalCount: libraryTotalCount,
            downloadedCount: downloadedLibraryCount,
            activeCount: activeMusicCount,
            queuedCount: queuedMusicCount,
            hasError: lastError != nil)
    }

    private var urgentSession: URLSession!
    private var topupSession: URLSession!
    private var backgroundCompletion: (() -> Void)?
    private var reattachTask: Task<Void, Never>?
    private var mockSeeded = false

    // In-flight bookkeeping, keyed by job id. `knownJobIds` for
    // dedupe is jobKindById's keys — populated by enqueue AND by
    // reattach/adoption, so a second enqueue for a task the system
    // already holds is a no-op.
    private var jobKindById: [String: Kind] = [:]
    private var jobIsUrgentById: [String: Bool] = [:]
    private var jobIsActiveById: [String: Bool] = [:] // bytes moving
    private var inFlightBytesById: [String: Int64] = [:]
    private var lastPublishedBytesById: [String: Int64] = [:]
    private var expectedBytesById: [String: Int64] = [:]
    private var taskKeyByJobId: [String: String] = [:]
    private var promotingIds: Set<String> = []
    private var userCancelledIds: Set<String> = []
    /// Music resume data embeds the original signed URL, so it is
    /// only reused when this app session produced it (generic
    /// interruption / top-up promotion) — never after a relaunch or
    /// a 401, where the embedded URL may be expired. Episodes use
    /// stable RSS URLs and always resume.
    private var resumeEligibleIds: Set<String> = []
    private var libraryFiles: [String: String] = [:] // trackId -> fileName
    private var lastErrorJobId: String?
    private var lastProgressPercent: Int?
    private var lastProgressEmitAt: Date?

    override init() {
        super.init()
#if DEBUG
        if MockSeed.isEnabled {
            // Screenshot seed: no sessions (creating one could resume
            // real simulator tasks), no disk scan, no network.
            // seedMockSync supplies the published state.
            mockSeeded = true
            return
        }
#endif
        urgentSession = Self.makeSession(
            identifier: Self.urgentSessionId, discretionary: false, delegate: self)
        topupSession = Self.makeSession(
            identifier: Self.topupSessionId, discretionary: true, delegate: self)
        // Totals from the cached library so Settings/telemetry are
        // correct even on a background relaunch before refresh.
        if let cached = Storage.readJSON(
            CachedLibrary.self, from: Storage.libraryCacheFile) {
            setLibrary(tracks: cached.tracks)
        } else {
            rescan()
        }
        reattachTask = Task { [weak self] in await self?.reattach() }
    }

    private static func makeSession(identifier: String,
                                    discretionary: Bool,
                                    delegate: DownloadManager) -> URLSession {
        let config = URLSessionConfiguration.background(
            withIdentifier: identifier)
        config.isDiscretionary = discretionary
        config.sessionSendsLaunchEvents = true
        config.allowsCellularAccess = true
        config.allowsExpensiveNetworkAccess = true
        // Respect Low Data Mode for deferrable top-ups only.
        config.allowsConstrainedNetworkAccess = !discretionary
        // Queue inside the session until connectivity exists rather
        // than failing every job offline; Settings shows "waiting".
        config.waitsForConnectivity = true
        config.httpMaximumConnectionsPerHost = discretionary ? 2 : 3
        config.timeoutIntervalForResource = 7 * 24 * 3600
        return URLSession(configuration: config, delegate: delegate,
                          delegateQueue: nil)
    }

    /// Wait for init reattach so enqueue decisions see system-held
    /// tasks (dedupe + promotion) instead of racing them.
    func awaitReattach() async {
        await reattachTask?.value
    }

    // MARK: - Library totals / inventory

    /// AppState supplies the watch-playable library; totals and
    /// per-track expected bytes drive progress + percent.
    func setLibrary(tracks: [Track]) {
        let playable = tracks.filter(\.isWatchPlayable)
        libraryFiles = Dictionary(
            playable.map {
                ($0.id, Storage.musicFile(track: $0).lastPathComponent)
            },
            uniquingKeysWith: { first, _ in first })
        libraryTotalCount = playable.count
        libraryTotalBytes = playable.reduce(Int64(0)) {
            $0 + max(0, $1.sizeBytes ?? 0)
        }
        for track in playable {
            if let size = track.sizeBytes, size > 0 {
                expectedBytesById[track.id] = size
            }
        }
        rescan()
    }

    func rescan() {
        guard !mockSeeded else { return }
        Storage.ensureDirectories()
        downloadedTrackIds = Set(fileIds(in: Storage.musicDir))
        downloadedEpisodeIds = Set(fileIds(in: Storage.episodeDir))
        musicBytes = Storage.directoryBytes(Storage.musicDir)
        episodeBytes = Storage.directoryBytes(Storage.episodeDir)
        if libraryFiles.isEmpty {
            downloadedLibraryCount = downloadedTrackIds.count
            downloadedLibraryBytes = musicBytes
        } else {
            var count = 0
            var bytes: Int64 = 0
            for (id, fileName) in libraryFiles
            where downloadedTrackIds.contains(id) {
                count += 1
                bytes += Storage.fileSize(
                    Storage.musicDir.appendingPathComponent(fileName))
            }
            downloadedLibraryCount = count
            downloadedLibraryBytes = bytes
        }
    }

    private func fileIds(in dir: URL) -> [String] {
        guard let names = try? FileManager.default
            .contentsOfDirectory(atPath: dir.path) else { return [] }
        return names
            .filter { !$0.hasSuffix(".tmp") && !$0.hasSuffix(".resume") }
            .map { ($0 as NSString).deletingPathExtension }
    }

    func isDownloaded(track: Track) -> Bool {
        if mockSeeded { return downloadedTrackIds.contains(track.id) }
        return Storage.fileExists(Storage.musicFile(track: track))
    }

    func localUrl(track: Track) -> URL? {
        let url = Storage.musicFile(track: track)
        return Storage.fileExists(url) ? url : nil
    }

    func localUrl(episode: Episode) -> URL? {
        let url = Storage.episodeFile(
            episodeId: episode.id, audioUrl: episode.audioUrl)
        return Storage.fileExists(url) ? url : nil
    }

    // MARK: - Enqueue

    /// Auto-cache missing library tracks in playlist order within
    /// budget. `urgent` is AppState's classification (initial/large
    /// sync or Download now vs small discretionary top-up).
    /// `signedUrlForKey` resolves fresh signed URLs (batch re-sign
    /// is the caller's job). Returns count actually enqueued
    /// (already-known jobs dedupe to 0).
    @discardableResult
    func autoCacheLibrary(tracks: [Track], orderedIds: [String],
                          signedUrlForKey: (String) -> URL?,
                          urgent: Bool) -> Int {
        setLibrary(tracks: tracks)
        let byId = Dictionary(tracks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let sizes = Dictionary(
            tracks.compactMap { t in t.sizeBytes.map { (t.id, $0) } },
            uniquingKeysWith: { first, _ in first })
        let plan = CachePolicy.downloadPlan(
            orderedTrackIds: orderedIds, sizes: sizes,
            alreadyDownloaded: downloadedTrackIds,
            currentBytes: musicBytes,
            budgetBytes: Storage.musicBudgetBytes)
        var enqueued = 0
        for id in plan.toDownload {
            guard let track = byId[id], track.isWatchPlayable,
                  let url = signedUrlForKey(track.key) else { continue }
            let job = Job(
                kind: .music, id: id,
                fileName: Storage.musicFile(track: track).lastPathComponent,
                expectedBytes: track.sizeBytes ?? 0)
            if enqueue(job: job, url: url, urgent: urgent,
                       useResume: resumeEligibleIds.contains(id)) {
                enqueued += 1
            }
        }
        if !plan.skippedOverBudget.isEmpty {
            setError("\(plan.skippedOverBudget.count) tracks skipped — music cache budget full.",
                     jobId: nil)
        }
        return enqueued
    }

    /// Manual episode download: always urgent.
    func downloadEpisode(_ episode: Episode) {
        guard let url = URL(string: episode.audioUrl),
              url.scheme == "https" else {
            setError("Episode audio is not HTTPS; not downloading.",
                     jobId: episode.id)
            return
        }
        enqueue(job: Job(kind: .episode, id: episode.id,
                         fileName: Storage.episodeFile(
                            episodeId: episode.id,
                            audioUrl: episode.audioUrl).lastPathComponent),
                url: url, urgent: true, useResume: true)
    }

    /// Manual track download / 401 re-sign retry: always urgent.
    /// `ignoreResume` after a 401 so the retry cannot resurrect the
    /// expired signed URL embedded in old resume data.
    func downloadTrack(_ track: Track, signedUrl: URL,
                       ignoreResume: Bool = false) {
        if ignoreResume {
            resumeEligibleIds.remove(track.id)
            try? FileManager.default.removeItem(
                at: Storage.resumeDir
                    .appendingPathComponent(track.id + ".resume"))
        }
        enqueue(job: Job(kind: .music, id: track.id,
                         fileName: Storage.musicFile(track: track).lastPathComponent,
                         expectedBytes: track.sizeBytes ?? 0),
                url: signedUrl, urgent: true,
                useResume: !ignoreResume
                    && resumeEligibleIds.contains(track.id))
    }

    @discardableResult
    private func enqueue(job: Job, url: URL, urgent: Bool,
                         useResume: Bool) -> Bool {
        guard !mockSeeded, jobKindById[job.id] == nil else { return false }
        let session = urgent ? urgentSession : topupSession
        guard let session else { return false }
        if lastErrorJobId == job.id { clearError() } // new attempt
        let resumeFile = Storage.resumeDir
            .appendingPathComponent(job.id + ".resume")
        let task: URLSessionDownloadTask
        if useResume,
           let resumeData = try? Data(contentsOf: resumeFile),
           !resumeData.isEmpty {
            task = session.downloadTask(withResumeData: resumeData)
        } else {
            task = session.downloadTask(with: url)
        }
        task.taskDescription = job.descriptor.taskDescription
        task.priority = urgent
            ? URLSessionTask.defaultPriority : URLSessionTask.lowPriority
        register(job: job, urgent: urgent, isActive: false,
                 inFlight: 0, fraction: 0,
                 taskKey: Self.taskKey(session: session, task: task))
        task.resume()
        return true
    }

    private func register(job: Job, urgent: Bool, isActive: Bool,
                          inFlight: Int64, fraction: Double,
                          taskKey: String?) {
        jobKindById[job.id] = job.kind
        jobIsUrgentById[job.id] = urgent
        jobIsActiveById[job.id] = isActive
        inFlightBytesById[job.id] = inFlight
        lastPublishedBytesById[job.id] = inFlight
        if job.expectedBytes > 0 {
            expectedBytesById[job.id] = job.expectedBytes
        }
        if let taskKey { taskKeyByJobId[job.id] = taskKey }
        activeJobs[job.id] = min(1, max(0, fraction))
        recomputeCounts()
    }

    private func clearBookkeeping(id: String) {
        jobKindById.removeValue(forKey: id)
        jobIsUrgentById.removeValue(forKey: id)
        jobIsActiveById.removeValue(forKey: id)
        inFlightBytesById.removeValue(forKey: id)
        lastPublishedBytesById.removeValue(forKey: id)
        taskKeyByJobId.removeValue(forKey: id)
        activeJobs.removeValue(forKey: id)
        recomputeCounts()
    }

    private func recomputeCounts() {
        var active = 0, queued = 0
        var bytes: Int64 = 0
        for (id, kind) in jobKindById where kind == .music {
            if jobIsActiveById[id] == true { active += 1 } else { queued += 1 }
            bytes += inFlightBytesById[id] ?? 0
        }
        activeMusicCount = active
        queuedMusicCount = queued
        inFlightBytes = bytes
    }

    /// Promote queued discretionary music jobs into the urgent
    /// session: cancel with resume data (kept eligible for the
    /// immediate re-enqueue), clear bookkeeping, let the caller's
    /// urgent ensureAutoCache re-enqueue with fresh signed URLs.
    /// Returns how many jobs were promoted out of top-up.
    @discardableResult
    func cancelTopupMusicJobs(onlyId: String? = nil) async -> Int {
        guard !mockSeeded, let topupSession else { return 0 }
        let tasks = await Self.allTasks(in: topupSession)
        var promoted = 0
        for task in tasks {
            guard let download = task as? URLSessionDownloadTask,
                  let descriptor = DownloadJobDescriptor.parse(
                    task.taskDescription),
                  descriptor.kind == Kind.music.rawValue,
                  onlyId == nil || descriptor.id == onlyId,
                  jobIsUrgentById[descriptor.id] == false
            else { continue }
            promotingIds.insert(descriptor.id)
            let resumeData = await Self.cancelProducingResumeData(download)
            if let resumeData, !resumeData.isEmpty {
                try? resumeData.write(to: Storage.resumeDir
                    .appendingPathComponent(descriptor.id + ".resume"))
                resumeEligibleIds.insert(descriptor.id)
            }
            clearBookkeeping(id: descriptor.id)
            promoted += 1
        }
        return promoted
    }

    func cancel(id: String) {
        guard !mockSeeded else { return }
        userCancelledIds.insert(id)
        resumeEligibleIds.insert(id)
        // Bookkeeping clears in didComplete (cancelled error), so a
        // fast re-download can't be clobbered by the old task's
        // callback. If no task exists anymore, clear here instead.
        Task { [weak self] in
            guard let self else { return }
            var found = false
            for session in [self.urgentSession, self.topupSession]
                .compactMap({ $0 }) {
                for task in await Self.allTasks(in: session)
                where DownloadJobDescriptor.parse(
                    task.taskDescription)?.id == id {
                    found = true
                    (task as? URLSessionDownloadTask)?
                        .cancel(byProducingResumeData: { data in
                            if let data, !data.isEmpty {
                                try? data.write(to: Storage.resumeDir
                                    .appendingPathComponent(id + ".resume"))
                            }
                        })
                }
            }
            if !found {
                self.userCancelledIds.remove(id)
                self.clearBookkeeping(id: id)
            }
        }
    }

    func deleteTrack(_ track: Track) {
        try? FileManager.default.removeItem(at: Storage.musicFile(track: track))
        rescan()
    }

    func deleteEpisode(id: String, audioUrl: String) {
        try? FileManager.default.removeItem(
            at: Storage.episodeFile(episodeId: id, audioUrl: audioUrl))
        rescan()
    }

    /// Episode budget enforcement. Caller supplies played/protected
    /// knowledge from podcast state; eviction order is CachePolicy's.
    func enforceEpisodeBudget(files: [CachedFileInfo],
                              audioUrlForId: (String) -> String?) {
        let doomed = CachePolicy.evictions(
            files: files, budgetBytes: Storage.episodeBudgetBytes)
        for id in doomed {
            if let audioUrl = audioUrlForId(id) {
                deleteEpisode(id: id, audioUrl: audioUrl)
            }
        }
    }

    // MARK: - Reattach / background relaunch

    /// Adopt system-held tasks from both sessions. Build-2 tasks
    /// live in the urgent identifier: they are adopted as urgent
    /// and their low priority is bumped. Duplicate tasks for one
    /// job id (build 2 could double-enqueue) are cancelled, keeping
    /// the first.
    func reattach() async {
        guard !mockSeeded else { return }
        for (session, urgent) in [(urgentSession, true),
                                  (topupSession, false)] {
            guard let session else { continue }
            for task in await Self.allTasks(in: session) {
                guard task.state == .running || task.state == .suspended,
                      let descriptor = DownloadJobDescriptor.parse(
                        task.taskDescription),
                      let job = Job(descriptor: descriptor)
                else { continue }
                let key = Self.taskKey(session: session, task: task)
                if jobKindById[job.id] != nil {
                    if taskKeyByJobId[job.id] == nil {
                        taskKeyByJobId[job.id] = key // adopted via didWrite
                    } else if taskKeyByJobId[job.id] != key {
                        task.cancel() // duplicate for same job
                    }
                    continue
                }
                let received = max(0, task.countOfBytesReceived)
                let expected = descriptor.expectedBytes > 0
                    ? descriptor.expectedBytes
                    : max(0, task.countOfBytesExpectedToReceive)
                var adopted = job
                adopted.expectedBytes = expected
                register(
                    job: adopted, urgent: urgent,
                    isActive: received > 0, inFlight: received,
                    fraction: expected > 0
                        ? Double(received) / Double(expected) : 0,
                    taskKey: key)
                if urgent {
                    if task.priority < URLSessionTask.defaultPriority {
                        task.priority = URLSessionTask.defaultPriority
                    }
                    if task.state == .suspended { task.resume() }
                }
            }
        }
        recomputeCounts()
    }

    func handleBackgroundEvents(completion: @escaping () -> Void) {
        backgroundCompletion = completion
        // Reattach bookkeeping; delegate callbacks also parse task
        // descriptions directly, so a finish that lands before this
        // completes still finalizes its file.
        reattachTask = Task { [weak self] in await self?.reattach() }
    }

    private static func allTasks(in session: URLSession) async
        -> [URLSessionTask] {
        await withCheckedContinuation { continuation in
            session.getAllTasks { continuation.resume(returning: $0) }
        }
    }

    private static func cancelProducingResumeData(
        _ task: URLSessionDownloadTask) async -> Data? {
        await withCheckedContinuation { continuation in
            task.cancel(byProducingResumeData: { data in
                continuation.resume(returning: data)
            })
        }
    }

    private nonisolated static func taskKey(session: URLSession,
                                task: URLSessionTask) -> String {
        "\(session.configuration.identifier ?? "?")#\(task.taskIdentifier)"
    }

    private func destination(for job: Job) -> URL {
        let dir = job.kind == .music ? Storage.musicDir : Storage.episodeDir
        return dir.appendingPathComponent(job.fileName)
    }

    // MARK: - Error / progress plumbing

    private func setError(_ message: String, jobId: String?) {
        lastError = message
        lastErrorJobId = jobId
    }

    /// AppState exhausted its bounded 401 re-sign retries for a job.
    func noteAuthRetryExhausted(jobId: String) {
        setError("Link keeps expiring. Tap Download now.",
                 jobId: jobId)
    }

    private func clearError() {
        lastError = nil
        lastErrorJobId = nil
    }

    /// Throttled progress snapshot for telemetry (see
    /// DownloadSyncLogic.shouldEmitProgress). `force` on background
    /// drain / app backgrounding; the event's flush flag tells
    /// AppState to flush the telemetry batch.
    func emitProgressSnapshot(force: Bool) {
        guard !mockSeeded, libraryTotalCount > 0 else { return }
        let snap = snapshot
        guard DownloadSyncLogic.shouldEmitProgress(
            lastPercent: lastProgressPercent,
            lastEmitAt: lastProgressEmitAt,
            now: Date(), percent: snap.percent, force: force)
        else { return }
        lastProgressPercent = snap.percent
        lastProgressEmitAt = Date()
        onEvent?(.progress(snap, flush: force))
    }

#if DEBUG
    /// Screenshot-matrix seed: published sync state only. Sessions
    /// were never created in mock mode, so this cannot network or
    /// persist. Excluded from Release.
    func seedMockSync(downloadedCount: Int, totalCount: Int,
                      downloadedBytes: Int64, totalBytes: Int64,
                      activeCount: Int, queuedCount: Int,
                      error: String?) {
        mockSeeded = true
        libraryTotalCount = totalCount
        libraryTotalBytes = totalBytes
        downloadedLibraryCount = downloadedCount
        downloadedLibraryBytes = downloadedBytes
        musicBytes = downloadedBytes
        activeMusicCount = activeCount
        queuedMusicCount = queuedCount
        inFlightBytes = 0
        downloadedTrackIds = Set((0..<downloadedCount).map { "t\($0 + 1)" })
        activeJobs = [:]
        for i in 0..<activeCount {
            activeJobs["t\(downloadedCount + i + 1)"] = 0.4
        }
        for i in 0..<queuedCount {
            activeJobs["t\(downloadedCount + activeCount + i + 1)"] = 0
        }
        lastError = error
        lastErrorJobId = nil
    }
#endif
}

extension DownloadManager: URLSessionDownloadDelegate {
    nonisolated func urlSession(_ session: URLSession,
                                downloadTask: URLSessionDownloadTask,
                                didFinishDownloadingTo location: URL) {
        // Parse the job from the task itself — never depend on
        // in-memory bookkeeping surviving a relaunch.
        let descriptor = DownloadJobDescriptor.parse(
            downloadTask.taskDescription)
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        let sessionId = session.configuration.identifier ?? "session"
        // Move synchronously: `location` is deleted when this returns.
        // Stage under a session+task-unique name (task ids collide
        // across sessions), finalize on the main actor.
        let staged = Storage.resumeDir.appendingPathComponent(
            "staged-\(sessionId.suffix(12))-\(downloadTask.taskIdentifier).bin")
        try? FileManager.default.removeItem(at: staged)
        let moved = (try? FileManager.default.moveItem(
            at: location, to: staged)) != nil
        let key = DownloadManager.taskKey(session: session,
                                          task: downloadTask)
        Task { @MainActor in
            self.handleFinish(descriptor: descriptor, staged: staged,
                              moved: moved, status: status, taskKey: key)
        }
    }

    @MainActor
    private func handleFinish(descriptor: DownloadJobDescriptor?,
                              staged: URL, moved: Bool, status: Int,
                              taskKey: String) {
        guard let descriptor, let job = Job(descriptor: descriptor) else {
            // Unparseable description: no safe destination. This is
            // the only path that discards a finished file.
            try? FileManager.default.removeItem(at: staged)
            return
        }
        // A stale duplicate task (build-2 double-enqueue) may finish
        // too: finalize its file idempotently, but don't clear the
        // kept task's bookkeeping or emit duplicate events.
        let isStaleDuplicate = taskKeyByJobId[job.id] != nil
            && taskKeyByJobId[job.id] != taskKey
        if !isStaleDuplicate { clearBookkeeping(id: job.id) }
        let stagedSize = moved ? Storage.fileSize(staged) : 0
        let expected = job.expectedBytes > 0
            ? job.expectedBytes : (expectedBytesById[job.id] ?? 0)
        let httpOK = (200..<300).contains(status) || status == 0
        // A 200 with far fewer bytes than the manifest size is an
        // error page / truncation, not the track.
        let sizeOK = stagedSize > 0
            && (expected == 0 || stagedSize * 2 >= expected)
        if httpOK, moved, sizeOK {
            let dest = destination(for: job)
            let finalized = Self.finalize(staged: staged, dest: dest,
                                          expected: expected)
            if finalized {
                if isStaleDuplicate { rescan(); return }
                resumeEligibleIds.remove(job.id)
                try? FileManager.default.removeItem(
                    at: Storage.resumeDir
                        .appendingPathComponent(job.id + ".resume"))
                rescan()
                if lastErrorJobId == job.id || syncState == .complete {
                    clearError()
                }
                emitProgressSnapshot(force: false)
                onEvent?(.completed(job, snapshot))
                return
            }
        }
        // Failure: HTTP error, missing/short file, or finalize error.
        try? FileManager.default.removeItem(at: staged)
        if isStaleDuplicate { return }
        let code = status != 0 ? status : URLError.unknown.rawValue
        let isAuth = job.kind == .music && (status == 401 || status == 403)
        if status != 0 {
            // HTTP failure: any saved resume data points at the same
            // (possibly expired) URL. Drop it; retry signs fresh.
            resumeEligibleIds.remove(job.id)
            try? FileManager.default.removeItem(
                at: Storage.resumeDir
                    .appendingPathComponent(job.id + ".resume"))
        }
        setError(isAuth
                 ? "Link expired — retrying…"
                 : job.kind == .music
                    ? "Download failed (\(code)). Tap Download now."
                    : "Episode download failed (\(code)).",
                 jobId: job.id)
        emitProgressSnapshot(force: false)
        onEvent?(.failed(job, code: code, snapshot))
        if isAuth { onAuthFailure?(job) }
    }

    /// Idempotent finalize: an existing destination of the expected
    /// size (duplicate task / re-run) is success, not an overwrite
    /// fight. Returns whether a non-empty file is in place.
    private static func finalize(staged: URL, dest: URL,
                                 expected: Int64) -> Bool {
        let existing = Storage.fileSize(dest)
        if existing > 0, expected > 0, existing == expected {
            try? FileManager.default.removeItem(at: staged)
            return true
        }
        try? FileManager.default.removeItem(at: dest)
        if (try? FileManager.default.moveItem(at: staged, to: dest)) != nil {
            return Storage.fileSize(dest) > 0
        }
        return Storage.fileSize(dest) > 0
    }

    nonisolated func urlSession(_ session: URLSession,
                                downloadTask: URLSessionDownloadTask,
                                didWriteData bytesWritten: Int64,
                                totalBytesWritten: Int64,
                                totalBytesExpectedToWrite: Int64) {
        guard let descriptor = DownloadJobDescriptor.parse(
            downloadTask.taskDescription) else { return }
        let urgent = session.configuration.identifier
            == DownloadManager.urgentSessionId
        let key = DownloadManager.taskKey(session: session,
                                          task: downloadTask)
        Task { @MainActor in
            guard let job = Job(descriptor: descriptor) else { return }
            if let known = self.taskKeyByJobId[job.id], known != key {
                return // stale duplicate task
            }
            if self.taskKeyByJobId[job.id] == nil,
               self.jobKindById[job.id] != nil {
                self.taskKeyByJobId[job.id] = key
            }
            let expected = descriptor.expectedBytes > 0
                ? descriptor.expectedBytes
                : max(0, totalBytesExpectedToWrite)
            let inFlight = expected > 0
                ? min(totalBytesWritten, expected) : totalBytesWritten
            if self.jobKindById[job.id] == nil {
                // Relaunch before reattach: adopt from description.
                var adopted = job
                adopted.expectedBytes = expected
                self.register(
                    job: adopted, urgent: urgent, isActive: true,
                    inFlight: inFlight,
                    fraction: expected > 0
                        ? Double(inFlight) / Double(expected) : 0,
                    taskKey: nil)
            } else {
                let wasActive = self.jobIsActiveById[job.id] == true
                self.inFlightBytesById[job.id] = inFlight
                // Throttle published churn: phase flip, >=256 KB, or
                // >=1% fraction movement.
                let lastPublished = self.lastPublishedBytesById[job.id] ?? 0
                let fraction = expected > 0
                    ? Double(inFlight) / Double(expected) : 0
                let lastFraction = self.activeJobs[job.id] ?? 0
                if !wasActive || inFlight - lastPublished >= 262_144
                    || abs(fraction - lastFraction) >= 0.01 {
                    self.jobIsActiveById[job.id] = true
                    self.lastPublishedBytesById[job.id] = inFlight
                    self.activeJobs[job.id] = min(1, fraction)
                    self.recomputeCounts()
                }
            }
            self.emitProgressSnapshot(force: false)
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask,
                                didCompleteWithError error: Error?) {
        guard let error,
              let descriptor = DownloadJobDescriptor.parse(
                task.taskDescription)
        else { return } // nil error: didFinish already handled it
        let nsError = error as NSError
        let resumeData = nsError
            .userInfo[NSURLSessionDownloadTaskResumeData] as? Data
        let key = DownloadManager.taskKey(session: session, task: task)
        Task { @MainActor in
            guard let job = Job(descriptor: descriptor) else { return }
            if self.promotingIds.remove(job.id) != nil {
                return // promotion cancel: re-enqueue is caller's job
            }
            let userCancelled = self.userCancelledIds.remove(job.id) != nil
            if !userCancelled, let known = self.taskKeyByJobId[job.id],
               known != key {
                return // stale duplicate task; kept job unaffected
            }
            self.clearBookkeeping(id: job.id)
            if let resumeData, !resumeData.isEmpty {
                try? resumeData.write(to: Storage.resumeDir
                    .appendingPathComponent(job.id + ".resume"))
                // Same-session generic interruption: resume is safe
                // to reuse (signed URL still fresh). Auth failures
                // arrive via didFinish HTTP status, not here.
                self.resumeEligibleIds.insert(job.id)
            }
            if userCancelled
                || nsError.code == URLError.cancelled.rawValue {
                return // deliberate/system cancel: no error, no event
            }
            let networkCodes: Set<Int> = [
                URLError.notConnectedToInternet.rawValue,
                URLError.timedOut.rawValue,
                URLError.networkConnectionLost.rawValue,
                URLError.cannotConnectToHost.rawValue,
                URLError.dnsLookupFailed.rawValue,
            ]
            self.setError(networkCodes.contains(nsError.code)
                          ? "Download interrupted — will retry on next sync."
                          : job.kind == .music
                            ? "Download failed (\(nsError.code)). Tap Download now."
                            : "Episode download failed (\(nsError.code)).",
                          jobId: job.id)
            self.emitProgressSnapshot(force: false)
            self.onEvent?(.failed(job, code: nsError.code, self.snapshot))
        }
    }

    nonisolated func urlSessionDidFinishEvents(
        forBackgroundURLSession session: URLSession) {
        Task { @MainActor in
            self.rescan()
            // Background drain: forced progress snapshot + flush so
            // App Health sees sync progress without a foreground open.
            self.emitProgressSnapshot(force: true)
            let completion = self.backgroundCompletion
            self.backgroundCompletion = nil
            if let completion {
                // Let reattach settle before telling watchOS we're
                // done; remaining tasks keep running in the daemon
                // and relaunch us again when they finish.
                Task { @MainActor in
                    await self.awaitReattach()
                    completion()
                }
            }
        }
    }
}
