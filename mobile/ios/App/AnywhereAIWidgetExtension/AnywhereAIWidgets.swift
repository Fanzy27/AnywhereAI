import SwiftUI
import WidgetKit
#if canImport(AppIntents)
import AppIntents
#endif

// MARK: - iOS 17+ On-Widget Manual Refresh Intent (runs without opening the app)

#if canImport(AppIntents)
@available(iOS 17.0, *)
struct RefreshAnywhereWidgetIntent: AppIntent {
    static var title: LocalizedStringResource = "Refresh AnywhereAI Widget"

    func perform() async throws -> some IntentResult {
        let store = WidgetSharedStore.shared
        guard let creds = store.loadCredentials() else {
            return .result()
        }
        let cfg = store.loadConfig()
        let prev = store.loadSnapshot()
        await withCheckedContinuation { cont in
            WidgetHubFetcher.fetch(
                hubUrl: creds.url,
                token: creds.token,
                config: cfg,
                previousSnapshot: prev,
                source: "manual"
            ) { result in
                _ = store.saveSnapshot(result.snapshot, clearError: result.ok)
                WidgetCenter.shared.reloadAllTimelines()
                cont.resume()
            }
        }
        return .result()
    }
}
#endif

// MARK: - Timeline Entry & Provider

struct AnywhereWidgetEntry: TimelineEntry {
    let date: Date
    let category: WidgetCategory
    let config: WidgetConfig
    let snapshot: WidgetSnapshot
    let errorState: WidgetErrorState?
}

struct AnywhereTimelineProvider: TimelineProvider {
    let category: WidgetCategory
    private let store = WidgetSharedStore.shared

    func placeholder(in context: Context) -> AnywhereWidgetEntry {
        AnywhereWidgetEntry(
            date: Date(),
            category: category,
            config: .default,
            snapshot: .disconnected(),
            errorState: nil
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (AnywhereWidgetEntry) -> Void) {
        let cfg = store.loadConfig()
        let snap = store.loadSnapshot()
        completion(AnywhereWidgetEntry(
            date: Date(),
            category: category,
            config: cfg,
            snapshot: snap,
            errorState: store.loadErrorState()
        ))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<AnywhereWidgetEntry>) -> Void) {
        let cfg = store.loadConfig()
        let prev = store.loadSnapshot()
        let now = Date()
        let minutes = cfg.refreshIntervalMinutes > 0 ? max(15, cfg.refreshIntervalMinutes) : 60
        let nextRefresh = Calendar.current.date(byAdding: .minute, value: minutes, to: now) ?? now.addingTimeInterval(1800)

        guard cfg.refreshIntervalMinutes > 0, let creds = store.loadCredentials() else {
            let entry = AnywhereWidgetEntry(
                date: now,
                category: category,
                config: cfg,
                snapshot: prev,
                errorState: store.loadErrorState()
            )
            completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
            return
        }

        WidgetHubFetcher.fetch(
            hubUrl: creds.url,
            token: creds.token,
            config: cfg,
            previousSnapshot: prev,
            source: "background",
            now: now
        ) { result in
            _ = self.store.saveSnapshot(result.snapshot, clearError: result.ok)
            let entry = AnywhereWidgetEntry(
                date: now,
                category: self.category,
                config: cfg,
                snapshot: result.snapshot,
                errorState: result.ok ? nil : self.store.loadErrorState()
            )
            completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
        }
    }
}

// MARK: - SwiftUI Views (Alabaster Atelier light/dark palette)

