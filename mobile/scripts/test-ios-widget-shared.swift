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

        // 5. Regression M1: deepLink query encoding escapes &, =, +, spaces cleanly (RFC 3986)
        let specialDocs: [WidgetMarkdownParser.RawDoc] = [
            .init(path: "projects/r&d/a+b=c", body: """
            ---
            type: project
            ---
            # R&D Plan

            - [ ] Check query encoding @due(2026-12-02) <!-- todo:t_enc -->
            """),
            .init(path: "calendar/2026-12", body: """
            ---
            type: calendar
            ---
            - 2026-12-02 11:00-12:00 Special Event <!-- event:ev&1=a+b status=confirmed -->
            """)
        ]
        let allCfg = WidgetConfig.default
        let specialSnap = WidgetMarkdownParser.buildSnapshot(
            docs: specialDocs,
            liveInboxObject: nil,
            extractionObject: nil,
            config: allCfg,
            lang: "en",
            theme: "light",
            hubOrigin: "https://hub.example.com",
            source: "background",
            now: now
        )
        expect(specialSnap.todos.count == 1, "special doc todo parsed")
        let todoDeep = specialSnap.todos[0].deepLink
        let todoComps = URLComponents(string: todoDeep)
        let todoParam = todoComps?.queryItems?.first(where: { $0.name == "param" })?.value
        expect(todoParam == "projects/r&d/a+b=c", "todo deepLink param preserves &, +, = cleanly (got: \(todoDeep))")
        expect(!todoDeep.contains("r&d"), "raw ampersand must be percent-encoded in deepLink (got: \(todoDeep))")

        expect(specialSnap.events.count == 1, "special event parsed")
        let evDeep = specialSnap.events[0].deepLink
        let evComps = URLComponents(string: evDeep)
        let evParam = evComps?.queryItems?.first(where: { $0.name == "param" })?.value
        expect(evParam == "ev&1=a+b", "event deepLink param preserves &, +, = cleanly (got: \(evDeep))")

        // 6. Regression M2: partial/sparse JSON decodes safely with defaults instead of failing with keyNotFound
        let sparseCfgData = #"{"configured":true,"projectFilter":"projects/alpha"}"#.data(using: .utf8)!
        let decodedSparseCfg = try? JSONDecoder().decode(WidgetConfig.self, from: sparseCfgData)
        expect(decodedSparseCfg != nil, "sparse WidgetConfig JSON decodes without keyNotFound")
        expect(decodedSparseCfg?.configured == true && decodedSparseCfg?.scheduleDays == 3 && decodedSparseCfg?.maxItems == 8, "sparse WidgetConfig applies defaults")

        let sparseSnapData = #"{"mode":"live","generatedAt":1764641000000,"todos":[]}"#.data(using: .utf8)!
        let decodedSparseSnap = try? JSONDecoder().decode(WidgetSnapshot.self, from: sparseSnapData)
        expect(decodedSparseSnap != nil, "sparse WidgetSnapshot JSON decodes without keyNotFound")
        expect(decodedSparseSnap?.mode == "live" && decodedSparseSnap?.lang == "zh", "sparse WidgetSnapshot applies defaults")

        // 7. Regression M3: WidgetHubFetcher refuses HTTP 302 redirect (prevents Bearer token leakage)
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
            // Accept up to 2 connections with short poll timeout so redirect attempt would be caught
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
                if firstLine.contains("/api/v1/docs/sync") {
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
            config: allCfg,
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

        print("PASS: iOS WidgetShared Swift tests (all assertions succeeded)")
    }
}
