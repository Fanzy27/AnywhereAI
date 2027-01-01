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

        // 2. Structured JSON API parsing (post-Markdown-parser retirement)
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        let now = df.date(from: "2026-12-02T10:30:00")!

        let dailySummary: [String: Any] = [
            "schemaVersion": "daily-summary/1",
            "todayYmd": "2026-12-02",
            "todos": [
                ["id": "td_1", "title": "逾期任务", "state": "todo", "done": false, "priority": "p3", "dueDate": "2026-11-30", "projectId": "projects/alpha", "sensitivity": "public", "deepLink": "#/today?todo=td_1"],
                ["id": "td_2", "title": "高优今日任务", "state": "doing", "done": false, "priority": "p0", "dueDate": "2026-12-02", "projectId": "projects/alpha", "sensitivity": "public", "deepLink": "#/today?todo=td_2"],
                ["id": "td_beta", "title": "Beta task", "state": "todo", "done": false, "dueDate": "2026-12-02", "projectId": "projects/beta", "sensitivity": "public", "deepLink": "#/today?todo=td_beta"],
                ["id": "td_sealed", "title": "Sealed secret", "state": "todo", "done": false, "dueDate": "2026-12-02", "projectId": "projects/alpha", "sensitivity": "sealed", "deepLink": "#/today?todo=td_sealed"]
            ],
            "events": [
                ["id": "ev_1", "title": "Alpha 发版日", "startAt": "2026-12-02", "endAt": "2026-12-02", "allDay": true, "projectId": "projects/alpha", "status": "confirmed", "sensitivity": "public", "deepLink": "#/calendar?event=ev_1"],
                ["id": "ev_2", "title": "组会", "startAt": "2026-12-02T10:00", "endAt": "2026-12-02T11:00", "allDay": false, "location": "会议室A", "projectId": "projects/alpha", "status": "confirmed", "sensitivity": "public", "deepLink": "#/calendar?event=ev_2"],
                ["id": "ev_3", "title": "已取消", "startAt": "2026-12-02T14:00", "allDay": false, "projectId": "projects/alpha", "status": "cancelled", "sensitivity": "public"],
                ["id": "ev_4", "title": "远期", "startAt": "2026-12-20T09:00", "allDay": false, "projectId": "projects/alpha", "status": "confirmed", "sensitivity": "public"]
            ]
        ]

        let hitlPending: [String: Any] = [
            "appRequests": [[
                "sessionId": "ses_1",
                "requestId": "req_1",
                "kind": "approval",
                "action": "运行脚本"
            ]],
            "confirmations": [[
                "id": "cf_1",
                "privacy": "private",
                "sessionTitle": "私密内容",
                "reason": "停止会话"
            ]]
        ]

        let widgetsSummary: [String: Any] = [
            "cards": [[
                "widgetId": "inbox.pending",
                "id": "acceptance:acc_1",
                "title": "待验收卡片",
                "subtitle": "acceptance",
                "badge": ["text": "review", "tone": "warn"],
                "deepLink": "#/inbox/acc_1"
            ]]
        ]

        let snap = WidgetHubFetcher.buildSnapshotFromStructuredJson(
            dailySummary: dailySummary,
            hitlPending: hitlPending,
            widgetsSummary: widgetsSummary,
            config: cfg,
            lang: "zh",
            theme: "dark",
            hubOrigin: "https://hub.example.com",
            source: "background",
            now: now
        )

        expect(snap.mode == "live", "snapshot mode is live")
        expect(snap.todosTotalOpen == 2 && snap.todos.map(\.id) == ["td_1", "td_2"], "alpha todos parsed & sealed excluded")
        expect(snap.todos[0].overdue == true && snap.todos[1].priority == "high", "overdue flag & priority mapped")
        expect(snap.eventsTotalCount == 2 && snap.events.map(\.id) == ["ev_1", "ev_2"], "events filtered & cancelled/distant excluded")
        expect(snap.events[1].location == "会议室A", "event location preserved")
        expect(snap.inboxTotalCount == 3 && snap.inboxBlockingCount == 2, "HITL + inbox cards aggregated")
        expect(snap.inbox.contains(where: { $0.id == "conf:cf_1" && !$0.title.contains("私密内容") }), "private confirmation title shielded")

        // 3. Shared store persistence & credential wipe
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("aa-widget-swift-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmp) }

        let store = WidgetSharedStore(directory: tmp)
        expect(store.saveConfig(cfg), "saveConfig succeeds")
        expect(store.saveCredentials(WidgetHubCredentials(url: "https://hub.example.com", token: "tok_abc")), "saveCredentials succeeds")
        expect(store.saveSnapshot(snap, clearError: true), "saveSnapshot succeeds")
        expect(store.loadSnapshot().todos.count == 2, "loadSnapshot round-trips")

        store.clearCredentials()
        expect(store.loadCredentials() == nil, "clearCredentials removes token")
        expect(store.loadSnapshot().mode == "disconnected", "clearCredentials wipes cached snapshot")

        // 4. Regression M3: WidgetHubFetcher refuses HTTP 302 redirect (prevents Bearer token leakage)
        let srvFd = socket(AF_INET, SOCK_STREAM, 0)
        expect(srvFd >= 0, "create local loopback socket")
        var reuse: Int32 = 1
        setsockopt(srvFd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(srvFd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        expect(bindRes == 0 && listen(srvFd, 4) == 0, "bind & listen loopback socket")
        var boundAddr = sockaddr_in()
        var boundLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(srvFd, $0, &boundLen)
            }
        }
        let port = Int(UInt16(bigEndian: boundAddr.sin_port))
        let reqCountLock = NSLock()
        var reqPaths: [String] = []
        let acceptGroup = DispatchGroup()
        acceptGroup.enter()
        DispatchQueue.global().async {
            defer { acceptGroup.leave() }
            var pfd = pollfd(fd: srvFd, events: Int16(POLLIN), revents: 0)
            for _ in 0..<2 {
                if poll(&pfd, 1, 1200) <= 0 { break }
                let clientFd = accept(srvFd, nil, nil)
                if clientFd < 0 { break }
                var buf = [UInt8](repeating: 0, count: 4096)
                let n = read(clientFd, &buf, buf.count)
                let reqStr = n > 0 ? String(bytes: buf[0..<n], encoding: .utf8) ?? "" : ""
                let firstLine = reqStr.split(separator: "\r\n").first.map(String.init) ?? ""
                reqCountLock.lock()
                reqPaths.append(firstLine)
                reqCountLock.unlock()
                let resp: String
                if firstLine.contains("/api/v1/daily/summary") {
                    resp = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:\(port)/stolen\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else {
                    resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                }
                let bytes = Array(resp.utf8)
                _ = write(clientFd, bytes, bytes.count)
                close(clientFd)
            }
        }

        let redirSem = DispatchSemaphore(value: 0)
        var redirRes: WidgetHubFetcher.FetchResult?
        WidgetHubFetcher.fetch(
            hubUrl: "http://127.0.0.1:\(port)",
            token: "tok_secret_no_redirect",
            config: WidgetConfig.default,
            previousSnapshot: snap,
            timeoutSeconds: 3
        ) { res in
            redirRes = res
            redirSem.signal()
        }
        redirSem.wait()
        close(srvFd)
        _ = acceptGroup.wait(timeout: .now() + 2)
        expect(redirRes?.ok == false, "302 redirect must fail instead of following")
        expect(reqPaths.allSatisfy { !$0.contains("/stolen") }, "Bearer token must NEVER be sent to redirect target (paths: \(reqPaths))")

        // 5. Regression D2-P1-4: iOS deep-link allowlist & private appRequest masking
        expect(
            WidgetSharedHelpers.sanitizeDeepLink("anywhereai://open?page=evil&x=1", fallbackPage: "today") == "anywhereai://open?page=today",
            "sanitizeDeepLink rejects disallowed page inside anywhereai://open?"
        )
        expect(
            WidgetSharedHelpers.sanitizeDeepLink("#/inbox/acc_9?tab=detail", fallbackPage: "inbox") == "anywhereai://open?page=inbox&param=acc_9&tab=detail",
            "sanitizeDeepLink preserves query string alongside path param"
        )
        let privHitl: [String: Any] = [
            "appRequests": [[
                "sessionId": "ses_s",
                "requestId": "req_s",
                "kind": "question",
                "privacy": "sensitive",
                "action": "Top Secret Prompt",
                "detail": "Sensitive detail"
            ]]
        ]
        let privSnap = WidgetHubFetcher.buildSnapshotFromStructuredJson(
            dailySummary: nil,
            hitlPending: privHitl,
            widgetsSummary: nil,
            config: cfg,
            lang: "en",
            theme: "dark",
            hubOrigin: "https://hub.example.com",
            source: "background",
            now: now
        )
        expect(privSnap.inbox.count == 1 && !privSnap.inbox[0].title.contains("Top Secret") && privSnap.inbox[0].subtitle == nil, "sensitive appRequest title/detail must be masked on iOS widget")

        print("PASS: iOS WidgetShared Swift tests (structured JSON API, Markdown parser retired)")
    }
}
