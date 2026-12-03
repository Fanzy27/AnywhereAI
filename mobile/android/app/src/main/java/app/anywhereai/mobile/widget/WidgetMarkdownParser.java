package app.anywhereai.mobile.widget;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import app.anywhereai.mobile.widget.WidgetModels.EventEntry;
import app.anywhereai.mobile.widget.WidgetModels.InboxEntry;
import app.anywhereai.mobile.widget.WidgetModels.ProjectOption;
import app.anywhereai.mobile.widget.WidgetModels.TodoEntry;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

/**
 * Pure Java parser converting live Hub responses (`/api/v1/docs/sync`, `/api/v1/inbox`,
 * `/api/v1/extraction/inbox`) into a {@link WidgetSnapshot} matching the web app's
 * `@anywhereai/docs` (`mdTodos.ts`, `mdEvents.ts`, `mdIndex.ts`) and `mappers.ts` semantics.
 */
public final class WidgetMarkdownParser {
    private static final Pattern TODO_LINE = Pattern.compile("^\\s*[-*+]\\s+\\[([ xX])]\\s+(\\S.*)$");
    private static final Pattern EVENT_LINE = Pattern.compile(
            "^\\s*[-*+]\\s+(\\d{4}-\\d{2}-\\d{2})(?:\\.\\.(\\d{4}-\\d{2}-\\d{2}))?\\s+(all-day|全天|\\d{2}:\\d{2}(?:-(?:\\d{4}-\\d{2}-\\d{2}\\s+)?\\d{2}:\\d{2})?)\\s+(\\S.*)$"
    );
    private static final Pattern TIME_RANGE = Pattern.compile("^(\\d{2}:\\d{2})(?:-(?:(\\d{4}-\\d{2}-\\d{2})\\s+)?(\\d{2}:\\d{2}))?$");
    private static final Pattern TODO_COMMENT = Pattern.compile("<!--\\s*todo:([^\\s>]+)(.*?)-->");
    private static final Pattern EVENT_COMMENT = Pattern.compile("<!--\\s*event:([^\\s>]+)(.*?)-->");
    private static final Pattern ANY_TRAILING_COMMENT = Pattern.compile("\\s*<!--.*?-->\\s*$");
    private static final Pattern TAG_PATTERN = Pattern.compile("@(due|prio|project|loc|with|remind)\\(([^)]*)\\)");
    private static final Pattern WIKILINK = Pattern.compile("\\[\\[([^\\]|]+)(?:\\|([^\\]]+))?]]");
    private static final Pattern FM_TYPE = Pattern.compile("(?m)^type:\\s*([\\w-]+)");
    private static final Pattern H1_TITLE = Pattern.compile("(?m)^#\\s+(.+?)\\s*$");
    private static final Pattern FENCE = Pattern.compile("^\\s*(`{3,}|~{3,})");

    private WidgetMarkdownParser() {}

    public static final class RawDoc {
        public final String path;
        public final String body;

        public RawDoc(String path, String body) {
            this.path = path;
            this.body = body;
        }
    }

