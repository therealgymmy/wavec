import Foundation

/// Typed client for the WaveC Cloudflare backend (watch principal:
/// device:read/write, media:read, telemetry:write).
/// Quota discipline: one request per user-visible action, no polling,
/// no command mailbox / WebSocket / push in v1. Typical day ≲500
/// Worker requests (feasibility doc) — ~0.5% of the free tier.
/// Nothing here logs URLs, codes, or tokens.
final class APIClient {
    enum APIError: Error, Equatable {
        case notPaired
        case badBackendUrl
        case badPairingCode
        case notWaveCBackend
        case pairingExpired
        case pairingAlreadyUsed
        case pairingLocked
        case unauthorized          // token revoked / wrong scope
        case http(Int)
        case network
        case badResponse

        var userMessage: String {
            switch self {
            case .notPaired: return "Not paired yet."
            case .badBackendUrl: return "Backend address must be an https:// address."
            case .badPairingCode: return "That code doesn't look right — 10 characters."
            case .notWaveCBackend: return "That address is not a WaveC backend."
            case .pairingExpired: return "Code expired. Make a fresh Watch code on your phone."
            case .pairingAlreadyUsed: return "Code already used. Make a fresh Watch code."
            case .pairingLocked: return "Too many attempts. Make a fresh Watch code."
            case .unauthorized: return "Pairing was revoked. Pair again from your phone."
            case .http(let code): return "Backend error (\(code))."
            case .network: return "Can't reach the backend. Check Wi-Fi / cellular."
            case .badResponse: return "Unexpected backend response."
            }
        }
    }

    private let session: URLSession

