import Foundation

func expect(_ cond: @autoclosure () -> Bool, _ msg: String) {
    if !cond() {
        fputs("FAIL: \(msg)\n", stderr)
        exit(1)
    }
}

@main
enum WidgetSharedTestMain {
    static func main() throws {
        // 1. Config normalization
        let cfg = WidgetConfig(
            version: 1,
            configured: true,
            promptDismissed: true,
            enabledCategories: [],
            defaultCategory: "bogus",
            projectFilter: " projects/alpha ",
            projectFilterLabel: "",
            scheduleDays: 99,
            maxItems: 42,
            refreshIntervalMinutes: 7,
            includeOverdueTodos: true
        ).normalized()

        expect(cfg.enabledCategories == ["todos"], "empty categories falls back to todos")
        expect(cfg.defaultCategory == "todos", "invalid default falls back")
        expect(cfg.projectFilter == "projects/alpha", "projectFilter trimmed")
        expect(cfg.projectFilterLabel == "projects/alpha", "projectFilterLabel defaults to filter")
        expect(cfg.scheduleDays == 3 && cfg.maxItems == 8 && cfg.refreshIntervalMinutes == 30, "out-of-range numeric options normalized")

        // 2. Markdown & inbox parser parity
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        let now = df.date(from: "2026-12-02T10:30:00")!

        let docs: [WidgetMarkdownParser.RawDoc] = [
            .init(path: "projects/alpha", body: """
            ---
            type: project
            ---
            # Alpha App

            - [ ] 逾期任务 @due(2026-11-30) @prio(low) <!-- todo:t1 by=human -->
            - [ ] 高优今日任务 [[projects/alpha/spec|详情]] @due(2026-12-02) @prio(high) <!-- todo:t2 by=agent -->
            - [x] 已完成任务 @due(2026-12-01) <!-- todo:t3 -->
            ```
            - [ ] 假代码块任务 @due(2026-12-01)
            ```
            """),
            .init(path: "projects/beta", body: "---\ntype: project\n---\n# Beta Lab\n\n- [ ] Beta task @due(2026-12-02)\n"),
            .init(path: "sealed/secret", body: "---\ntype: project\n---\n# Secret\n\n- [ ] Hidden @due(2026-12-02)\n"),
            .init(path: "calendar/2026-12", body: """
            ---
            type: calendar
            ---
            - 2026-12-02 all-day Alpha 发版日 @project(Alpha App) <!-- event:e1 status=confirmed -->
            - 2026-12-02 10:00-11:00 组会 @loc(会议室A) @project(Alpha App) <!-- event:e2 status=confirmed -->
            - 2026-12-02 14:00-15:00 已取消 @project(Alpha App) <!-- event:e3 status=cancelled -->
            - 2026-12-20 09:00-10:00 远期 @project(Alpha App) <!-- event:e4 status=confirmed -->
            """)
        ]

        let liveInbox: [String: Any] = [
            "items": [[
                "sessionId": "ses_1",
                "requestId": "req_1",
                "kind": "approval",
                "action": "运行脚本",
                "askedAt": 1764641000000.0
            ]]
        ]
        let extractionInbox: [String: Any] = [
            "confirmations": [[
                "id": "cf_1",
                "privacy": "private",
                "sessionTitle": "私密内容",
                "reason": "停止会话",
                "createdAt": 1764642000000.0
            ]],
            "candidates": [
                ["id": "cd_1", "status": "pending", "kind": "todo", "title": "微信候选", "sourceId": "wechat", "createdAt": 1764641200000.0],
                ["id": "cd_skip", "status": "pending", "kind": "task", "title": "应跳过", "sourceId": "wechat", "createdAt": 1764641300000.0]
            ]
        ]

        let snap = WidgetMarkdownParser.buildSnapshot(
            docs: docs,
            liveInboxObject: liveInbox,
            extractionObject: extractionInbox,
            config: cfg,
            lang: "zh",
            theme: "dark",
            hubOrigin: "https://hub.example.com",
            source: "background",
            now: now
        )

        expect(snap.mode == "live", "snapshot mode is live")
        expect(snap.projects.map(\.path) == ["projects/alpha", "projects/beta"], "sealed project excluded")
        expect(snap.todosTotalOpen == 2 && snap.todos.map(\.id) == ["t1", "t2"], "alpha todos parsed & sorted")
        expect(snap.todos[0].overdue == true && snap.todos[1].text == "高优今日任务", "overdue flag & wikilink stripped")
        expect(snap.eventsTotalCount == 2 && snap.events.map(\.id) == ["e1", "e2"], "events filtered & all-day first")
        expect(snap.events[1].ongoing == true && snap.events[1].location == "会议室A", "ongoing & location parsed")
        expect(snap.inboxTotalCount == 3 && snap.inboxBlockingCount == 2, "inbox parsed and task candidate skipped")
        expect(snap.inbox.contains(where: { $0.id == "conf:cf_1" && !$0.title.contains("私密内容") }), "private session title shielded")

        // 3. Shared store persistence & credential wipe
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("aa-widget-swift-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmp) }

        let store = WidgetSharedStore(directory: tmp)
        expect(store.isAppGroupAvailable, "custom temp store directory available")
        expect(store.saveConfig(cfg), "saveConfig succeeds")
        expect(store.loadConfig().projectFilter == "projects/alpha", "loadConfig round-trips")
        expect(store.saveCredentials(WidgetHubCredentials(url: "https://hub.example.com", token: "tok_abc")), "saveCredentials succeeds")
        expect(store.saveSnapshot(snap, clearError: true), "saveSnapshot succeeds")
        expect(store.loadSnapshot().todos.count == 2, "loadSnapshot round-trips")

        store.clearCredentials()
        expect(store.loadCredentials() == nil, "clearCredentials removes token")
        expect(store.loadSnapshot().mode == "disconnected" && store.loadSnapshot().todos.isEmpty, "clearCredentials wipes cached snapshot")

        // 4. Fetcher rejects missing credentials without leaking tokens
        let sem = DispatchSemaphore(value: 0)
        var authErrCode: String?
        WidgetHubFetcher.fetch(hubUrl: "", token: "", config: cfg, previousSnapshot: snap) { res in
            authErrCode = res.errorCode
            expect(!res.ok, "empty credentials fail")
            expect(res.snapshot.todos.count == 2, "previous snapshot preserved on failure")
            sem.signal()
        }
        sem.wait()
        expect(authErrCode == "E_UNAUTHENTICATED", "missing credentials mapped to E_UNAUTHENTICATED")

        print("PASS: iOS WidgetShared Swift tests (all assertions succeeded)")
    }
}