    public static WidgetSnapshot buildFromHubPayloads(
            List<RawDoc> docs,
            JsonObject liveInboxJson,
            JsonObject extractionInboxJson,
            WidgetConfig config,
            String lang,
            String theme,
            String hubOrigin,
            String source,
            Date nowDate
    ) {
        WidgetConfig cfg = config != null ? config : WidgetConfig.defaults();
        Date now = nowDate != null ? nowDate : new Date();
        String today = formatYmd(now, 0);
        String lastDay = formatYmd(now, Math.max(0, cfg.scheduleDays - 1));
        String nowIso = formatNowIso(now);

        Map<String, String> typeByPath = new HashMap<>();
        Map<String, String> titleByPath = new HashMap<>();
        Map<String, String> projectPathByTitle = new HashMap<>();
        List<ProjectOption> projects = new ArrayList<>();

        for (RawDoc d : docs) {
            if (d == null || d.path == null || d.path.isEmpty() || d.path.startsWith("sealed/")) continue;
            if (isHtmlDoc(d.path)) continue;
            String md = d.body != null ? d.body : "";
            String type = extractFrontmatterType(md);
            String title = extractH1Title(md, d.path);
            typeByPath.put(d.path, type != null ? type : "note");
            titleByPath.put(d.path, title);
            if ("project".equals(type)) {
                projects.add(new ProjectOption(d.path, title));
                projectPathByTitle.put(title.toLowerCase(Locale.ROOT), d.path);
            }
        }
        Collections.sort(projects, Comparator.comparing(p -> p.title.toLowerCase(Locale.ROOT)));

        String filter = cfg.projectFilter != null ? cfg.projectFilter.trim() : "";
        String filterLabel = cfg.projectFilterLabel != null ? cfg.projectFilterLabel.trim() : "";
        if (!filter.isEmpty()) {
            for (ProjectOption p : projects) {
                if (p.path.equals(filter)) {
                    filterLabel = p.title;
                    break;
                }
            }
        }

        List<TodoEntry> allOpenTodos = new ArrayList<>();
        List<EventEntry> allMatchedEvents = new ArrayList<>();
        Set<String> seenTodoIds = new HashSet<>();
        Set<String> seenEventIds = new HashSet<>();

        for (RawDoc d : docs) {
            if (d == null || d.path == null || d.path.startsWith("sealed/") || isHtmlDoc(d.path)) continue;
            String md = d.body != null ? d.body : "";
            if (md.isEmpty()) continue;
            String ownProjectPath = nearestProjectOf(d.path, typeByPath);
            String defaultProject = ownProjectPath != null ? titleByPath.get(ownProjectPath) : null;
            boolean isCalendarDoc = "calendar".equals(d.path) || d.path.startsWith("calendar/");

            List<String> lines = splitLines(md);
            boolean inFrontmatter = !lines.isEmpty() && "---".equals(lines.get(0).trim());
            boolean inFence = false;
            String fenceChar = "";

            for (int i = 0; i < lines.size(); i++) {
                String raw = lines.get(i);
                if (inFrontmatter) {
                    if (i > 0 && "---".equals(raw.trim())) inFrontmatter = false;
                    continue;
                }
                Matcher fm = FENCE.matcher(raw);
                if (fm.find()) {
                    String mark = fm.group(1);
                    if (!inFence) {
                        inFence = true;
                        fenceChar = mark.substring(0, 1);
                    } else if (mark.startsWith(fenceChar)) {
                        inFence = false;
                        fenceChar = "";
                    }
                    continue;
                }
                if (inFence) continue;

                TodoEntry todo = parseTodoLine(raw, d.path, i, defaultProject, ownProjectPath, typeByPath, projectPathByTitle, today);
                if (todo != null) {
                    if (!seenTodoIds.add(todo.id)) continue;
                    if (!cfg.includeOverdueTodos && todo.overdue) continue;
                    if (!matchesProject(filter, filterLabel, todo.project, todo.projectPath, d.path)) continue;
                    allOpenTodos.add(todo);
                    continue;
                }

                EventEntry ev = parseEventLine(raw, d.path, isCalendarDoc, defaultProject, nowIso);
                if (ev != null) {
                    if (!seenEventIds.add(ev.id)) continue;
                    if ("cancelled".equals(ev.status)) continue;
                    String startDay = ev.start.length() >= 10 ? ev.start.substring(0, 10) : "";
                    String endDay = ev.end != null && ev.end.length() >= 10 ? ev.end.substring(0, 10) : startDay;
                    if (endDay.compareTo(today) < 0 || startDay.compareTo(lastDay) > 0) continue;
                    if (!matchesProject(filter, filterLabel, ev.project, null, d.path)) continue;
                    allMatchedEvents.add(ev);
                }
            }
        }

        // Sort todos: earliest due first (unscheduled last), then priority high < medium < low
        Collections.sort(allOpenTodos, (a, b) -> {
            String ad = a.due != null ? a.due : "9999-99-99";
            String bd = b.due != null ? b.due : "9999-99-99";
            int cmp = ad.compareTo(bd);
            if (cmp != 0) return cmp;
            return prioRank(a.priority) - prioRank(b.priority);
        });

        // Sort events: date asc, all-day first per date, then start asc
        Collections.sort(allMatchedEvents, (a, b) -> {
            String da = a.start.length() >= 10 ? a.start.substring(0, 10) : a.start;
            String db = b.start.length() >= 10 ? b.start.substring(0, 10) : b.start;
            int cmp = da.compareTo(db);
            if (cmp != 0) return cmp;
            if (a.allDay != b.allDay) return a.allDay ? -1 : 1;
            return a.start.compareTo(b.start);
        });

        // Parse inbox from both /api/v1/inbox and /api/v1/extraction/inbox
        List<InboxEntry> inboxAll = parseInboxPayloads(liveInboxJson, extractionInboxJson, lang);
        Collections.sort(inboxAll, (a, b) -> {
            int ua = urgencyRank(a.urgency);
            int ub = urgencyRank(b.urgency);
            if (ua != ub) return ua - ub;
            String ca = a.createdAt != null ? a.createdAt : "";
            String cb = b.createdAt != null ? b.createdAt : "";
            return cb.compareTo(ca);
        });

        int blockingCount = 0;
        for (InboxEntry item : inboxAll) {
            if ("blocking".equals(item.urgency)) blockingCount++;
        }

        WidgetSnapshot snap = new WidgetSnapshot();
        snap.mode = "live";
        snap.generatedAt = now.getTime();
        snap.source = source != null ? source : WidgetModels.SOURCE_BACKGROUND;
        snap.lang = "en".equals(lang) ? "en" : "zh";
        snap.theme = theme != null ? theme : "system";
        snap.hubOrigin = hubOrigin;
        snap.projects = projects;
        snap.todosTotalOpen = allOpenTodos.size();
        snap.todos = new ArrayList<>(allOpenTodos.subList(0, Math.min(allOpenTodos.size(), cfg.maxItems)));
        snap.inboxTotalCount = inboxAll.size();
        snap.inboxBlockingCount = blockingCount;
        snap.inbox = new ArrayList<>(inboxAll.subList(0, Math.min(inboxAll.size(), cfg.maxItems)));
        snap.eventsTotalCount = allMatchedEvents.size();
        snap.events = new ArrayList<>(allMatchedEvents.subList(0, Math.min(allMatchedEvents.size(), cfg.maxItems)));
        return snap;
    }