    init() {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 30
        config.waitsForConnectivity = false
        config.allowsCellularAccess = true // Ultra 3 cellular is a feature
        config.httpMaximumConnectionsPerHost = 4
        // Signed URLs must not sit in a shared cache keyed by URL.
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: config)
    }

    // MARK: - Pairing

    struct RedeemResult: Decodable {
        var principalId: String
        var kind: String?
        var name: String?
        var scopes: [String]?
        var deviceToken: String
    }

    /// Health-check the origin, then redeem. Code travels in POST body,
    /// never in a URL. Caller stores deviceToken in Keychain immediately
    /// and drops this struct.
    func redeem(backendUrl rawUrl: String, code rawCode: String,
                deviceName: String) async throws -> (config: PairingConfig, token: String) {
        guard let backendUrl = BackendURL.validate(rawUrl) else {
            throw APIError.badBackendUrl
        }
        guard let code = PairingCode.normalize(rawCode) else {
            throw APIError.badPairingCode
        }
        let health = try await request(
            url: backendUrl + "/v2/health", method: "GET", token: nil, body: nil)
        struct Health: Decodable { var service: String? }
        let service = (try? JSONDecoder().decode(Health.self, from: health))?.service
        guard service == "wavec" || service == "chubby-sound"
        else { throw APIError.notWaveCBackend }

        let body = try JSONSerialization.data(
            withJSONObject: ["code": code, "name": deviceName])
        // request() maps redeem 4xx bodies (expired / already-used /
        // locked) to typed APIErrors.
        let data = try await request(
            url: backendUrl + "/v2/pair/redeem", method: "POST",
            token: nil, body: body)
        let result = try decode(RedeemResult.self, from: data)
        let config = PairingConfig(
            backendUrl: backendUrl, principalId: result.principalId,
            kind: result.kind ?? "watch", name: result.name ?? deviceName,
            scopes: result.scopes ?? [])
        return (config, result.deviceToken)
    }

    // MARK: - Reverse pairing (watch asks, phone approves)

    struct PairRequestCreated: Decodable {
        var requestId: String
        var userCode: String
        var pollSecret: String
        var expiresAt: Double // unix ms
    }

    enum PairPollOutcome {
        case pending(expiresAt: Date)
        case approved(config: PairingConfig, token: String)
        case denied, expired, cancelled, consumed
    }

    /// Create a pairing request on the prefilled backend. The watch
    /// shows userCode; the owner approves on the phone after comparing.
    /// pollSecret never leaves memory (not persisted, not logged).
    func createPairRequest(backendUrl rawUrl: String,
                           deviceName: String) async throws -> PairRequestCreated {
        guard let backendUrl = BackendURL.validate(rawUrl) else {
            throw APIError.badBackendUrl
        }
        let body = try JSONSerialization.data(withJSONObject: [
            "deviceName": deviceName, "deviceType": "watch",
        ])
        let data = try await request(
            url: backendUrl + "/v2/pair/request", method: "POST",
            token: nil, body: body)
        return try decode(PairRequestCreated.self, from: data)
    }

    func pollPairRequest(backendUrl rawUrl: String, requestId: String,
                         pollSecret: String,
                         deviceName: String) async throws -> PairPollOutcome {
        guard let backendUrl = BackendURL.validate(rawUrl) else {
            throw APIError.badBackendUrl
        }
        struct PollResult: Decodable {
            var status: String
            var expiresAt: Double?
            var principalId: String?
            var kind: String?
            var name: String?
            var scopes: [String]?
            var deviceToken: String?
        }
        let body = try JSONSerialization.data(withJSONObject: [
            "requestId": requestId, "pollSecret": pollSecret,
        ])
        let data = try await request(
            url: backendUrl + "/v2/pair/poll", method: "POST",
            token: nil, body: body)
        let result = try decode(PollResult.self, from: data)
        let expiry = Date(timeIntervalSince1970: (result.expiresAt ?? 0) / 1000)
        switch result.status {
        case "pending":
            return .pending(expiresAt: expiry)
        case "approved":
            guard let principalId = result.principalId,
                  let token = result.deviceToken else {
                throw APIError.badResponse
            }
            let config = PairingConfig(
                backendUrl: backendUrl, principalId: principalId,
                kind: result.kind ?? "watch",
                name: result.name ?? deviceName,
                scopes: result.scopes ?? [])
            return .approved(config: config, token: token)
        case "denied": return .denied
        case "expired": return .expired
        case "cancelled": return .cancelled
        case "consumed": return .consumed
        default: throw APIError.badResponse
        }
    }

    /// Best-effort: abandon a pending request (New code / manual entry).
    func cancelPairRequest(backendUrl rawUrl: String, requestId: String,
                           pollSecret: String) async {
        guard let backendUrl = BackendURL.validate(rawUrl),
              let body = try? JSONSerialization.data(withJSONObject: [
                "requestId": requestId, "pollSecret": pollSecret,
              ]) else { return }
        _ = try? await request(
            url: backendUrl + "/v2/pair/cancel", method: "POST",
            token: nil, body: body)
    }

    // MARK: - Library + signing

    func fetchLibrary(config: PairingConfig, token: String) async throws -> LibraryManifest {
        let data = try await request(
            url: config.backendUrl + "/v2/library", method: "GET",
            token: token, body: nil)
        return try decode(LibraryManifest.self, from: data)
    }

    struct SignResult: Decodable {
        var urls: [String: String]
        var expiresAt: Double // unix ms
    }

    /// Re-sign media keys (≤200 per call server-side; chunked here).
    /// Returns key -> signed URL, memory only.
    func sign(config: PairingConfig, token: String,
              keys: [String]) async throws -> [String: URL] {
        var out: [String: URL] = [:]
        for chunkStart in stride(from: 0, to: keys.count, by: 200) {
            let chunk = Array(keys[chunkStart..<min(chunkStart + 200, keys.count)])
            let body = try JSONSerialization.data(withJSONObject: ["keys": chunk])
            let data = try await request(
                url: config.backendUrl + "/v2/media/sign", method: "POST",
                token: token, body: body)
            let result = try decode(SignResult.self, from: data)
            for (key, value) in result.urls {
                if let url = URL(string: value) { out[key] = url }
            }
        }
        return out
    }

    // MARK: - Podcast sync

    struct SyncEnvelope: Decodable {
        var version: Int?
        var state: SyncStateV2
    }

    func fetchPodcastSync(config: PairingConfig, token: String) async throws -> SyncEnvelope {
        let data = try await request(
            url: config.backendUrl + "/v2/sync/podcasts", method: "GET",
            token: token, body: nil)
        let envelope = try decode(SyncEnvelope.self, from: data)
        guard envelope.state.isWithinCaps else { throw APIError.badResponse }
        return envelope
    }

    func putPodcastSync(config: PairingConfig, token: String,
                        state: SyncStateV2) async throws -> SyncEnvelope {
        struct PutBody: Encodable { var state: SyncStateV2 }
        let body = try JSONEncoder().encode(PutBody(state: state))
        let data = try await request(
            url: config.backendUrl + "/v2/sync/podcasts", method: "PUT",
            token: token, body: body)
        let envelope = try decode(SyncEnvelope.self, from: data)
        guard envelope.state.isWithinCaps else { throw APIError.badResponse }
        return envelope
    }

    // MARK: - Telemetry (app 'wavec-watch'; backend patch undeployed —
    // a 4xx drops the batch, never retries forever)

    func postTelemetry(config: PairingConfig, token: String,
                       batchJSON: Data) async -> Bool {
        do {
            _ = try await request(
                url: config.backendUrl + "/v2/telemetry/batch", method: "POST",
                token: token, body: batchJSON)
            return true
        } catch {
            return false
        }
    }

    // MARK: - Plumbing

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do { return try JSONDecoder().decode(type, from: data) }
        catch { throw APIError.badResponse }
    }

    private func request(url urlString: String, method: String,
                         token: String?, body: Data?) async throws -> Data {
        guard let url = URL(string: urlString) else { throw APIError.badBackendUrl }
        var req = URLRequest(url: url)
        req.httpMethod = method
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw APIError.network
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.badResponse }
        if http.statusCode == 401 || http.statusCode == 403 {
            // Pairing redeem also 4xxs with a typed error body; surface it.
            if urlString.hasSuffix("/v2/pair/redeem") {
                throw pairingError(from: data)
            }
            throw APIError.unauthorized
        }
        guard (200..<300).contains(http.statusCode) else {
            if urlString.hasSuffix("/v2/pair/redeem") {
                throw pairingError(from: data)
            }
            throw APIError.http(http.statusCode)
        }
        return data
    }

    private func pairingError(from data: Data) -> APIError {
        struct Err: Decodable { var error: String? }
        switch (try? JSONDecoder().decode(Err.self, from: data))?.error {
        case "expired": return .pairingExpired
        case "already-used": return .pairingAlreadyUsed
        case "locked": return .pairingLocked
        default: return .badResponse
        }
    }
}
