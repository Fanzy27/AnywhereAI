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

public struct WidgetHubCredentials: Codable, Equatable {
    public var url: String
    public var token: String
}

public struct WidgetErrorState: Codable, Equatable {
    public var code: String
    public var message: String
    public var at: Double
}