    private static TodoEntry parseTodoLine(
            String raw,
            String docPath,
            int lineIndex,
            String defaultProject,
            String ownProjectPath,
            Map<String, String> typeByPath,
            Map<String, String> projectPathByTitle,
            String today
    ) {
        Matcher m = TODO_LINE.matcher(raw);
        if (!m.matches()) return null;
        String check = m.group(1);
        if (!" ".equals(check)) return null; // only open todos appear in the widget
        String rest = m.group(2);

        String commentId = null;
        String commentBody = "";
        Matcher cm = TODO_COMMENT.matcher(rest);
        if (cm.find()) {
            commentId = cm.group(1);
            commentBody = cm.group(2) != null ? cm.group(2) : "";
        }
        String content = ANY_TRAILING_COMMENT.matcher(rest).replaceAll("").trim();
        Map<String, String> tags = extractTags(content);
        String text = cleanDisplayText(TAG_PATTERN.matcher(content).replaceAll(" "));
        if (text.isEmpty()) return null;

        TodoEntry t = new TodoEntry();
        t.id = (commentId != null && !commentId.isEmpty())
                ? commentId
                : ("md_" + Integer.toUnsignedString((docPath + "|" + text + "|" + lineIndex).hashCode(), 36));
        t.text = text;
        String due = tags.get("due");
        if (due != null && isIsoDate(due)) {
            t.due = due;
            t.overdue = due.compareTo(today) < 0;
        }
        String prio = tags.get("prio");
        if ("high".equals(prio) || "medium".equals(prio) || "low".equals(prio)) {
            t.priority = prio;
        }
        String projTag = tags.get("project");
        t.project = (projTag != null && !projTag.isEmpty()) ? projTag : defaultProject;
        if (t.project != null && !t.project.isEmpty()) {
            String lower = t.project.toLowerCase(Locale.ROOT);
            if (ownProjectPath != null && t.project.equals(defaultProject)) {
                t.projectPath = ownProjectPath;
            } else if ("project".equals(typeByPath.get(t.project))) {
                t.projectPath = t.project;
            } else if ("project".equals(typeByPath.get("projects/" + lower))) {
                t.projectPath = "projects/" + lower;
            } else if (projectPathByTitle.containsKey(lower)) {
                t.projectPath = projectPathByTitle.get(lower);
            }
        }
        t.docPath = docPath;
        t.by = commentBody.contains("by=agent") ? "agent" : "human";
        t.deepLink = "anywhereai://open?page=docs&param=" + urlEncode(docPath);
        return t;
    }

