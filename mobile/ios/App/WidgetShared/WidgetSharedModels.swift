import Foundation

public enum WidgetCategory: String, Codable, CaseIterable {
    case todos
    case inbox
    case schedule
}

public struct WidgetConfig: Codable, Equatable {
    public var version: Int = 1
    public var configured: Bool = false
    public var promptDismissed: Bool = false
    public var enabledCategories: [String] = ["todos", "inbox", "schedule"]
    public var defaultCategory: String = "todos"
    public var projectFilter: String = ""
    public var projectFilterLabel: String = ""
    public var scheduleDays: Int = 3
    public var maxItems: Int = 8
    public var refreshIntervalMinutes: Int = 30
    public var includeOverdueTodos: Bool = true

    public static let `default` = WidgetConfig()

    public func isCategoryEnabled(_ category: WidgetCategory) -> Bool {
        enabledCategories.contains(category.rawValue)
    }

    public func normalized() -> WidgetConfig {
        var copy = self
        copy.version = 1
        let valid = Set(WidgetCategory.allCases.map(\.rawValue))
        var cats: [String] = []
        for c in copy.enabledCategories where valid.contains(c) && !cats.contains(c) {
            cats.append(c)
        }
        copy.enabledCategories = cats.isEmpty ? ["todos"] : cats
        if !copy.enabledCategories.contains(copy.defaultCategory) {
            copy.defaultCategory = copy.enabledCategories[0]
        }
        copy.projectFilter = copy.projectFilter.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.projectFilterLabel = copy.projectFilterLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !copy.projectFilter.isEmpty && copy.projectFilterLabel.isEmpty {
            copy.projectFilterLabel = copy.projectFilter
        }
        if ![1, 3, 7].contains(copy.scheduleDays) { copy.scheduleDays = 3 }
        if ![5, 8, 12].contains(copy.maxItems) { copy.maxItems = 8 }
        if ![0, 15, 30, 60].contains(copy.refreshIntervalMinutes) { copy.refreshIntervalMinutes = 30 }
        return copy
    }
}

public struct WidgetTodoEntry: Codable, Equatable, Identifiable {
    public var id: String
    public var text: String
    public var due: String?
    public var overdue: Bool?
    public var priority: String?
    public var project: String?
    public var projectPath: String?
    public var docPath: String
    public var by: String?
    public var state: String?
    public var deepLink: String
}

public struct WidgetInboxEntry: Codable, Equatable, Identifiable {
    public var id: String
    public var kind: String
    public var urgency: String
    public var title: String
    public var subtitle: String?
    public var source: String?
    public var createdAt: String?
    public var deepLink: String
}

public struct WidgetEventEntry: Codable, Equatable, Identifiable {
    public var id: String
    public var title: String
    public var start: String
    public var end: String
    public var allDay: Bool?
    public var ongoing: Bool?
    public var location: String?
    public var project: String?
    public var status: String?
    public var deepLink: String
}

public struct WidgetProjectOption: Codable, Equatable, Identifiable {
    public var id: String { path }
    public var path: String
    public var title: String
}

public struct WidgetSnapshot: Codable, Equatable {
    public var version: Int = 1
    public var mode: String = "disconnected"
    public var generatedAt: Double = 0
    public var source: String = "app"
    public var lang: String = "zh"
    public var theme: String = "system"
    public var hubOrigin: String?
    public var todos: [WidgetTodoEntry] = []
    public var todosTotalOpen: Int = 0
    public var inbox: [WidgetInboxEntry] = []
    public var inboxBlockingCount: Int = 0
    public var inboxTotalCount: Int = 0
    public var events: [WidgetEventEntry] = []
    public var eventsTotalCount: Int = 0
    public var projects: [WidgetProjectOption] = []
    public var lastErrorCode: String?
    public var lastErrorMessage: String?
    public var lastErrorAt: Double?

    public static func disconnected(lang: String = "zh") -> WidgetSnapshot {
        var snap = WidgetSnapshot()
        snap.mode = "disconnected"
        snap.lang = lang == "en" ? "en" : "zh"
        return snap
    }
}

public enum WidgetSharedHelpers {
    public static func formatYmd(_ date: Date, offsetDays: Int = 0) -> String {
        let cal = Calendar(identifier: .gregorian)
        let target = offsetDays == 0 ? date : (cal.date(byAdding: .day, value: offsetDays, to: date) ?? date)
        let comps = cal.dateComponents([.year, .month, .day], from: target)
        return String(format: "%04d-%02d-%02d", comps.year ?? 1970, comps.month ?? 1, comps.day ?? 1)
    }

    public static func matchesProject(
        filter rawFilter: String,
        label rawLabel: String,
        project: String?,
        projectPath: String?,
        docPath: String?
    ) -> Bool {
        let filter = rawFilter.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let label = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if filter.isEmpty && label.isEmpty { return true }
        let candidates = [project, projectPath, docPath].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        for c in candidates {
            if !filter.isEmpty && (c == filter || c.hasPrefix(filter + "/") || c.hasSuffix("/" + filter)) {
                return true
            }
            if !label.isEmpty && (c == label || c.contains(label)) {
                return true
            }
        }
        return false
    }

