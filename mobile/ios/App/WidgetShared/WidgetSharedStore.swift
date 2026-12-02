import Foundation

/// Shared App Group container persistence between the main iOS Capacitor App and `AnywhereAIWidgetExtension`.
/// Falls back honestly (reporting `appGroupAvailable = false`) when the App Group entitlement is not signed.
public final class WidgetSharedStore {
    public static let appGroupId = "group.app.anywhereai.mobile"
    public static let shared = WidgetSharedStore()

    private let customDirectory: URL?
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(directory: URL? = nil) {
        self.customDirectory = directory
    }

    private var containerURL: URL? {
        if let customDirectory { return customDirectory }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroupId)
    }

    public var isAppGroupAvailable: Bool {
        containerURL != nil
    }

    private func fileURL(_ name: String) -> URL? {
        guard let base = containerURL else { return nil }
        let dir = base.appendingPathComponent("AnywhereWidgets", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(name, isDirectory: false)
    }

    public func loadConfig() -> WidgetConfig {
        guard let url = fileURL("config.json"),
              let data = try? Data(contentsOf: url),
              let cfg = try? decoder.decode(WidgetConfig.self, from: data) else {
            return .default
        }
        return cfg.normalized()
    }

    @discardableResult
    public func saveConfig(_ config: WidgetConfig) -> Bool {
        guard let url = fileURL("config.json"),
              let data = try? encoder.encode(config.normalized()) else { return false }
        return (try? data.write(to: url, options: .atomic)) != nil
    }

    public func loadSnapshot() -> WidgetSnapshot {
        guard let url = fileURL("snapshot.json"),
              let data = try? Data(contentsOf: url),
              let snap = try? decoder.decode(WidgetSnapshot.self, from: data) else {
            return .disconnected()
        }
        return snap
    }

    @discardableResult
    public func saveSnapshot(_ snapshot: WidgetSnapshot, clearError: Bool) -> Bool {
        guard let url = fileURL("snapshot.json"),
              let data = try? encoder.encode(snapshot) else { return false }
        let ok = (try? data.write(to: url, options: .atomic)) != nil
        if clearError && snapshot.lastErrorCode == nil {
            clearErrorState()
        } else if let code = snapshot.lastErrorCode {
            saveErrorState(WidgetErrorState(
                code: code,
                message: snapshot.lastErrorMessage ?? "",
                at: snapshot.lastErrorAt ?? (Date().timeIntervalSince1970 * 1000.0)
            ))
        }
        return ok
    }

    public func loadCredentials() -> WidgetHubCredentials? {
        guard let url = fileURL("credentials.json"),
              let data = try? Data(contentsOf: url),
              let creds = try? decoder.decode(WidgetHubCredentials.self, from: data),
              !creds.url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !creds.token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return creds
    }

    @discardableResult
    public func saveCredentials(_ creds: WidgetHubCredentials) -> Bool {
        guard let url = fileURL("credentials.json"),
              let data = try? encoder.encode(creds) else { return false }
        return (try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil
    }

    public func clearCredentials() {
        if let url = fileURL("credentials.json") {
            try? FileManager.default.removeItem(at: url)
        }
        clearErrorState()
        let lang = loadSnapshot().lang
        _ = saveSnapshot(.disconnected(lang: lang), clearError: true)
    }

    public func loadErrorState() -> WidgetErrorState? {
        guard let url = fileURL("error.json"),
              let data = try? Data(contentsOf: url),
              let err = try? decoder.decode(WidgetErrorState.self, from: data) else {
            return nil
        }
        return err
    }

    public func saveErrorState(_ err: WidgetErrorState) {
        guard let url = fileURL("error.json"),
              let data = try? encoder.encode(err) else { return }
        try? data.write(to: url, options: .atomic)
    }

    public func clearErrorState() {
        if let url = fileURL("error.json") {
            try? FileManager.default.removeItem(at: url)
        }
    }
}