    private static EventEntry parseEventLine(
            String raw,
            String docPath,
            boolean isCalendarDoc,
            String defaultProject,
            String nowIso
    ) {
        Matcher m = EVENT_LINE.matcher(raw);
        if (!m.matches()) return null;
        String d0 = m.group(1);
        String d1 = m.group(2);
        String timeStr = m.group(3);
        String rest = m.group(4);

        Matcher cm = EVENT_COMMENT.matcher(rest);
        boolean hasComment = cm.find();
        if (!hasComment && !isCalendarDoc) return null;

        String commentId = hasComment ? cm.group(1) : null;
        String commentBody = hasComment && cm.group(2) != null ? cm.group(2) : "";
        String content = ANY_TRAILING_COMMENT.matcher(rest).replaceAll("").trim();
        Map<String, String> tags = extractTags(content);
        String title = cleanDisplayText(TAG_PATTERN.matcher(content).replaceAll(" "));
        if (title.isEmpty()) return null;

        boolean allDay = "all-day".equals(timeStr) || "全天".equals(timeStr);
        String start;
        String end;
        if (allDay) {
            start = d0 + "T00:00:00";
            end = (d1 != null && !d1.isEmpty() ? d1 : d0) + "T23:59:00";
        } else {
            Matcher tm = TIME_RANGE.matcher(timeStr);
            if (!tm.matches()) return null;
            String t0 = tm.group(1);
            String endDay = tm.group(2);
            String t1 = tm.group(3);
            start = d0 + "T" + t0 + ":00";
            if (t1 != null) {
                end = (endDay != null && !endDay.isEmpty() ? endDay : d0) + "T" + t1 + ":00";
            } else {
                end = plusOneHour(d0, t0);
            }
        }

        EventEntry ev = new EventEntry();
        ev.id = (commentId != null && !commentId.isEmpty())
                ? commentId
                : ("md_ev_" + Integer.toUnsignedString((docPath + "|" + start + "|" + title).hashCode(), 36));
        ev.title = title;
        ev.start = start;
        ev.end = end;
        ev.allDay = allDay;
        ev.ongoing = !allDay && start.compareTo(nowIso) <= 0 && end.compareTo(nowIso) > 0;
        ev.location = tags.get("loc");
        String projTag = tags.get("project");
        ev.project = (projTag != null && !projTag.isEmpty()) ? projTag : defaultProject;
        if (commentBody.contains("status=cancelled")) ev.status = "cancelled";
        else if (commentBody.contains("status=pending")) ev.status = "pending";
        else ev.status = "confirmed";
        ev.deepLink = "anywhereai://open?page=calendar&param=" + urlEncode(ev.id);
        return ev;
    }

