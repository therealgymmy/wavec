import Foundation

/// App Health telemetry, schema v1 (src/logic/telemetry.ts contract):
/// app 'wavec-watch', platform 'watchos', deviceClass 'watch'.
/// Backend allowlist includes wavec-watch + music.download props
/// (count/totalCount/downloadedCount/bytesDownloaded/totalBytes/
/// percent/activeCount/queuedCount/kind/errorCode); outcome enum is
/// started|succeeded|failed|cancelled|observed and kind is
/// music|podcast|none — callers must stay inside those enums.
/// Privacy: coarse counts/state only, no titles, no URLs, no
/// tokens. Queue capped, flush on launch / pause / 20 events /
/// download complete-or-drained — quota-trivial.
@MainActor
final class Telemetry {
    private struct Event: Encodable {
        var eventId: String
        var sessionId: String
        var seq: Int
        var ts: String
        var type: String
        var severity: String
        var screen: String?
        var action: String?
        var outcome: String?
        var durationMs: Int?
        var props: [String: PropValue]?
    }
    private enum PropValue: Encodable {
        case string(String), number(Double), bool(Bool)
        func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .string(let v): try container.encode(v)
            case .number(let v): try container.encode(v)
            case .bool(let v): try container.encode(v)
            }
        }
    }
    private struct Batch: Encodable {
        var schemaVersion = 1
        var app = "wavec-watch"
        var sentAt: String
        var batchId: String
        var events: [Event]
    }

    private let sessionId = UUID().uuidString.lowercased()
    private var seq = 0
    private var queue: [Event] = []
    private let api: APIClient
    var configProvider: (() -> (PairingConfig, String)?)?

    init(api: APIClient) { self.api = api }

    /// ON by default (build 14): uploads go only to the
    /// household's own backend, never a third party. Only an
    /// explicitly stored off (Settings toggle) disables it;
    /// absent preference = on, stored off persists.
    static var optedIn: Bool {
        get {
            TelemetryLogic.isEnabled(
                stored: UserDefaults.standard
                    .object(forKey: "telemetryOptIn") as? Bool)
        }
        set { UserDefaults.standard.set(newValue, forKey: "telemetryOptIn") }
    }

    func log(_ type: String, screen: String? = nil, action: String? = nil,
             outcome: String? = nil, durationMs: Int? = nil,
             severity: String = "info",
             props: [String: Any] = [:]) {
        guard Self.optedIn else { return }
        seq += 1
        var clean: [String: PropValue] = [:]
        for (key, value) in props.prefix(24) {
            switch value {
            case let v as String:
                // Belt-and-braces: never let a URL/token-shaped string out.
                guard !v.contains("://"), !v.contains("sig=") else { continue }
                clean[key] = .string(String(v.prefix(128)))
            case let v as Bool: clean[key] = .bool(v)
            case let v as Int64: clean[key] = .number(Double(v))
            case let v as Int: clean[key] = .number(Double(v))
            case let v as Double: clean[key] = .number(v)
            default: continue
            }
        }
        queue.append(Event(
            eventId: UUID().uuidString.lowercased(), sessionId: sessionId,
            seq: seq, ts: ISO8601DateFormatter().string(from: Date()),
            type: type, severity: severity, screen: screen, action: action,
            outcome: outcome, durationMs: durationMs,
            props: clean.isEmpty ? nil : clean))
        if queue.count > 200 { queue.removeFirst(queue.count - 200) }
        if queue.count >= 20 { flush() }
    }

    func sessionStart() {
        log("session.start", props: [
            "platform": "watchos", "deviceClass": "watch",
            "appVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"]
                as? String ?? "1.0.0",
            // Build number rides runtimeVersion (allowlisted);
            // build 5 crash had no build identity in telemetry.
            "runtimeVersion": Bundle.main.infoDictionary?["CFBundleVersion"]
                as? String ?? "?", 
            "environment": "device",
        ])
    }

    func flush() {
        guard Self.optedIn else { queue.removeAll(); return }
        guard !queue.isEmpty, let (config, token) = configProvider?() else { return }
        let events = queue
        queue.removeAll()
        let batch = Batch(
            sentAt: ISO8601DateFormatter().string(from: Date()),
            batchId: UUID().uuidString.lowercased(), events: events)
        guard let data = try? JSONEncoder().encode(batch) else { return }
        Task {
            // Drop on any failure: telemetry must never loop or block UX.
            _ = await api.postTelemetry(config: config, token: token, batchJSON: data)
        }
    }
}