    public static func encodeQueryValue(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    public static func sanitizeDeepLink(_ raw: String?, fallbackPage: String) -> String {
        let allowedPages: Set<String> = ["today", "inbox", "calendar", "docs", "chat", "settings"]
        guard let raw, !raw.isEmpty else { return "anywhereai://open?page=\(fallbackPage)" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) {
            return "anywhereai://open?page=\(fallbackPage)"
        }
        if trimmed.hasPrefix("anywhereai://open?") {
            let query = String(trimmed.dropFirst("anywhereai://open?".count))
            var page: String?
            for part in query.split(separator: "&") {
                let kv = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                if kv.first == "page" {
                    page = kv.count > 1 ? String(kv[1]) : ""
                    break
                }
            }
            if let p = page, allowedPages.contains(p) {
                return trimmed
            }
            return "anywhereai://open?page=\(fallbackPage)"
        }
        if trimmed.hasPrefix("#/") {
            let body = String(trimmed.dropFirst(2))
            let parts = body.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
            let pathSegs = String(parts[0]).split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
            let page = String(pathSegs.first ?? Substring(fallbackPage))
            guard allowedPages.contains(page) else { return "anywhereai://open?page=\(fallbackPage)" }
            var out = "anywhereai://open?page=\(page)"
            if pathSegs.count > 1 && !pathSegs[1].isEmpty {
                out += "&param=\(encodeQueryValue(String(pathSegs[1])))"
            }
            if parts.count > 1 && !parts[1].isEmpty {
                out += "&\(parts[1])"
            }
            return out
        }
        return "anywhereai://open?page=\(fallbackPage)"
    }
}

public struct WidgetHubCredentials: Codable, Equatable {
    public var url: String
    public var token: String
}

public struct WidgetErrorState: Codable, Equatable {
    public var code: String
    public var message: String
    public var at: Double
}

// Resilient decoding in extensions preserves Swift's synthesized memberwise initializers.
extension WidgetConfig {
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = WidgetConfig()
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? d.version
        configured = try c.decodeIfPresent(Bool.self, forKey: .configured) ?? d.configured
        promptDismissed = try c.decodeIfPresent(Bool.self, forKey: .promptDismissed) ?? d.promptDismissed
        enabledCategories = try c.decodeIfPresent([String].self, forKey: .enabledCategories) ?? d.enabledCategories
        defaultCategory = try c.decodeIfPresent(String.self, forKey: .defaultCategory) ?? d.defaultCategory
        projectFilter = try c.decodeIfPresent(String.self, forKey: .projectFilter) ?? d.projectFilter
        projectFilterLabel = try c.decodeIfPresent(String.self, forKey: .projectFilterLabel) ?? d.projectFilterLabel
        scheduleDays = try c.decodeIfPresent(Int.self, forKey: .scheduleDays) ?? d.scheduleDays
        maxItems = try c.decodeIfPresent(Int.self, forKey: .maxItems) ?? d.maxItems
        refreshIntervalMinutes = try c.decodeIfPresent(Int.self, forKey: .refreshIntervalMinutes) ?? d.refreshIntervalMinutes
        includeOverdueTodos = try c.decodeIfPresent(Bool.self, forKey: .includeOverdueTodos) ?? d.includeOverdueTodos
    }
}

extension WidgetSnapshot {
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = WidgetSnapshot()
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? d.version
        mode = try c.decodeIfPresent(String.self, forKey: .mode) ?? d.mode
        generatedAt = try c.decodeIfPresent(Double.self, forKey: .generatedAt) ?? d.generatedAt
        source = try c.decodeIfPresent(String.self, forKey: .source) ?? d.source
        lang = try c.decodeIfPresent(String.self, forKey: .lang) ?? d.lang
        theme = try c.decodeIfPresent(String.self, forKey: .theme) ?? d.theme
        hubOrigin = try c.decodeIfPresent(String.self, forKey: .hubOrigin)
        todos = try c.decodeIfPresent([WidgetTodoEntry].self, forKey: .todos) ?? d.todos
        todosTotalOpen = try c.decodeIfPresent(Int.self, forKey: .todosTotalOpen) ?? todos.count
        inbox = try c.decodeIfPresent([WidgetInboxEntry].self, forKey: .inbox) ?? d.inbox
        inboxBlockingCount = try c.decodeIfPresent(Int.self, forKey: .inboxBlockingCount) ?? d.inboxBlockingCount
        inboxTotalCount = try c.decodeIfPresent(Int.self, forKey: .inboxTotalCount) ?? inbox.count
        events = try c.decodeIfPresent([WidgetEventEntry].self, forKey: .events) ?? d.events
        eventsTotalCount = try c.decodeIfPresent(Int.self, forKey: .eventsTotalCount) ?? events.count
        projects = try c.decodeIfPresent([WidgetProjectOption].self, forKey: .projects) ?? d.projects
        lastErrorCode = try c.decodeIfPresent(String.self, forKey: .lastErrorCode)
        lastErrorMessage = try c.decodeIfPresent(String.self, forKey: .lastErrorMessage)
        lastErrorAt = try c.decodeIfPresent(Double.self, forKey: .lastErrorAt)
    }
}