    public static List<InboxEntry> parseInboxPayloads(JsonObject liveInboxJson, JsonObject extractionJson, String lang) {
        List<InboxEntry> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        boolean zh = !"en".equals(lang);

        // 1. Live agent approvals / questions (`/api/v1/inbox`)
        if (liveInboxJson != null && liveInboxJson.has("items") && liveInboxJson.get("items").isJsonArray()) {
            for (JsonElement el : liveInboxJson.getAsJsonArray("items")) {
                if (!el.isJsonObject()) continue;
                JsonObject it = el.getAsJsonObject();
                String sid = WidgetModels.str(it, "sessionId", "");
                String rid = WidgetModels.str(it, "requestId", "");
                if (sid.isEmpty() || rid.isEmpty()) continue;
                String id = "live:" + sid + ":" + rid;
                if (!seen.add(id)) continue;

                InboxEntry entry = new InboxEntry();
                entry.id = id;
                entry.kind = WidgetModels.str(it, "kind", "approval");
                entry.urgency = "blocking";
                String action = WidgetModels.optStr(it, "action");
                String title = WidgetModels.optStr(it, "title");
                entry.title = action != null ? action : (title != null ? title : (zh ? "等待你确认" : "Waiting for you"));
                entry.subtitle = WidgetModels.optStr(it, "detail") != null ? WidgetModels.optStr(it, "detail") : title;
                entry.source = WidgetModels.optStr(it, "agentId");
                long askedAt = WidgetModels.numLong(it, "askedAt", 0);
                entry.createdAt = askedAt > 0 ? formatIsoUtc(askedAt) : "";
                entry.deepLink = "anywhereai://open?page=inbox";
                out.add(entry);
            }
        }

        if (extractionJson == null) return out;

        // 2. Session confirmations (`confirmations`)
        if (extractionJson.has("confirmations") && extractionJson.get("confirmations").isJsonArray()) {
            for (JsonElement el : extractionJson.getAsJsonArray("confirmations")) {
                if (!el.isJsonObject()) continue;
                JsonObject c = el.getAsJsonObject();
                String cid = WidgetModels.str(c, "id", "");
                if (cid.isEmpty() || !seen.add("conf:" + cid)) continue;
                InboxEntry entry = new InboxEntry();
                entry.id = "conf:" + cid;
                entry.kind = "confirm";
                entry.urgency = "blocking";
                String privacy = WidgetModels.str(c, "privacy", "normal");
                String sTitle = "normal".equals(privacy)
                        ? WidgetModels.str(c, "sessionTitle", zh ? "未命名会话" : "Untitled session")
                        : (zh ? "私密会话" : "Private session");
                entry.title = (zh ? "会话操作确认 · " : "Confirm action · ") + sTitle;
                entry.subtitle = WidgetModels.optStr(c, "reason");
                entry.source = WidgetModels.optStr(c, "agentId");
                entry.createdAt = formatIsoUtc(WidgetModels.numLong(c, "createdAt", 0));
                entry.deepLink = "anywhereai://open?page=inbox";
                out.add(entry);
            }
        }

        // 3. Acceptances / Blockers (`acceptances`)
        if (extractionJson.has("acceptances") && extractionJson.get("acceptances").isJsonArray()) {
            for (JsonElement el : extractionJson.getAsJsonArray("acceptances")) {
                if (!el.isJsonObject()) continue;
                JsonObject a = el.getAsJsonObject();
                String status = WidgetModels.str(a, "status", "pending");
                if (!"pending".equals(status)) continue;
                String aid = WidgetModels.str(a, "id", "");
                if (aid.isEmpty() || !seen.add("acc:" + aid)) continue;
                String cardKind = WidgetModels.str(a, "cardKind", "acceptance");
                InboxEntry entry = new InboxEntry();
                entry.id = "acc:" + aid;
                entry.kind = cardKind;
                entry.urgency = "blocker".equals(cardKind) ? "blocking" : "pending";
                entry.title = WidgetModels.str(a, "title", zh ? "待验收交付" : "Pending review");
                entry.subtitle = WidgetModels.optStr(a, "summary");
                entry.source = WidgetModels.optStr(a, "agentId");
                entry.createdAt = formatIsoUtc(WidgetModels.numLong(a, "createdAt", 0));
                entry.deepLink = "anywhereai://open?page=inbox";
                out.add(entry);
            }
        }

        // 4. Proposals (`proposals`)
        if (extractionJson.has("proposals") && extractionJson.get("proposals").isJsonArray()) {
            for (JsonElement el : extractionJson.getAsJsonArray("proposals")) {
                if (!el.isJsonObject()) continue;
                JsonObject p = el.getAsJsonObject();
                String status = WidgetModels.str(p, "status", "");
                if (!"pending".equals(status) && !"awaiting_acceptance".equals(status)) continue;
                String pid = WidgetModels.str(p, "id", "");
                if (pid.isEmpty() || !seen.add("prop:" + pid)) continue;
                String risk = WidgetModels.str(p, "risk", "medium");
                InboxEntry entry = new InboxEntry();
                entry.id = "prop:" + pid;
                entry.kind = "proposal";
                entry.urgency = "high".equals(risk) ? "blocking" : "pending";
                entry.title = WidgetModels.str(p, "title", zh ? "待审批提案" : "Pending proposal");
                entry.subtitle = WidgetModels.optStr(p, "goal");
                entry.createdAt = formatIsoUtc(WidgetModels.numLong(p, "createdAt", 0));
                entry.deepLink = "anywhereai://open?page=inbox";
                out.add(entry);
            }
        }

        // 5. Candidates (`candidates`)
        if (extractionJson.has("candidates") && extractionJson.get("candidates").isJsonArray()) {
            for (JsonElement el : extractionJson.getAsJsonArray("candidates")) {
                if (!el.isJsonObject()) continue;
                JsonObject c = el.getAsJsonObject();
                String status = WidgetModels.str(c, "status", "");
                String kind = WidgetModels.str(c, "kind", "");
                if (!"pending".equals(status) && !"needs_review".equals(status)) continue;
                if ("task".equals(kind) && !"needs_review".equals(status)) continue;
                String cid = WidgetModels.str(c, "id", "");
                if (cid.isEmpty() || !seen.add("cand:" + cid)) continue;
                InboxEntry entry = new InboxEntry();
                entry.id = "cand:" + cid;
                entry.kind = "candidate";
                entry.urgency = "pending";
                entry.title = WidgetModels.str(c, "title", zh ? "信息源候选" : "Source candidate");
                entry.source = WidgetModels.optStr(c, "sourceId");
                entry.createdAt = formatIsoUtc(WidgetModels.numLong(c, "createdAt", 0));
                entry.deepLink = "anywhereai://open?page=inbox";
                out.add(entry);
            }
        }

        return out;
    }

