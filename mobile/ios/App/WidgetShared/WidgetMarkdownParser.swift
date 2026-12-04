import Foundation

/// Pure Swift parser mirroring `@anywhereai/docs` (`mdTodos.ts`, `mdEvents.ts`, `mdIndex.ts`)
/// and `web/src/lib/api/mappers.ts` so iOS WidgetKit can parse live Hub REST payloads directly.
public enum WidgetMarkdownParser {
    public struct RawDoc {
        public let path: String
        public let body: String

        public init(path: String, body: String) {
            self.path = path
            self.body = body
        }
    }

    private static let todoLineRegex = try! NSRegularExpression(pattern: #"^\s*[-*+]\s+\[([ xX])\]\s+(\S.*)$"#)
    private static let eventLineRegex = try! NSRegularExpression(
        pattern: #"^\s*[-*+]\s+(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?\s+(all-day|全天|\d{2}:\d{2}(?:-(?:\d{4}-\d{2}-\d{2}\s+)?\d{2}:\d{2})?)\s+(\S.*)$"#
    )
    private static let timeRangeRegex = try! NSRegularExpression(pattern: #"^(\d{2}:\d{2})(?:-(?:(\d{4}-\d{2}-\d{2})\s+)?(\d{2}:\d{2}))?$"#)
    private static let todoCommentRegex = try! NSRegularExpression(pattern: #"<!--\s*todo:([^\s>]+)(.*?)-->"#)
    private static let eventCommentRegex = try! NSRegularExpression(pattern: #"<!--\s*event:([^\s>]+)(.*?)-->"#)
    private static let trailingCommentRegex = try! NSRegularExpression(pattern: #"\s*<!--.*?-->\s*$"#)
    private static let tagRegex = try! NSRegularExpression(pattern: #"@(due|prio|project|loc|with|remind)\(([^)]*)\)"#)
    private static let wikilinkRegex = try! NSRegularExpression(pattern: #"\[\[([^\]|]+)(?:\|([^\]]+))?\]\]"#)
    private static let fmTypeRegex = try! NSRegularExpression(pattern: #"(?m)^type:\s*([\w-]+)"#)
    private static let h1Regex = try! NSRegularExpression(pattern: #"(?m)^#\s+(.+?)\s*$"#)
    private static let fenceRegex = try! NSRegularExpression(pattern: #"^\s*(`{3,}|~{3,})"#)
    private static let isoDateRegex = try! NSRegularExpression(pattern: #"^\d{4}-\d{2}-\d{2}$"#)

    public static func buildSnapshot(
        docs: [RawDoc],
        liveInboxObject: [String: Any]?,
        extractionObject: [String: Any]?,
        config rawConfig: WidgetConfig,
        lang: String,
        theme: String,
        hubOrigin: String?,
        source: String,
        now: Date = Date()
    ) -> WidgetSnapshot {
        let cfg = rawConfig.normalized()
        let today = formatYmd(now, offsetDays: 0)
        let lastDay = formatYmd(now, offsetDays: max(0, cfg.scheduleDays - 1))
        let nowIso = formatNowIso(now)

        var typeByPath: [String: String] = [:]
        var titleByPath: [String: String] = [:]
        var projectPathByTitle: [String: String] = [:]
        var projects: [WidgetProjectOption] = []

        for d in docs {
            if d.path.isEmpty || d.path.hasPrefix("sealed/") || isHtmlDoc(d.path) { continue }
            let type = extractFrontmatterType(d.body) ?? "note"
            let title = extractH1Title(d.body, path: d.path)
            typeByPath[d.path] = type
            titleByPath[d.path] = title
            if type == "project" {
                projects.append(WidgetProjectOption(path: d.path, title: title))
                projectPathByTitle[title.lowercased()] = d.path
            }
        }
        projects.sort { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }

        let filter = cfg.projectFilter
        let filterLabel = projects.first(where: { $0.path == filter })?.title ?? cfg.projectFilterLabel

        var allTodos: [WidgetTodoEntry] = []
        var allEvents: [WidgetEventEntry] = []
        var seenTodoIds = Set<String>()
        var seenEventIds = Set<String>()

        for d in docs {
            if d.path.isEmpty || d.path.hasPrefix("sealed/") || isHtmlDoc(d.path) || d.body.isEmpty { continue }
            let ownProjectPath = nearestProject(of: d.path, typeByPath: typeByPath)
            let defaultProject = ownProjectPath.flatMap { titleByPath[$0] }
            let isCalendar = d.path == "calendar" || d.path.hasPrefix("calendar/")

            let lines = d.body.replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
                .components(separatedBy: "\n")
            var inFront = lines.first?.trimmingCharacters(in: .whitespaces) == "---"
            var inFence = false
            var fenceChar: Character = "`"

            for (idx, raw) in lines.enumerated() {
                if inFront {
                    if idx > 0 && raw.trimmingCharacters(in: .whitespaces) == "---" { inFront = false }
                    continue
                }
                if let m = firstMatch(fenceRegex, in: raw), let mark = group(m, 1, in: raw), let first = mark.first {
                    if !inFence {
                        inFence = true
                        fenceChar = first
                    } else if first == fenceChar {
                        inFence = false
                    }
                    continue
                }
                if inFence { continue }

                if let todo = parseTodoLine(
                    raw,
                    docPath: d.path,
                    lineIndex: idx,
                    defaultProject: defaultProject,
                    ownProjectPath: ownProjectPath,
                    typeByPath: typeByPath,
                    projectPathByTitle: projectPathByTitle,
                    today: today
                ) {
                    if !seenTodoIds.insert(todo.id).inserted { continue }
                    if !cfg.includeOverdueTodos && todo.overdue == true { continue }
                    if !matchesProject(filter: filter, filterLabel: filterLabel, project: todo.project, projectPath: todo.projectPath, docPath: d.path) { continue }
                    allTodos.append(todo)
                    continue
                }

                if let ev = parseEventLine(raw, docPath: d.path, isCalendarDoc: isCalendar, defaultProject: defaultProject, nowIso: nowIso) {
                    if !seenEventIds.insert(ev.id).inserted { continue }
                    if ev.status == "cancelled" { continue }
                    let startDay = String(ev.start.prefix(10))
                    let endDay = String(ev.end.prefix(10))
                    if endDay < today || startDay > lastDay { continue }
                    if !matchesProject(filter: filter, filterLabel: filterLabel, project: ev.project, projectPath: nil, docPath: d.path) { continue }
                    allEvents.append(ev)
                }
            }
        }

        allTodos.sort { a, b in
            let ad = a.due ?? "9999-99-99"
            let bd = b.due ?? "9999-99-99"
            if ad != bd { return ad < bd }
            return prioRank(a.priority) < prioRank(b.priority)
        }

        allEvents.sort { a, b in
            let da = String(a.start.prefix(10))
            let db = String(b.start.prefix(10))
            if da != db { return da < db }
            if (a.allDay == true) != (b.allDay == true) { return a.allDay == true }
            return a.start < b.start
        }

        var inboxAll = parseInbox(liveInboxObject: liveInboxObject, extractionObject: extractionObject, lang: lang)
        inboxAll.sort { a, b in
            let ua = urgencyRank(a.urgency)
            let ub = urgencyRank(b.urgency)
            if ua != ub { return ua < ub }
            return (b.createdAt ?? "") < (a.createdAt ?? "")
        }

        let blocking = inboxAll.filter { $0.urgency == "blocking" }.count
        var snap = WidgetSnapshot()
        snap.mode = "live"
        snap.generatedAt = now.timeIntervalSince1970 * 1000.0
        snap.source = source
        snap.lang = lang == "en" ? "en" : "zh"
        snap.theme = theme
        snap.hubOrigin = hubOrigin
        snap.projects = projects
        snap.todosTotalOpen = allTodos.count
        snap.todos = Array(allTodos.prefix(cfg.maxItems))
        snap.inboxTotalCount = inboxAll.count
        snap.inboxBlockingCount = blocking
        snap.inbox = Array(inboxAll.prefix(cfg.maxItems))
        snap.eventsTotalCount = allEvents.count
        snap.events = Array(allEvents.prefix(cfg.maxItems))
        return snap
    }

    public static func parseDocsSyncObject(_ root: [String: Any]) -> [RawDoc] {
        guard let arr = root["docs"] as? [[String: Any]] else { return [] }
        return arr.compactMap { item in
            guard let path = item["path"] as? String, !path.isEmpty else { return nil }
            let body = item["body"] as? String ?? ""
            return RawDoc(path: path, body: body)
        }
    }

    public static func matchesProject(
        filter rawFilter: String,
        filterLabel rawLabel: String,
        project: String?,
        projectPath: String?,
        docPath: String?
    ) -> Bool {
        let filter = rawFilter.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if filter.isEmpty { return true }
        let label = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let pPath = projectPath?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let pName = project?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let dPath = docPath?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""

        if !pPath.isEmpty && (pPath == filter || pPath.hasPrefix(filter + "/")) { return true }
        if !dPath.isEmpty && (dPath == filter || dPath.hasPrefix(filter + "/")) { return true }
        if !pName.isEmpty && (pName == filter || (!label.isEmpty && pName == label)) { return true }
        let slug = filter.split(separator: "/").last.map(String.init) ?? ""
        return !slug.isEmpty && pName == slug
    }

    private static func parseTodoLine(
        _ raw: String,
        docPath: String,
        lineIndex: Int,
        defaultProject: String?,
        ownProjectPath: String?,
        typeByPath: [String: String],
        projectPathByTitle: [String: String],
        today: String
    ) -> WidgetTodoEntry? {
        guard let m = firstMatch(todoLineRegex, in: raw),
              let check = group(m, 1, in: raw),
              check == " ",
              let rest = group(m, 2, in: raw) else { return nil }

        let cm = firstMatch(todoCommentRegex, in: rest)
        let commentId = cm.flatMap { group($0, 1, in: rest) }
        let commentBody = cm.flatMap { group($0, 2, in: rest) } ?? ""
        let content = replacing(trailingCommentRegex, in: rest, with: "").trimmingCharacters(in: .whitespaces)
        let tags = extractTags(from: content)
        let text = cleanDisplayText(replacing(tagRegex, in: content, with: " "))
        if text.isEmpty { return nil }

        let id = (commentId?.isEmpty == false) ? commentId! : stableHashId(prefix: "md_", input: "\(docPath)|\(text)|\(lineIndex)")
        let due = tags["due"].flatMap { firstMatch(isoDateRegex, in: $0) != nil ? $0 : nil }
        let overdue = due.map { $0 < today }
        let prioRaw = tags["prio"]
        let prio = (prioRaw == "high" || prioRaw == "medium" || prioRaw == "low") ? prioRaw : nil
        let proj = (tags["project"]?.isEmpty == false) ? tags["project"] : defaultProject

        var resolvedProjPath: String?
        if let p = proj, !p.isEmpty {
            let lower = p.lowercased()
            if let own = ownProjectPath, p == defaultProject { resolvedProjPath = own }
            else if typeByPath[p] == "project" { resolvedProjPath = p }
            else if typeByPath["projects/\(lower)"] == "project" { resolvedProjPath = "projects/\(lower)" }
            else if let mapped = projectPathByTitle[lower] { resolvedProjPath = mapped }
        }

        let encoded = encodeQueryValue(docPath)
        return WidgetTodoEntry(
            id: id,
            text: text,
            due: due,
            overdue: overdue,
            priority: prio,
            project: proj,
            projectPath: resolvedProjPath,
            docPath: docPath,
            by: commentBody.contains("by=agent") ? "agent" : "human",
            state: nil,
            deepLink: "anywhereai://open?page=docs&param=\(encoded)"
        )
    }

    private static func parseEventLine(
        _ raw: String,
        docPath: String,
        isCalendarDoc: Bool,
        defaultProject: String?,
        nowIso: String
    ) -> WidgetEventEntry? {
        guard let m = firstMatch(eventLineRegex, in: raw),
              let d0 = group(m, 1, in: raw),
              let timeStr = group(m, 3, in: raw),
              let rest = group(m, 4, in: raw) else { return nil }
        let d1 = group(m, 2, in: raw)
        let cm = firstMatch(eventCommentRegex, in: rest)
        if cm == nil && !isCalendarDoc { return nil }

        let commentId = cm.flatMap { group($0, 1, in: rest) }
        let commentBody = cm.flatMap { group($0, 2, in: rest) } ?? ""
        let content = replacing(trailingCommentRegex, in: rest, with: "").trimmingCharacters(in: .whitespaces)
        let tags = extractTags(from: content)
        let title = cleanDisplayText(replacing(tagRegex, in: content, with: " "))
        if title.isEmpty { return nil }

        let allDay = timeStr == "all-day" || timeStr == "全天"
        let start: String
        let end: String
        if allDay {
            start = "\(d0)T00:00:00"
            end = "\(d1 ?? d0)T23:59:00"
        } else {
            guard let tm = firstMatch(timeRangeRegex, in: timeStr),
                  let t0 = group(tm, 1, in: timeStr) else { return nil }
            let endDay = group(tm, 2, in: timeStr) ?? d0
            start = "\(d0)T\(t0):00"
            if let t1 = group(tm, 3, in: timeStr) {
                end = "\(endDay)T\(t1):00"
            } else {
                end = plusOneHour(ymd: d0, hm: t0)
            }
        }

        let id = (commentId?.isEmpty == false) ? commentId! : stableHashId(prefix: "md_ev_", input: "\(docPath)|\(start)|\(title)")
        let status = commentBody.contains("status=cancelled")
            ? "cancelled"
            : (commentBody.contains("status=pending") ? "pending" : "confirmed")
        let encodedId = encodeQueryValue(id)
        return WidgetEventEntry(
            id: id,
            title: title,
            start: start,
            end: end,
            allDay: allDay ? true : nil,
            ongoing: (!allDay && start <= nowIso && end > nowIso) ? true : nil,
            location: tags["loc"],
            project: (tags["project"]?.isEmpty == false) ? tags["project"] : defaultProject,
            status: status,
            deepLink: "anywhereai://open?page=calendar&param=\(encodedId)"
        )
    }

    public static func parseInbox(
        liveInboxObject: [String: Any]?,
        extractionObject: [String: Any]?,
        lang: String
    ) -> [WidgetInboxEntry] {
        var out: [WidgetInboxEntry] = []
        var seen = Set<String>()
        let zh = lang != "en"

        if let items = liveInboxObject?["items"] as? [[String: Any]] {
            for it in items {
                guard let sid = it["sessionId"] as? String, !sid.isEmpty,
                      let rid = it["requestId"] as? String, !rid.isEmpty else { continue }
                let id = "live:\(sid):\(rid)"
                if !seen.insert(id).inserted { continue }
                let action = (it["action"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                let title = (it["title"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                let detail = (it["detail"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                out.append(WidgetInboxEntry(
                    id: id,
                    kind: (it["kind"] as? String) ?? "approval",
                    urgency: "blocking",
                    title: action ?? title ?? (zh ? "等待你确认" : "Waiting for you"),
                    subtitle: detail ?? title,
                    source: it["agentId"] as? String,
                    createdAt: isoFromEpoch(it["askedAt"]),
                    deepLink: "anywhereai://open?page=inbox"
                ))
            }
        }

        guard let ext = extractionObject else { return out }

        if let confs = ext["confirmations"] as? [[String: Any]] {
            for c in confs {
                guard let cid = c["id"] as? String, !cid.isEmpty, seen.insert("conf:\(cid)").inserted else { continue }
                let privacy = (c["privacy"] as? String) ?? "normal"
                let sTitle = privacy == "normal"
                    ? ((c["sessionTitle"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (zh ? "未命名会话" : "Untitled session"))
                    : (zh ? "私密会话" : "Private session")
                out.append(WidgetInboxEntry(
                    id: "conf:\(cid)",
                    kind: "confirm",
                    urgency: "blocking",
                    title: (zh ? "会话操作确认 · " : "Confirm action · ") + sTitle,
                    subtitle: c["reason"] as? String,
                    source: c["agentId"] as? String,
                    createdAt: isoFromEpoch(c["createdAt"]),
                    deepLink: "anywhereai://open?page=inbox"
                ))
            }
        }

        if let accs = ext["acceptances"] as? [[String: Any]] {
            for a in accs {
                let status = (a["status"] as? String) ?? "pending"
                guard status == "pending", let aid = a["id"] as? String, !aid.isEmpty, seen.insert("acc:\(aid)").inserted else { continue }
                let cardKind = (a["cardKind"] as? String) ?? "acceptance"
                out.append(WidgetInboxEntry(
                    id: "acc:\(aid)",
                    kind: cardKind,
                    urgency: cardKind == "blocker" ? "blocking" : "pending",
                    title: (a["title"] as? String) ?? (zh ? "待验收交付" : "Pending review"),
                    subtitle: a["summary"] as? String,
                    source: a["agentId"] as? String,
                    createdAt: isoFromEpoch(a["createdAt"]),
                    deepLink: "anywhereai://open?page=inbox"
                ))
            }
        }

        if let props = ext["proposals"] as? [[String: Any]] {
            for p in props {
                let status = (p["status"] as? String) ?? ""
                guard status == "pending" || status == "awaiting_acceptance",
                      let pid = p["id"] as? String, !pid.isEmpty, seen.insert("prop:\(pid)").inserted else { continue }
                let risk = (p["risk"] as? String) ?? "medium"
                out.append(WidgetInboxEntry(
                    id: "prop:\(pid)",
                    kind: "proposal",
                    urgency: risk == "high" ? "blocking" : "pending",
                    title: (p["title"] as? String) ?? (zh ? "待审批提案" : "Pending proposal"),
                    subtitle: p["goal"] as? String,
                    source: nil,
                    createdAt: isoFromEpoch(p["createdAt"]),
                    deepLink: "anywhereai://open?page=inbox"
                ))
            }
        }

        if let cands = ext["candidates"] as? [[String: Any]] {
            for c in cands {
                let status = (c["status"] as? String) ?? ""
                let kind = (c["kind"] as? String) ?? ""
                guard status == "pending" || status == "needs_review" else { continue }
                if kind == "task" && status != "needs_review" { continue }
                guard let cid = c["id"] as? String, !cid.isEmpty, seen.insert("cand:\(cid)").inserted else { continue }
                out.append(WidgetInboxEntry(
                    id: "cand:\(cid)",
                    kind: "candidate",
                    urgency: "pending",
                    title: (c["title"] as? String) ?? (zh ? "信息源候选" : "Source candidate"),
                    subtitle: nil,
                    source: c["sourceId"] as? String,
                    createdAt: isoFromEpoch(c["createdAt"]),
                    deepLink: "anywhereai://open?page=inbox"
                ))
            }
        }

        return out
    }

    // MARK: - Helpers

    private static let queryValueAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )

    private static func encodeQueryValue(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: queryValueAllowed) ?? value
    }

    private static func isHtmlDoc(_ path: String) -> Bool {
        let low = path.lowercased()
        return low.hasSuffix(".html") || low.hasSuffix(".htm")
    }

    private static func extractFrontmatterType(_ md: String) -> String? {
        guard md.hasPrefix("---"), let range = md.range(of: "\n---", range: md.index(md.startIndex, offsetBy: 3)..<md.endIndex) else { return nil }
        let fm = String(md[md.startIndex..<range.lowerBound])
        return firstMatch(fmTypeRegex, in: fm).flatMap { group($0, 1, in: fm) }
    }

    private static func extractH1Title(_ md: String, path: String) -> String {
        if let m = firstMatch(h1Regex, in: md), let title = group(m, 1, in: md), !title.isEmpty {
            return title.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return path.split(separator: "/").last.map(String.init) ?? path
    }

    private static func nearestProject(of path: String, typeByPath: [String: String]) -> String? {
        if typeByPath[path] == "project" { return path }
        var cur = path
        while let idx = cur.lastIndex(of: "/") {
            cur = String(cur[..<idx])
            if typeByPath[cur] == "project" { return cur }
        }
        return nil
    }

    private static func extractTags(from text: String) -> [String: String] {
        var map: [String: String] = [:]
        let ns = text as NSString
        for m in tagRegex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            guard let k = group(m, 1, in: text), let v = group(m, 2, in: text) else { continue }
            let trimmed = v.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && map[k] == nil { map[k] = trimmed }
        }
        return map
    }

    private static func cleanDisplayText(_ raw: String) -> String {
        let ns = raw as NSString
        let matches = wikilinkRegex.matches(in: raw, range: NSRange(location: 0, length: ns.length))
        var result = raw
        for m in matches.reversed() {
            let alias = group(m, 2, in: raw)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let target = group(m, 1, in: raw)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            var rep = (alias?.isEmpty == false) ? alias! : target
            if rep == "详情" || rep.caseInsensitiveCompare("Details") == .orderedSame { rep = "" }
            if let r = Range(m.range, in: result) {
                result.replaceSubrange(r, with: rep)
            }
        }
        return result.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func firstMatch(_ re: NSRegularExpression, in text: String) -> NSTextCheckingResult? {
        let ns = text as NSString
        return re.firstMatch(in: text, range: NSRange(location: 0, length: ns.length))
    }

    private static func group(_ m: NSTextCheckingResult, _ idx: Int, in text: String) -> String? {
        guard idx < m.numberOfRanges else { return nil }
        let r = m.range(at: idx)
        guard r.location != NSNotFound, let range = Range(r, in: text) else { return nil }
        return String(text[range])
    }

    private static func replacing(_ re: NSRegularExpression, in text: String, with template: String) -> String {
        let ns = text as NSString
        return re.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: ns.length), withTemplate: template)
    }

    private static func stableHashId(prefix: String, input: String) -> String {
        var h: UInt32 = 2166136261
        for byte in input.utf8 {
            h ^= UInt32(byte)
            h = h &* 16777619
        }
        return prefix + String(h, radix: 36)
    }

    private static func prioRank(_ p: String?) -> Int {
        switch p {
        case "high": return 0
        case "medium": return 1
        default: return 2
        }
    }

    private static func urgencyRank(_ u: String) -> Int {
        switch u {
        case "blocking": return 0
        case "pending": return 1
        default: return 2
        }
    }

    public static func formatYmd(_ base: Date, offsetDays: Int) -> String {
        let target = Calendar.current.date(byAdding: .day, value: offsetDays, to: base) ?? base
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd"
        return df.string(from: target)
    }

    private static func formatNowIso(_ date: Date) -> String {
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd'T'HH:mm:00"
        return df.string(from: date)
    }

    private static func plusOneHour(ymd: String, hm: String) -> String {
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd'T'HH:mm"
        guard let d = df.date(from: "\(ymd)T\(hm)"),
              let end = Calendar.current.date(byAdding: .hour, value: 1, to: d) else {
            return "\(ymd)T\(hm):00"
        }
        return formatNowIso(end)
    }

    private static func isoFromEpoch(_ raw: Any?) -> String? {
        let ms: Double?
        if let n = raw as? Double { ms = n }
        else if let n = raw as? Int { ms = Double(n) }
        else { ms = nil }
        guard let epochMs = ms, epochMs > 0 else { return nil }
        let df = ISO8601DateFormatter()
        return df.string(from: Date(timeIntervalSince1970: epochMs / 1000.0))
    }
}
