import Foundation

/// Native `URLSession` Hub fetcher used by iOS `WidgetKit` (`TimelineProvider`) and `AnywhereWidgetPlugin.refreshNow()`
/// to pull structured JSON Daily Todos, Schedule, and Kernel HITL / Inbox summaries directly from AnywhereAI Hub.
///
/// Phase 3: Legacy 573-line `WidgetMarkdownParser.swift` has been retired — iOS now consumes
/// `anywhere.daily` (`/api/v1/daily/summary`) and microkernel HITL (`/api/v1/hitl/pending`, `/api/v1/widgets/summary`).
public enum WidgetHubFetcher {
    public struct FetchResult {
        public let ok: Bool
        public let snapshot: WidgetSnapshot
        public let errorCode: String?
        public let errorMessage: String?
    }

    private static let maxBodyBytes = 4 * 1024 * 1024

    private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            // Never auto-follow redirects with Authorization: Bearer attached.
            completionHandler(nil)
        }
    }

    public static func isAuthError(_ code: String?) -> Bool {
        code == "E_UNAUTHENTICATED" || code == "E_TOKEN_REVOKED" || code == "E_FORBIDDEN"
    }

    public static func buildSnapshotFromStructuredJson(
        dailySummary: [String: Any]?,
        hitlPending: [String: Any]?,
        widgetsSummary: [String: Any]?,
        config: WidgetConfig,
        lang: String,
        theme: String,
        hubOrigin: String,
        source: String,
        now: Date = Date()
    ) -> WidgetSnapshot {
        let today = WidgetSharedHelpers.formatYmd(now, offsetDays: 0)
        let lastDay = WidgetSharedHelpers.formatYmd(now, offsetDays: max(0, config.scheduleDays - 1))
        let maxItems = max(1, min(config.maxItems, 50))
        var projectSet = Set<String>()
        var projects: [WidgetProjectOption] = []

        // 1. Parse structured SQL todos from `anywhere.daily` (`/api/v1/daily/summary`)
        var todos: [WidgetTodoEntry] = []
        if let rawTodos = dailySummary?["todos"] as? [[String: Any]] {
            for item in rawTodos {
                let sensitivity = (item["sensitivity"] as? String ?? "public").lowercased()
                if sensitivity == "sealed" { continue }
                guard let id = item["id"] as? String, !id.isEmpty,
                      let title = item["title"] as? String, !title.isEmpty else { continue }
                let due = item["dueDate"] as? String
                let isOverdue = due.map { $0 < today } ?? false
                let project = item["projectId"] as? String
                if let p = project, !p.isEmpty, !projectSet.contains(p) {
                    projectSet.insert(p)
                    projects.append(WidgetProjectOption(path: p, title: p))
                }
                if !config.includeOverdueTodos && isOverdue { continue }
                if !WidgetSharedHelpers.matchesProject(
                    filter: config.projectFilter,
                    label: config.projectFilterLabel,
                    project: project,
                    projectPath: project,
                    docPath: nil
                ) { continue }
                let rawPrio = (item["priority"] as? String)?.lowercased()
                let mappedPrio: String? = (rawPrio == "p0" || rawPrio == "p1") ? "high" : (rawPrio == "p2" ? "medium" : (rawPrio == "p3" ? "low" : rawPrio))
                todos.append(WidgetTodoEntry(
                    id: id,
                    text: title,
                    due: due,
                    overdue: isOverdue,
                    priority: mappedPrio,
                    project: project,
                    projectPath: project,
                    docPath: "daily/sql",
                    by: nil,
                    state: item["state"] as? String,
                    deepLink: WidgetSharedHelpers.sanitizeDeepLink(item["deepLink"] as? String, fallbackPage: "today")
                ))
            }
        }
        let todosTotalOpen = todos.count

        // 2. Parse structured SQL events from `anywhere.daily` (`/api/v1/daily/summary`)
        var events: [WidgetEventEntry] = []
        if let rawEvents = dailySummary?["events"] as? [[String: Any]] {
            for item in rawEvents {
                let sensitivity = (item["sensitivity"] as? String ?? "public").lowercased()
                if sensitivity == "sealed" { continue }
                guard let id = item["id"] as? String, !id.isEmpty,
                      let title = item["title"] as? String, !title.isEmpty,
                      let startAt = item["startAt"] as? String, !startAt.isEmpty else { continue }
                let status = (item["status"] as? String ?? "confirmed").lowercased()
                if status == "cancelled" { continue }
                let endAt = (item["endAt"] as? String) ?? startAt
                let startDay = String(startAt.prefix(10))
                let endDay = String(endAt.prefix(10))
                if !endDay.isEmpty && endDay < today { continue }
                if !startDay.isEmpty && startDay > lastDay { continue }
                let project = item["projectId"] as? String
                if let p = project, !p.isEmpty, !projectSet.contains(p) {
                    projectSet.insert(p)
                    projects.append(WidgetProjectOption(path: p, title: p))
                }
                if !WidgetSharedHelpers.matchesProject(
                    filter: config.projectFilter,
                    label: config.projectFilterLabel,
                    project: project,
                    projectPath: project,
                    docPath: nil
                ) { continue }
                events.append(WidgetEventEntry(
                    id: id,
                    title: title,
                    start: startAt,
                    end: endAt,
                    allDay: (item["allDay"] as? Bool) == true,
                    ongoing: false,
                    location: item["location"] as? String,
                    project: project,
                    status: status,
                    deepLink: WidgetSharedHelpers.sanitizeDeepLink(item["deepLink"] as? String, fallbackPage: "calendar")
                ))
            }
        }
        let eventsTotalCount = events.count

        // 3. Parse Kernel HITL (`/api/v1/hitl/pending`) + optional `inbox.pending` cards from `/api/v1/widgets/summary`
        var inbox: [WidgetInboxEntry] = []
        var blockingCount = 0
        if let appReqs = hitlPending?["appRequests"] as? [[String: Any]] {
            for req in appReqs {
                guard let reqId = req["requestId"] as? String,
                      let sessionId = req["sessionId"] as? String else { continue }
                let privacy = (req["privacy"] as? String ?? "normal").lowercased()
                let title: String
                let subtitle: String?
                if privacy == "normal" {
                    title = (req["action"] as? String) ?? (req["title"] as? String) ?? (lang == "en" ? "Approval required" : "待你审批")
                    subtitle = req["detail"] as? String
                } else {
                    title = lang == "en" ? "Private approval required" : "隐私会话待处理"
                    subtitle = nil
                }
                blockingCount += 1
                inbox.append(WidgetInboxEntry(
                    id: "req:\(reqId)",
                    kind: (req["kind"] as? String) ?? "approval",
                    urgency: "blocking",
                    title: title,
                    subtitle: subtitle,
                    source: "kernel.hitl",
                    createdAt: nil,
                    deepLink: "anywhereai://open?page=chat&param=\(WidgetSharedHelpers.encodeQueryValue(sessionId))"
                ))
            }
        }
        if let confs = hitlPending?["confirmations"] as? [[String: Any]] {
            for cf in confs {
                guard let id = cf["id"] as? String else { continue }
                let privacy = (cf["privacy"] as? String ?? "normal").lowercased()
                let title = privacy == "normal"
                    ? ((cf["reason"] as? String) ?? (cf["sessionTitle"] as? String) ?? "Action confirmation")
                    : (lang == "en" ? "Private confirmation" : "隐私会话确认")
                blockingCount += 1
                let sessId = cf["sessionId"] as? String
                let dl = sessId.map { "anywhereai://open?page=chat&param=\(WidgetSharedHelpers.encodeQueryValue($0))" } ?? "anywhereai://open?page=chat"
                inbox.append(WidgetInboxEntry(
                    id: "conf:\(id)",
                    kind: "confirmation",
                    urgency: "blocking",
                    title: title,
                    subtitle: nil,
                    source: "kernel.hitl",
                    createdAt: nil,
                    deepLink: dl
                ))
            }
        }
        if let leases = hitlPending?["waitingHumanLease"] as? [[String: Any]] {
            for lease in leases {
                guard let id = lease["id"] as? String,
                      let sessId = lease["sessionId"] as? String else { continue }
                blockingCount += 1
                inbox.append(WidgetInboxEntry(
                    id: "lease:\(id)",
                    kind: "human_lease",
                    urgency: "blocking",
                    title: (lease["title"] as? String) ?? (lang == "en" ? "Waiting for human" : "等待人工接管"),
                    subtitle: nil,
                    source: "kernel.hitl",
                    createdAt: nil,
                    deepLink: "anywhereai://open?page=chat&param=\(WidgetSharedHelpers.encodeQueryValue(sessId))"
                ))
            }
        }
        if let cards = widgetsSummary?["cards"] as? [[String: Any]] {
            for card in cards {
                guard (card["widgetId"] as? String) == "inbox.pending",
                      let id = card["id"] as? String,
                      let title = card["title"] as? String else { continue }
                let badge = card["badge"] as? [String: Any]
                let tone = (badge?["tone"] as? String) ?? "info"
                let urgency = (tone == "alert") ? "blocking" : "pending"
                if urgency == "blocking" { blockingCount += 1 }
                inbox.append(WidgetInboxEntry(
                    id: id,
                    kind: (card["subtitle"] as? String) ?? "acceptance",
                    urgency: urgency,
                    title: title,
                    subtitle: card["subtitle"] as? String,
                    source: "anywhere.inbox",
                    createdAt: nil,
                    deepLink: WidgetSharedHelpers.sanitizeDeepLink(card["deepLink"] as? String, fallbackPage: "inbox")
                ))
            }
        }

        var snap = WidgetSnapshot()
        snap.mode = "live"
        snap.generatedAt = now.timeIntervalSince1970 * 1000.0
        snap.source = source
        snap.lang = lang == "en" ? "en" : "zh"
        snap.theme = theme
        snap.hubOrigin = hubOrigin
        snap.todos = Array(todos.prefix(maxItems))
        snap.todosTotalOpen = todosTotalOpen
        snap.events = Array(events.prefix(maxItems))
        snap.eventsTotalCount = eventsTotalCount
        snap.inbox = Array(inbox.prefix(maxItems))
        snap.inboxBlockingCount = blockingCount
        snap.inboxTotalCount = inbox.count
        snap.projects = projects.sorted { $0.path < $1.path }
        return snap
    }

    public static func fetch(
        hubUrl rawUrl: String,
        token: String,
        config: WidgetConfig,
        previousSnapshot: WidgetSnapshot,
        source: String = "background",
        timeoutSeconds: TimeInterval = 12,
        now: Date = Date(),
        completion: @escaping (FetchResult) -> Void
    ) {
        let base = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let baseParsed = URL(string: base),
              let scheme = baseParsed.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              baseParsed.user == nil,
              baseParsed.password == nil,
              !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            completion(failPreserving(previousSnapshot, code: "E_UNAUTHENTICATED", message: "No valid hub credentials", now: now))
            return
        }

        let origin: String
        if let host = baseParsed.host {
            let portPart = baseParsed.port.map { ":\($0)" } ?? ""
            origin = "\(scheme)://\(host)\(portPart)"
        } else {
            origin = base
        }

        let sessionCfg = URLSessionConfiguration.ephemeral
        sessionCfg.timeoutIntervalForRequest = timeoutSeconds
        sessionCfg.timeoutIntervalForResource = timeoutSeconds
        sessionCfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: sessionCfg, delegate: NoRedirectDelegate(), delegateQueue: nil)
        let finish: (FetchResult) -> Void = { result in
            session.finishTasksAndInvalidate()
            completion(result)
        }

        let todayYmd = WidgetSharedHelpers.formatYmd(now, offsetDays: 0)
        let isRedirectCode: (String?) -> Bool = { code in
            guard let c = code else { return false }
            return c.hasPrefix("E_HTTP_3")
        }
        let isDailyDisabledOrMissing: (HttpJsonResult) -> Bool = { res in
            res.status == 404 || res.errorCode == "E_NOT_FOUND" || res.errorCode == "E_PLUGIN_DISABLED"
        }

        // 1. Structured JSON Daily API (`/api/v1/daily/summary`) — ONLY 404 (`E_NOT_FOUND`/`E_PLUGIN_DISABLED`)
        // degrades gracefully when `anywhere.daily` is disabled; 5xx/429/3xx/auth/network fail & preserve cache.
        getJson(session: session, urlString: "\(base)/api/v1/daily/summary?limit=50&today=\(todayYmd)", token: token) { dailyRes in
            if let code = dailyRes.errorCode, !isDailyDisabledOrMissing(dailyRes) {
                finish(failPreserving(previousSnapshot, code: code, message: dailyRes.errorMessage ?? code, now: now))
                return
            }
            // 2. Permanent Kernel HITL (`/api/v1/hitl/pending`)
            getJson(session: session, urlString: "\(base)/api/v1/hitl/pending?limit=50", token: token) { hitlRes in
                if isAuthError(hitlRes.errorCode) || isRedirectCode(hitlRes.errorCode) {
                    finish(failPreserving(previousSnapshot, code: hitlRes.errorCode!, message: hitlRes.errorMessage ?? "Unauthorized", now: now))
                    return
                }
                // 3. Unified Widget Summary (`/api/v1/widgets/summary`)
                getJson(session: session, urlString: "\(base)/api/v1/widgets/summary?widgets=inbox.pending,daily.todos,daily.schedule&limit=30", token: token) { widgetsRes in
                    if isAuthError(widgetsRes.errorCode) || isRedirectCode(widgetsRes.errorCode) {
                        finish(failPreserving(previousSnapshot, code: widgetsRes.errorCode!, message: widgetsRes.errorMessage ?? "Unauthorized", now: now))
                        return
                    }
                    if dailyRes.json == nil && hitlRes.json == nil && widgetsRes.json == nil {
                        let code = dailyRes.errorCode ?? hitlRes.errorCode ?? "E_NETWORK"
                        let msg = dailyRes.errorMessage ?? hitlRes.errorMessage ?? "Failed to fetch structured widget summary"
                        finish(failPreserving(previousSnapshot, code: code, message: msg, now: now))
                        return
                    }
                    let snap = buildSnapshotFromStructuredJson(
                        dailySummary: dailyRes.json,
                        hitlPending: hitlRes.json,
                        widgetsSummary: widgetsRes.json,
                        config: config,
                        lang: previousSnapshot.lang,
                        theme: previousSnapshot.theme,
                        hubOrigin: origin,
                        source: source,
                        now: now
                    )
                    finish(FetchResult(ok: true, snapshot: snap, errorCode: nil, errorMessage: nil))
                }
            }
        }
    }

    private struct HttpJsonResult {
        let status: Int
        let json: [String: Any]?
        let errorCode: String?
        let errorMessage: String?
    }

    private static func getJson(
        session: URLSession,
        urlString: String,
        token: String,
        completion: @escaping (HttpJsonResult) -> Void
    ) {
        guard let url = URL(string: urlString) else {
            completion(HttpJsonResult(status: 0, json: nil, errorCode: "E_VALIDATION", errorMessage: "Invalid URL"))
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let task = session.dataTask(with: req) { data, response, error in
            if let nsErr = error as NSError? {
                let code = nsErr.code == NSURLErrorTimedOut ? "E_TIMEOUT" : "E_NETWORK"
                completion(HttpJsonResult(status: 0, json: nil, errorCode: code, errorMessage: sanitize(nsErr.localizedDescription)))
                return
            }
            guard let http = response as? HTTPURLResponse else {
                completion(HttpJsonResult(status: 0, json: nil, errorCode: "E_NETWORK", errorMessage: "No HTTP response"))
                return
            }
            if let data, data.count > maxBodyBytes {
                completion(HttpJsonResult(status: http.statusCode, json: nil, errorCode: "E_NETWORK", errorMessage: "Response exceeds 4 MiB limit"))
                return
            }
            let parsed = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            if (200..<300).contains(http.statusCode) {
                if let parsed {
                    completion(HttpJsonResult(status: http.statusCode, json: parsed, errorCode: nil, errorMessage: nil))
                } else {
                    completion(HttpJsonResult(status: http.statusCode, json: nil, errorCode: "E_PARSE", errorMessage: "Invalid JSON payload"))
                }
                return
            }
            let serverCode = (parsed?["error"] as? [String: Any])?["code"] as? String ?? parsed?["code"] as? String
            switch http.statusCode {
            case 401:
                completion(HttpJsonResult(status: http.statusCode, json: nil, errorCode: serverCode ?? "E_UNAUTHENTICATED", errorMessage: "HTTP 401 Unauthorized"))
            case 403:
                completion(HttpJsonResult(status: http.statusCode, json: nil, errorCode: serverCode ?? "E_FORBIDDEN", errorMessage: "HTTP 403 Forbidden"))
            case 404:
                completion(HttpJsonResult(status: http.statusCode, json: nil, errorCode: serverCode ?? "E_NOT_FOUND", errorMessage: "HTTP 404 Not Found"))
            case 429:
                completion(HttpJsonResult(status: http.statusCode, json: nil, errorCode: "E_RATE_LIMITED", errorMessage: "HTTP 429 Rate Limited"))
            case 500..<600:
                completion(HttpJsonResult(status: http.statusCode, json: nil, errorCode: "E_HTTP_5XX", errorMessage: "HTTP \(http.statusCode) Server Error"))
            default:
                completion(HttpJsonResult(status: http.statusCode, json: nil, errorCode: serverCode ?? "E_HTTP_\(http.statusCode)", errorMessage: "HTTP \(http.statusCode)"))
            }
        }
        task.resume()
    }

    private static func failPreserving(_ prev: WidgetSnapshot, code: String, message: String, now: Date) -> FetchResult {
        var kept = prev
        kept.lastErrorCode = code
        kept.lastErrorMessage = sanitize(message)
        kept.lastErrorAt = now.timeIntervalSince1970 * 1000.0
        return FetchResult(ok: false, snapshot: kept, errorCode: code, errorMessage: kept.lastErrorMessage)
    }

    private static func sanitize(_ msg: String) -> String {
        let redacted = msg.replacingOccurrences(of: #"(?i)bearer\s+\S+"#, with: "Bearer [redacted]", options: .regularExpression)
        return String(redacted.prefix(160))
    }
}