struct AnywhereWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var scheme
    let entry: AnywhereWidgetEntry

    private var zh: Bool { entry.snapshot.lang != "en" }

    private var maxRows: Int {
        switch family {
        case .systemSmall: return 3
        case .systemMedium: return 4
        case .systemLarge: return min(entry.config.maxItems, 9)
        default: return 4
        }
    }

    private var surfaceColor: Color {
        scheme == .dark ? Color(red: 0.067, green: 0.067, blue: 0.082) : Color.white
    }

    private var primaryText: Color {
        scheme == .dark ? Color(red: 0.973, green: 0.973, blue: 0.980) : Color(red: 0.078, green: 0.078, blue: 0.078)
    }

    private var mutedText: Color {
        scheme == .dark ? Color(red: 0.604, green: 0.604, blue: 0.659) : Color(red: 0.431, green: 0.431, blue: 0.451)
    }

    private var borderColor: Color {
        scheme == .dark ? Color(red: 0.149, green: 0.149, blue: 0.188) : Color(red: 0.894, green: 0.894, blue: 0.906)
    }

    private var titleText: String {
        switch entry.category {
        case .todos: return zh ? "待办列表" : "Todos"
        case .inbox: return zh ? "收件箱" : "Inbox"
        case .schedule: return zh ? "日程" : "Schedule"
        }
    }

    private var todayYmd: String {
        WidgetMarkdownParser.formatYmd(entry.date, offsetDays: 0)
    }

    private var visibleTodos: [WidgetTodoEntry] {
        let today = todayYmd
        return entry.snapshot.todos.filter { t in
            let isOverdue = t.due.map { $0 < today } ?? (t.overdue == true)
            return entry.config.includeOverdueTodos || !isOverdue
        }
    }

    private var visibleEvents: [WidgetEventEntry] {
        let today = todayYmd
        return entry.snapshot.events.filter { ev in
            let endDay = String((ev.end.isEmpty ? ev.start : ev.end).prefix(10))
            return endDay.isEmpty || endDay >= today
        }
    }

    private var totalCount: Int {
        guard entry.snapshot.mode == "live", entry.config.isCategoryEnabled(entry.category) else { return 0 }
        switch entry.category {
        case .todos:
            let dropped = max(0, entry.snapshot.todos.count - visibleTodos.count)
            return max(0, entry.snapshot.todosTotalOpen - dropped)
        case .inbox: return entry.snapshot.inboxTotalCount
        case .schedule:
            let expired = max(0, entry.snapshot.events.count - visibleEvents.count)
            return max(0, entry.snapshot.eventsTotalCount - expired)
        }
    }

    private var defaultDeepLink: URL {
        let s: String
        if entry.snapshot.mode != "live" || WidgetHubFetcher.isAuthError(activeErrorCode) {
            s = "anywhereai://open?page=settings&param=server"
        } else if !entry.config.isCategoryEnabled(entry.category) {
            s = "anywhereai://open?page=settings&param=widgets"
        } else {
            switch entry.category {
            case .todos: s = "anywhereai://open?page=today"
            case .inbox: s = "anywhereai://open?page=inbox"
            case .schedule: s = "anywhereai://open?page=calendar"
            }
        }
        return URL(string: s)!
    }

    private var activeErrorCode: String? {
        entry.errorState?.code ?? entry.snapshot.lastErrorCode
    }

    var body: some View {
        let content = VStack(alignment: .leading, spacing: 6) {
            headerView
            if let code = activeErrorCode {
                errorBanner(code: code)
            }
            contentBody
            Spacer(minLength: 0)
            footerView
        }
        .padding(12)
        .widgetURL(defaultDeepLink)

        if #available(iOS 17.0, *) {
            content.containerBackground(surfaceColor, for: .widget)
        } else {
            content.background(surfaceColor)
        }
    }

    private var headerView: some View {
        HStack(spacing: 6) {
            Text(titleText)
                .font(.system(size: 13, weight: .semibold))
                .foregroundColor(primaryText)
                .lineLimit(1)

            Text("\(totalCount)")
                .font(.system(size: 10, weight: .medium))
                .foregroundColor(surfaceColor)
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(primaryText)
                .clipShape(Capsule())

            if entry.category != .inbox && !entry.config.projectFilter.isEmpty {
                Text(entry.config.projectFilterLabel.isEmpty ? entry.config.projectFilter : entry.config.projectFilterLabel)
                    .font(.system(size: 10))
                    .foregroundColor(mutedText)
                    .lineLimit(1)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .overlay(Capsule().stroke(borderColor, lineWidth: 0.7))
            }

            Spacer(minLength: 0)

            #if canImport(AppIntents)
            if #available(iOS 17.0, *) {
                Button(intent: RefreshAnywhereWidgetIntent()) {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundColor(mutedText)
                }
                .buttonStyle(.plain)
            }
            #endif
        }
    }

    private func errorBanner(code: String) -> some View {
        let isAuth = WidgetHubFetcher.isAuthError(code)
        let text = isAuth
            ? (zh ? "权限被拒或凭据失效 · 点此重连" : "Auth denied · Tap to reconnect")
            : (zh ? "刷新失败 (\(code)) · 保留上次数据" : "Refresh failed (\(code))")
        return Text(text)
            .font(.system(size: 10))
            .foregroundColor(Color(red: 0.78, green: 0.24, blue: 0.18))
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(red: 0.78, green: 0.24, blue: 0.18).opacity(0.12))
            .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    @ViewBuilder
    private var contentBody: some View {
        if entry.snapshot.mode != "live" {
            emptyState(zh ? "未连接服务器，点击打开 AnywhereAI 完成连接" : "Not connected. Tap to open AnywhereAI.")
        } else if !entry.config.isCategoryEnabled(entry.category) {
            emptyState(zh ? "该类小组件未启用，点击前往配置" : "Category disabled. Tap to configure.")
        } else {
            switch entry.category {
            case .todos:
                let items = Array(visibleTodos.prefix(maxRows))
                let today = todayYmd
                if items.isEmpty {
                    emptyState(entry.config.projectFilter.isEmpty
                        ? (zh ? "暂无未完成待办" : "No open todos")
                        : (zh ? "当前筛选项目下暂无待办" : "No todos in selected project"))
                } else {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(items) { t in
                            let isOverdue = t.due.map { $0 < today } ?? (t.overdue == true)
                            rowView(
                                dotColor: isOverdue ? .red : (t.priority == "high" ? .orange : mutedText),
                                title: t.text,
                                meta: todoMeta(t, isOverdue: isOverdue),
                                deepLink: t.deepLink
                            )
                        }
                    }
                }
            case .inbox:
                let items = Array(entry.snapshot.inbox.prefix(maxRows))
                if items.isEmpty {
                    emptyState(zh ? "收件箱已清空，暂无待处理项" : "Inbox is clear")
                } else {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(items) { it in
                            rowView(
                                dotColor: it.urgency == "blocking" ? .red : .orange,
                                title: it.title,
                                meta: inboxMeta(it),
                                deepLink: it.deepLink
                            )
                        }
                    }
                }
            case .schedule:
                let items = Array(visibleEvents.prefix(maxRows))
                if items.isEmpty {
                    emptyState(entry.config.projectFilter.isEmpty
                        ? (zh ? "当前时间范围内暂无日程" : "No upcoming events")
                        : (zh ? "当前筛选项目下暂无日程" : "No events in selected project"))
                } else {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(items) { ev in
                            rowView(
                                dotColor: ev.ongoing == true ? .green : mutedText,
                                title: ev.title,
                                meta: eventMeta(ev),
                                deepLink: ev.deepLink
                            )
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func rowView(dotColor: Color, title: String, meta: String, deepLink: String) -> some View {
        let content = HStack(alignment: .top, spacing: 6) {
            Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)
                .padding(.top, 4)
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 12))
                    .foregroundColor(primaryText)
                    .lineLimit(1)
                if !meta.isEmpty && family != .systemSmall {
                    Text(meta)
                        .font(.system(size: 10))
                        .foregroundColor(mutedText)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        if family != .systemSmall, let url = URL(string: deepLink) {
            Link(destination: url) { content }
        } else {
            content
        }
    }

    private func emptyState(_ message: String) -> some View {
        Text(message)
            .font(.system(size: 11))
            .foregroundColor(mutedText)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
            .padding(.horizontal, 6)
    }

    private var footerView: some View {
        HStack {
            Spacer()
            Text(footerTimestamp)
                .font(.system(size: 9))
                .foregroundColor(mutedText)
        }
    }

    private var footerTimestamp: String {
        guard entry.snapshot.mode == "live", entry.snapshot.generatedAt > 0 else { return "AnywhereAI" }
        let dt = Date(timeIntervalSince1970: entry.snapshot.generatedAt / 1000.0)
        let df = DateFormatter()
        df.dateFormat = "HH:mm"
        let hm = df.string(from: dt)
        return zh ? "更新于 \(hm)" : "Updated \(hm)"
    }

    private func todoMeta(_ t: WidgetTodoEntry, isOverdue: Bool) -> String {
        var parts: [String] = []
        if let due = t.due, !due.isEmpty {
            parts.append(isOverdue ? (zh ? "已逾期 \(due)" : "Overdue \(due)") : due)
        }
        if let proj = t.project, !proj.isEmpty { parts.append(proj) }
        return parts.joined(separator: " · ")
    }

    private func inboxMeta(_ i: WidgetInboxEntry) -> String {
        var parts = [i.urgency == "blocking" ? (zh ? "阻塞" : "Blocking") : (zh ? "待处理" : "Pending")]
        if let sub = i.subtitle, !sub.isEmpty { parts.append(sub) }
        else if let src = i.source, !src.isEmpty { parts.append(src) }
        return parts.joined(separator: " · ")
    }

    private func eventMeta(_ e: WidgetEventEntry) -> String {
        let day = String(e.start.prefix(10))
        let today = todayYmd
        let dayPrefix = day == today ? (zh ? "今天" : "Today") : String(day.suffix(5))
        let timeStr: String
        if e.allDay == true {
            timeStr = zh ? "全天" : "All day"
        } else if e.start.count >= 16 {
            let s = String(e.start.dropFirst(11).prefix(5))
            let endHm = e.end.count >= 16 ? String(e.end.dropFirst(11).prefix(5)) : ""
            timeStr = endHm.isEmpty ? s : "\(s)–\(endHm)"
        } else {
            timeStr = ""
        }
        var parts = ["\(dayPrefix) \(timeStr)".trimmingCharacters(in: .whitespaces)]
        if let loc = e.location, !loc.isEmpty { parts.append(loc) }
        else if let proj = e.project, !proj.isEmpty { parts.append(proj) }
        return parts.joined(separator: " · ")
    }
}

// MARK: - Widget Definitions & Bundle

private func widgetGalleryIsZh() -> Bool {
    let pref = Locale.preferredLanguages.first?.lowercased() ?? "zh"
    return pref.hasPrefix("zh")
}

struct AnywhereTodoWidget: Widget {
    let kind: String = "AnywhereTodoWidget"

    var body: some WidgetConfiguration {
        let zh = widgetGalleryIsZh()
        return StaticConfiguration(kind: kind, provider: AnywhereTimelineProvider(category: .todos)) { entry in
            AnywhereWidgetView(entry: entry)
        }
        .configurationDisplayName(zh ? "待办列表" : "Todos")
        .description(zh ? "不打开 App 在主屏幕查看未完成待办与逾期事项。" : "View open and overdue todos right on your Home Screen.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

struct AnywhereInboxWidget: Widget {
    let kind: String = "AnywhereInboxWidget"

    var body: some WidgetConfiguration {
        let zh = widgetGalleryIsZh()
        return StaticConfiguration(kind: kind, provider: AnywhereTimelineProvider(category: .inbox)) { entry in
            AnywhereWidgetView(entry: entry)
        }
        .configurationDisplayName(zh ? "收件箱" : "Inbox")
        .description(zh ? "在主屏幕查看待审批、待回答、待验收与信息源候选。" : "Check pending approvals, questions, reviews, and source candidates.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

struct AnywhereScheduleWidget: Widget {
    let kind: String = "AnywhereScheduleWidget"

    var body: some WidgetConfiguration {
        let zh = widgetGalleryIsZh()
        return StaticConfiguration(kind: kind, provider: AnywhereTimelineProvider(category: .schedule)) { entry in
            AnywhereWidgetView(entry: entry)
        }
        .configurationDisplayName(zh ? "日程" : "Schedule")
        .description(zh ? "在主屏幕查看今日及未来几天的日程安排。" : "See today's and upcoming events on your Home Screen.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

@main
struct AnywhereAIWidgetBundle: WidgetBundle {
    var body: some Widget {
        AnywhereTodoWidget()
        AnywhereInboxWidget()
        AnywhereScheduleWidget()
    }
}