    public static List<RawDoc> parseDocsSyncResponse(JsonObject root) {
        List<RawDoc> out = new ArrayList<>();
        if (root == null || !root.has("docs") || !root.get("docs").isJsonArray()) return out;
        JsonArray arr = root.getAsJsonArray("docs");
        for (JsonElement el : arr) {
            if (!el.isJsonObject()) continue;
            JsonObject o = el.getAsJsonObject();
            String path = WidgetModels.str(o, "path", "");
            String body = WidgetModels.str(o, "body", "");
            if (!path.isEmpty()) out.add(new RawDoc(path, body));
        }
        return out;
    }

    public static boolean matchesProject(
            String filterRaw,
            String filterLabelRaw,
            String itemProject,
            String itemProjectPath,
            String docPath
    ) {
        if (filterRaw == null || filterRaw.trim().isEmpty()) return true;
        String filter = filterRaw.trim().toLowerCase(Locale.ROOT);
        String label = filterLabelRaw != null ? filterLabelRaw.trim().toLowerCase(Locale.ROOT) : "";
        String pPath = itemProjectPath != null ? itemProjectPath.trim().toLowerCase(Locale.ROOT) : "";
        String pName = itemProject != null ? itemProject.trim().toLowerCase(Locale.ROOT) : "";
        String dPath = docPath != null ? docPath.trim().toLowerCase(Locale.ROOT) : "";

        if (!pPath.isEmpty() && (pPath.equals(filter) || pPath.startsWith(filter + "/"))) return true;
        if (!dPath.isEmpty() && (dPath.equals(filter) || dPath.startsWith(filter + "/"))) return true;
        if (!pName.isEmpty() && (pName.equals(filter) || (!label.isEmpty() && pName.equals(label)))) return true;
        int slash = filter.lastIndexOf('/');
        String slug = slash >= 0 ? filter.substring(slash + 1) : filter;
        return !slug.isEmpty() && pName.equals(slug);
    }

