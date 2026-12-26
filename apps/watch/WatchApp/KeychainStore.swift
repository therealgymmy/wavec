import Foundation
import Security

/// Device token storage. Keychain only, ThisDeviceOnly, readable after
/// first unlock (background audio / download completion must work while
/// the watch is locked on-wrist). The token is never logged, never put
/// in UserDefaults, and never leaves the watch except as the Bearer
/// header to the paired backend.
enum KeychainStore {
    /// Derived from the bundle ID so forks/households get their own
    /// Keychain service; nothing household-specific is hardcoded.
    private static var service: String {
        (Bundle.main.bundleIdentifier ?? "wavecwatch") + ".backend"
    }
    /// Legacy builds stored the token under the container bundle ID
    /// (watch bundle minus ".watchkitapp") + ".backend". In-place
    /// updates must keep pairing, so load falls back to it.
    private static var legacyService: String? {
        guard let bundle = Bundle.main.bundleIdentifier,
              bundle.hasSuffix(".watchkitapp") else { return nil }
        return String(bundle.dropLast(".watchkitapp".count)) + ".backend"
    }
    private static let account = "device-token"

    static func saveToken(_ token: String) -> Bool {
        let data = Data(token.utf8)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
        var add = query
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] =
            kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }

    private static func loadToken(service: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data
        else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func loadToken() -> String? {
        if let token = loadToken(service: service) { return token }
        // Legacy service fallback; migrate forward on first read.
        guard let legacyService, legacyService != service,
              let token = loadToken(service: legacyService)
        else { return nil }
        if saveToken(token) {
            let query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: legacyService,
                kSecAttrAccount as String: account,
            ]
            SecItemDelete(query as CFDictionary)
        }
        return token
    }

    static func deleteToken() {
        for svc in [service, legacyService].compactMap({ $0 }) {
            let query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: svc,
                kSecAttrAccount as String: account,
            ]
            SecItemDelete(query as CFDictionary)
        }
    }
}

/// Non-secret pairing metadata + preferences in UserDefaults. Backend
/// host is not a secret; the token never goes here.
enum Prefs {
    private static let defaults = UserDefaults.standard

    static var pairingConfig: PairingConfig? {
        get {
            guard let data = defaults.data(forKey: "pairingConfig") else { return nil }
            return try? JSONDecoder().decode(PairingConfig.self, from: data)
        }
        set {
            if let newValue, let data = try? JSONEncoder().encode(newValue) {
                defaults.set(data, forKey: "pairingConfig")
            } else {
                defaults.removeObject(forKey: "pairingConfig")
            }
        }
    }

    /// Backend host for pairing: last successfully paired host, else
    /// empty (first run: an adult types the short handle once).
    static var lastBackendUrl: String {
        get {
            let stored = defaults.string(forKey: "lastBackendUrl") ?? ""
            return stored.isEmpty ? BackendURL.defaultBackendUrl : stored
        }
        set { defaults.set(newValue, forKey: "lastBackendUrl") }
    }

    static var autoCacheLibrary: Bool {
        get { defaults.object(forKey: "autoCacheLibrary") as? Bool ?? true }
        set { defaults.set(newValue, forKey: "autoCacheLibrary") }
    }

    static var shuffleOn: Bool {
        get { defaults.bool(forKey: "shuffleOn") }
        set { defaults.set(newValue, forKey: "shuffleOn") }
    }

    /// 0 = off, 1 = all, 2 = one
    static var repeatMode: Int {
        get { defaults.integer(forKey: "repeatMode") }
        set { defaults.set(newValue, forKey: "repeatMode") }
    }

    /// WaveC app gain (AVPlayer.volume), NOT system volume:
    /// watchOS exposes no public system-volume setter to apps.
    /// Default 1.0 so build 7 never surprises with quieter audio;
    /// persisted across launches/tracks, sanitized on read/write.
    static var appVolumeGain: Double {
        get {
            guard let raw = defaults.object(forKey: "appVolumeGain")
                    as? Double else { return 1 }
            return VolumeLogic.clamp(raw)
        }
        set { defaults.set(VolumeLogic.clamp(newValue),
                           forKey: "appVolumeGain") }
    }

    /// Edge swipe hints on home show until the owner first pages to
    /// Now Playing/Settings; the bottom page indicator remains.
    static var pagerHintsSeen: Bool {
        get { defaults.bool(forKey: "pagerHintsSeen") }
        set { defaults.set(newValue, forKey: "pagerHintsSeen") }
    }

    /// Stable per-install id for sync stamps (principalId is preferred
    /// once paired; this covers pre-pair local edits).
    static var installId: String {
        if let existing = defaults.string(forKey: "installId") { return existing }
        let id = "watch-" + UUID().uuidString.lowercased()
        defaults.set(id, forKey: "installId")
        return id
    }
}