    private static String nearestProjectOf(String path, Map<String, String> typeByPath) {
        if ("project".equals(typeByPath.get(path))) return path;
        String cur = path;
        while (true) {
            int idx = cur.lastIndexOf('/');
            if (idx <= 0) break;
            cur = cur.substring(0, idx);
            if ("project".equals(typeByPath.get(cur))) return cur;
        }
        return null;
    }

    private static boolean isHtmlDoc(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        return lower.endsWith(".html") || lower.endsWith(".htm");
    }

    private static String extractFrontmatterType(String md) {
        if (!md.startsWith("---")) return null;
        int end = md.indexOf("\n---", 3);
        if (end < 0) return null;
        Matcher m = FM_TYPE.matcher(md.substring(0, end));
        return m.find() ? m.group(1) : null;
    }

    private static String extractH1Title(String md, String path) {
        Matcher m = H1_TITLE.matcher(md);
        if (m.find()) return m.group(1).trim();
        int slash = path.lastIndexOf('/');
        return slash >= 0 ? path.substring(slash + 1) : path;
    }

    private static Map<String, String> extractTags(String content) {
        Map<String, String> map = new HashMap<>();
        Matcher m = TAG_PATTERN.matcher(content);
        while (m.find()) {
            String k = m.group(1);
            String v = m.group(2) != null ? m.group(2).trim() : "";
            if (!map.containsKey(k) && !v.isEmpty()) map.put(k, v);
        }
        return map;
    }

    private static String cleanDisplayText(String raw) {
        Matcher wm = WIKILINK.matcher(raw);
        StringBuffer sb = new StringBuffer();
        while (wm.find()) {
            String alias = wm.group(2);
            String target = wm.group(1);
            String rep = (alias != null && !alias.trim().isEmpty()) ? alias.trim() : target.trim();
            if ("详情".equals(rep) || "Details".equalsIgnoreCase(rep)) rep = "";
            wm.appendReplacement(sb, Matcher.quoteReplacement(rep));
        }
        wm.appendTail(sb);
        return sb.toString().replaceAll("\\s+", " ").trim();
    }

    private static List<String> splitLines(String md) {
        String[] arr = md.replace("\r\n", "\n").replace('\r', '\n').split("\n", -1);
        List<String> list = new ArrayList<>(arr.length);
        Collections.addAll(list, arr);
        return list;
    }

    private static boolean isIsoDate(String s) {
        return s.matches("\\d{4}-\\d{2}-\\d{2}");
    }

    private static String plusOneHour(String ymd, String hm) {
        try {
            SimpleDateFormat df = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm", Locale.US);
            Date d = df.parse(ymd + "T" + hm);
            if (d == null) return ymd + "T" + hm + ":00";
            Calendar cal = Calendar.getInstance();
            cal.setTime(d);
            cal.add(Calendar.HOUR_OF_DAY, 1);
            return new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:00", Locale.US).format(cal.getTime());
        } catch (Exception ignored) {
            return ymd + "T" + hm + ":00";
        }
    }

    private static int prioRank(String prio) {
        if ("high".equals(prio)) return 0;
        if ("medium".equals(prio)) return 1;
        return 2;
    }

    private static int urgencyRank(String u) {
        if ("blocking".equals(u)) return 0;
        if ("pending".equals(u)) return 1;
        return 2;
    }

    public static String formatYmd(Date base, int offsetDays) {
        Calendar cal = Calendar.getInstance();
        cal.setTime(base);
        cal.add(Calendar.DAY_OF_MONTH, offsetDays);
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(cal.getTime());
    }

    private static String formatNowIso(Date now) {
        return new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:00", Locale.US).format(now);
    }

    private static String formatIsoUtc(long epochMs) {
        if (epochMs <= 0) return "";
        SimpleDateFormat df = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        df.setTimeZone(TimeZone.getTimeZone("UTC"));
        return df.format(new Date(epochMs));
    }

    private static String urlEncode(String s) {
        try {
            return URLEncoder.encode(s, StandardCharsets.UTF_8.name());
        } catch (Exception ignored) {
            return s;
        }
    }
}
