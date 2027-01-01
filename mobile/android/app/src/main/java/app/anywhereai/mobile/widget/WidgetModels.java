package app.anywhereai.mobile.widget;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Calendar;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;

/**
 * Shared JSON-serializable models for AnywhereAI Android Home Screen widgets.
 * Pure Java (Gson only, zero Android framework calls) so all parsing & filtering
 * logic runs under JVM JUnit tests.
 */
public final class WidgetModels {
    public static final String CAT_TODOS = "todos";
    public static final String CAT_INBOX = "inbox";
    public static final String CAT_SCHEDULE = "schedule";

    public static final String SOURCE_APP = "app";
    public static final String SOURCE_BACKGROUND = "background";
    public static final String SOURCE_MANUAL = "manual";

    private WidgetModels() {}

    public static boolean isValidCategory(String cat) {
        return CAT_TODOS.equals(cat) || CAT_INBOX.equals(cat) || CAT_SCHEDULE.equals(cat);
    }

    public static String defaultDeepLinkForCategory(String category) {
        if (CAT_INBOX.equals(category)) return "anywhereai://open?page=inbox";
        if (CAT_SCHEDULE.equals(category)) return "anywhereai://open?page=calendar";
        return "anywhereai://open?page=today";
    }

    /**
     * Validates an incoming widget deep-link string against the allow-listed internal
     * `anywhereai://open?page=...` destinations so exported AppWidgetProvider broadcasts
     * cannot be abused to redirect the user to arbitrary schemes or pairing URLs.
     */
    public static String sanitizeWidgetDeepLink(String raw, String fallbackCategory) {
        String fallback = defaultDeepLinkForCategory(fallbackCategory);
        if (raw == null) return fallback;
        String trimmed = raw.trim();
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (ch < 0x20 || ch == 0x7f) return fallback;
        }
        if (!trimmed.startsWith("anywhereai://open?")) return fallback;
        String query = trimmed.substring("anywhereai://open?".length());
        String page = null;
        for (String part : query.split("&")) {
            int eq = part.indexOf('=');
            String k = eq >= 0 ? part.substring(0, eq) : part;
            String v = eq >= 0 ? part.substring(eq + 1) : "";
            if ("page".equals(k)) {
                page = v;
                break;
            }
        }
        if ("today".equals(page) || "inbox".equals(page) || "calendar".equals(page)
                || "docs".equals(page) || "chat".equals(page) || "settings".equals(page)) {
            return trimmed;
        }
        return fallback;
    }

    public static String str(JsonObject obj, String key, String fallback) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        try {
            String v = obj.get(key).getAsString();
            return v != null ? v : fallback;
        } catch (Exception ignored) {
            return fallback;
        }
    }

    public static String optStr(JsonObject obj, String key) {
        String s = str(obj, key, "");
        return s.isEmpty() ? null : s;
    }

    public static boolean bool(JsonObject obj, String key, boolean fallback) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        try {
            return obj.get(key).getAsBoolean();
        } catch (Exception ignored) {
            return fallback;
        }
    }

    public static int numInt(JsonObject obj, String key, int fallback) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        try {
            return obj.get(key).getAsInt();
        } catch (Exception ignored) {
            return fallback;
        }
    }

    public static long numLong(JsonObject obj, String key, long fallback) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) return fallback;
        try {
            return obj.get(key).getAsLong();
        } catch (Exception ignored) {
            return fallback;
        }
    }

    public static final class WidgetConfig {
        public boolean configured = false;
        public boolean promptDismissed = false;
        public List<String> enabledCategories = new ArrayList<>(Arrays.asList(CAT_TODOS, CAT_INBOX, CAT_SCHEDULE));
        public String defaultCategory = CAT_TODOS;
        public String projectFilter = "";
        public String projectFilterLabel = "";
        public int scheduleDays = 3;
        public int maxItems = 8;
        public int refreshIntervalMinutes = 30;
        public boolean includeOverdueTodos = true;

        public boolean isCategoryEnabled(String cat) {
            return enabledCategories != null && enabledCategories.contains(cat);
        }

        public static WidgetConfig defaults() {
            return new WidgetConfig();
        }

        public static WidgetConfig fromJsonString(String raw) {
            if (raw == null || raw.trim().isEmpty()) return defaults();
            try {
                JsonElement el = JsonParser.parseString(raw);
                if (!el.isJsonObject()) return defaults();
                return fromJson(el.getAsJsonObject());
            } catch (Exception ignored) {
                return defaults();
            }
        }

        public static WidgetConfig fromJson(JsonObject obj) {
            WidgetConfig cfg = new WidgetConfig();
            if (obj == null) return cfg;
            cfg.configured = bool(obj, "configured", false);
            cfg.promptDismissed = bool(obj, "promptDismissed", false);
            List<String> cats = new ArrayList<>();
            if (obj.has("enabledCategories") && obj.get("enabledCategories").isJsonArray()) {
                for (JsonElement el : obj.getAsJsonArray("enabledCategories")) {
                    if (el != null && el.isJsonPrimitive()) {
                        String c = el.getAsString();
                        if (isValidCategory(c) && !cats.contains(c)) cats.add(c);
                    }
                }
            }
            if (cats.isEmpty()) cats.add(CAT_TODOS);
            cfg.enabledCategories = cats;
            String defCat = str(obj, "defaultCategory", cats.get(0));
            cfg.defaultCategory = cats.contains(defCat) ? defCat : cats.get(0);
            cfg.projectFilter = str(obj, "projectFilter", "").trim();
            cfg.projectFilterLabel = str(obj, "projectFilterLabel", "").trim();
            if (!cfg.projectFilter.isEmpty() && cfg.projectFilterLabel.isEmpty()) {
                cfg.projectFilterLabel = cfg.projectFilter;
            }
            int days = numInt(obj, "scheduleDays", 3);
            cfg.scheduleDays = (days == 1 || days == 3 || days == 7) ? days : 3;
            int max = numInt(obj, "maxItems", 8);
            cfg.maxItems = (max == 5 || max == 8 || max == 12) ? max : 8;
            int refresh = numInt(obj, "refreshIntervalMinutes", 30);
            cfg.refreshIntervalMinutes = (refresh == 0 || refresh == 15 || refresh == 30 || refresh == 60) ? refresh : 30;
            cfg.includeOverdueTodos = bool(obj, "includeOverdueTodos", true);
            return cfg;
        }

        public JsonObject toJson() {
            JsonObject obj = new JsonObject();
            obj.addProperty("version", 1);
            obj.addProperty("configured", configured);
            obj.addProperty("promptDismissed", promptDismissed);
            JsonArray arr = new JsonArray();
            for (String c : enabledCategories) arr.add(c);
            obj.add("enabledCategories", arr);
            obj.addProperty("defaultCategory", defaultCategory);
            obj.addProperty("projectFilter", projectFilter);
            obj.addProperty("projectFilterLabel", projectFilterLabel);
            obj.addProperty("scheduleDays", scheduleDays);
            obj.addProperty("maxItems", maxItems);
            obj.addProperty("refreshIntervalMinutes", refreshIntervalMinutes);
            obj.addProperty("includeOverdueTodos", includeOverdueTodos);
            return obj;
        }
    }

    public static final class InstanceOverride {
        public String projectFilter = null;      // null = inherit global; "" = all projects
        public String projectFilterLabel = "";
        public int scheduleDays = 0;             // 0 = inherit global
        public int maxItems = 0;                 // 0 = inherit global

        public static InstanceOverride fromJsonString(String raw) {
            if (raw == null || raw.trim().isEmpty()) return null;
            try {
                JsonElement el = JsonParser.parseString(raw);
                if (!el.isJsonObject()) return null;
                JsonObject obj = el.getAsJsonObject();
                InstanceOverride ov = new InstanceOverride();
                if (obj.has("projectFilter") && !obj.get("projectFilter").isJsonNull()) {
                    ov.projectFilter = str(obj, "projectFilter", "").trim();
                    ov.projectFilterLabel = str(obj, "projectFilterLabel", "").trim();
                }
                ov.scheduleDays = numInt(obj, "scheduleDays", 0);
                ov.maxItems = numInt(obj, "maxItems", 0);
                return ov;
            } catch (Exception ignored) {
                return null;
            }
        }

        public JsonObject toJson() {
            JsonObject obj = new JsonObject();
            if (projectFilter != null) {
                obj.addProperty("projectFilter", projectFilter);
                obj.addProperty("projectFilterLabel", projectFilterLabel != null ? projectFilterLabel : "");
            }
            obj.addProperty("scheduleDays", scheduleDays);
            obj.addProperty("maxItems", maxItems);
            return obj;
        }
    }

    public static final class TodoEntry {
        public String id;
        public String text;
        public String due;
        public boolean overdue;
        public String priority;
        public String project;
        public String projectPath;
        public String docPath;
        public String by;
        public String state;
        public String deepLink;

        public JsonObject toJson() {
            JsonObject o = new JsonObject();
            o.addProperty("id", id);
            o.addProperty("text", text);
            if (due != null) o.addProperty("due", due);
            if (overdue) o.addProperty("overdue", true);
            if (priority != null) o.addProperty("priority", priority);
            if (project != null) o.addProperty("project", project);
            if (projectPath != null) o.addProperty("projectPath", projectPath);
            if (docPath != null) o.addProperty("docPath", docPath);
            if (by != null) o.addProperty("by", by);
            if (state != null) o.addProperty("state", state);
            if (deepLink != null) o.addProperty("deepLink", deepLink);
            return o;
        }

        public static TodoEntry fromJson(JsonObject o) {
            TodoEntry t = new TodoEntry();
            t.id = str(o, "id", "");
            t.text = str(o, "text", "");
            t.due = optStr(o, "due");
            t.overdue = bool(o, "overdue", false);
            t.priority = optStr(o, "priority");
            t.project = optStr(o, "project");
            t.projectPath = optStr(o, "projectPath");
            t.docPath = str(o, "docPath", "inbox/tasks");
            t.by = optStr(o, "by");
            t.state = optStr(o, "state");
            t.deepLink = str(o, "deepLink", "anywhereai://open?page=today");
            return t;
        }
    }

    public static final class InboxEntry {
        public String id;
        public String kind;
        public String urgency;
        public String title;
        public String subtitle;
        public String source;
        public String createdAt;
        public String deepLink;

        public JsonObject toJson() {
            JsonObject o = new JsonObject();
            o.addProperty("id", id);
            o.addProperty("kind", kind);
            o.addProperty("urgency", urgency);
            o.addProperty("title", title);
            if (subtitle != null) o.addProperty("subtitle", subtitle);
            if (source != null) o.addProperty("source", source);
            if (createdAt != null) o.addProperty("createdAt", createdAt);
            if (deepLink != null) o.addProperty("deepLink", deepLink);
            return o;
        }

        public static InboxEntry fromJson(JsonObject o) {
            InboxEntry i = new InboxEntry();
            i.id = str(o, "id", "");
            i.kind = str(o, "kind", "unknown");
            i.urgency = str(o, "urgency", "pending");
            i.title = str(o, "title", "");
            i.subtitle = optStr(o, "subtitle");
            i.source = optStr(o, "source");
            i.createdAt = optStr(o, "createdAt");
            i.deepLink = str(o, "deepLink", "anywhereai://open?page=inbox");
            return i;
        }
    }

    public static final class EventEntry {
        public String id;
        public String title;
        public String start;
        public String end;
        public boolean allDay;
        public boolean ongoing;
        public String location;
        public String project;
        public String status;
        public String deepLink;

        public JsonObject toJson() {
            JsonObject o = new JsonObject();
            o.addProperty("id", id);
            o.addProperty("title", title);
            o.addProperty("start", start);
            o.addProperty("end", end);
            if (allDay) o.addProperty("allDay", true);
            if (ongoing) o.addProperty("ongoing", true);
            if (location != null) o.addProperty("location", location);
            if (project != null) o.addProperty("project", project);
            if (status != null) o.addProperty("status", status);
            if (deepLink != null) o.addProperty("deepLink", deepLink);
            return o;
        }

        public static EventEntry fromJson(JsonObject o) {
            EventEntry e = new EventEntry();
            e.id = str(o, "id", "");
            e.title = str(o, "title", "");
            e.start = str(o, "start", "");
            e.end = str(o, "end", e.start);
            e.allDay = bool(o, "allDay", false);
            e.ongoing = bool(o, "ongoing", false);
            e.location = optStr(o, "location");
            e.project = optStr(o, "project");
            e.status = optStr(o, "status");
            e.deepLink = str(o, "deepLink", "anywhereai://open?page=calendar");
            return e;
        }
    }

    public static final class ProjectOption {
        public String path;
        public String title;

        public ProjectOption(String path, String title) {
            this.path = path;
            this.title = title;
        }

        public JsonObject toJson() {
            JsonObject o = new JsonObject();
            o.addProperty("path", path);
            o.addProperty("title", title);
            return o;
        }

        public static ProjectOption fromJson(JsonObject o) {
            return new ProjectOption(str(o, "path", ""), str(o, "title", ""));
        }
    }

    public static final class WidgetSnapshot {
        public String mode = "disconnected";
        public long generatedAt = 0;
        public String source = SOURCE_APP;
        public String lang = "zh";
        public String theme = "system";
        public String hubOrigin;
        public List<TodoEntry> todos = new ArrayList<>();
        public int todosTotalOpen = 0;
        public List<InboxEntry> inbox = new ArrayList<>();
        public int inboxBlockingCount = 0;
        public int inboxTotalCount = 0;
        public List<EventEntry> events = new ArrayList<>();
        public int eventsTotalCount = 0;
        public List<ProjectOption> projects = new ArrayList<>();
        public String lastErrorCode;
        public String lastErrorMessage;
        public long lastErrorAt = 0;

        public static WidgetSnapshot disconnected(String lang) {
            WidgetSnapshot s = new WidgetSnapshot();
            s.mode = "disconnected";
            s.lang = "en".equals(lang) ? "en" : "zh";
            return s;
        }

        public static WidgetSnapshot fromJsonString(String raw) {
            if (raw == null || raw.trim().isEmpty()) return disconnected("zh");
            try {
                JsonElement el = JsonParser.parseString(raw);
                if (!el.isJsonObject()) return disconnected("zh");
                return fromJson(el.getAsJsonObject());
            } catch (Exception ignored) {
                return disconnected("zh");
            }
        }

        public static WidgetSnapshot fromJson(JsonObject o) {
            WidgetSnapshot s = new WidgetSnapshot();
            if (o == null) return s;
            s.mode = "live".equals(str(o, "mode", "disconnected")) ? "live" : "disconnected";
            s.generatedAt = numLong(o, "generatedAt", 0);
            s.source = str(o, "source", SOURCE_APP);
            s.lang = "en".equals(str(o, "lang", "zh")) ? "en" : "zh";
            s.theme = str(o, "theme", "system");
            s.hubOrigin = optStr(o, "hubOrigin");
            if (o.has("todos") && o.get("todos").isJsonArray()) {
                for (JsonElement el : o.getAsJsonArray("todos")) {
                    if (el.isJsonObject()) s.todos.add(TodoEntry.fromJson(el.getAsJsonObject()));
                }
            }
            s.todosTotalOpen = numInt(o, "todosTotalOpen", s.todos.size());
            if (o.has("inbox") && o.get("inbox").isJsonArray()) {
                for (JsonElement el : o.getAsJsonArray("inbox")) {
                    if (el.isJsonObject()) s.inbox.add(InboxEntry.fromJson(el.getAsJsonObject()));
                }
            }
            s.inboxBlockingCount = numInt(o, "inboxBlockingCount", 0);
            s.inboxTotalCount = numInt(o, "inboxTotalCount", s.inbox.size());
            if (o.has("events") && o.get("events").isJsonArray()) {
                for (JsonElement el : o.getAsJsonArray("events")) {
                    if (el.isJsonObject()) s.events.add(EventEntry.fromJson(el.getAsJsonObject()));
                }
            }
            s.eventsTotalCount = numInt(o, "eventsTotalCount", s.events.size());
            if (o.has("projects") && o.get("projects").isJsonArray()) {
                for (JsonElement el : o.getAsJsonArray("projects")) {
                    if (el.isJsonObject()) {
                        ProjectOption p = ProjectOption.fromJson(el.getAsJsonObject());
                        if (!p.path.isEmpty()) s.projects.add(p);
                    }
                }
            }
            s.lastErrorCode = optStr(o, "lastErrorCode");
            s.lastErrorMessage = optStr(o, "lastErrorMessage");
            s.lastErrorAt = numLong(o, "lastErrorAt", 0);
            return s;
        }

        public JsonObject toJson() {
            JsonObject o = new JsonObject();
            o.addProperty("version", 1);
            o.addProperty("mode", mode);
            o.addProperty("generatedAt", generatedAt);
            o.addProperty("source", source);
            o.addProperty("lang", lang);
            o.addProperty("theme", theme);
            if (hubOrigin != null) o.addProperty("hubOrigin", hubOrigin);
            JsonArray tArr = new JsonArray();
            for (TodoEntry t : todos) tArr.add(t.toJson());
            o.add("todos", tArr);
            o.addProperty("todosTotalOpen", todosTotalOpen);
            JsonArray iArr = new JsonArray();
            for (InboxEntry i : inbox) iArr.add(i.toJson());
            o.add("inbox", iArr);
            o.addProperty("inboxBlockingCount", inboxBlockingCount);
            o.addProperty("inboxTotalCount", inboxTotalCount);
            JsonArray eArr = new JsonArray();
            for (EventEntry e : events) eArr.add(e.toJson());
            o.add("events", eArr);
            o.addProperty("eventsTotalCount", eventsTotalCount);
            JsonArray pArr = new JsonArray();
            for (ProjectOption p : projects) pArr.add(p.toJson());
            o.add("projects", pArr);
            if (lastErrorCode != null) o.addProperty("lastErrorCode", lastErrorCode);
            if (lastErrorMessage != null) o.addProperty("lastErrorMessage", lastErrorMessage);
            if (lastErrorAt > 0) o.addProperty("lastErrorAt", lastErrorAt);
            return o;
        }
    }

    public static List<String> safeCopy(List<String> in) {
        return in == null ? Collections.emptyList() : new ArrayList<>(in);
    }

    /** Format local YYYY-MM-DD with optional day offset (replaces retired `WidgetMarkdownParser.formatYmd`). */
    public static String formatYmd(Date base, int offsetDays) {
        Calendar cal = Calendar.getInstance();
        cal.setTime(base != null ? base : new Date());
        if (offsetDays != 0) cal.add(Calendar.DAY_OF_MONTH, offsetDays);
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        return fmt.format(cal.getTime());
    }

    /** Project filter matcher (replaces retired `WidgetMarkdownParser.matchesProject`). */
    public static boolean matchesProject(String rawFilter, String rawLabel, String project, String projectPath, String docPath) {
        String filter = rawFilter == null ? "" : rawFilter.trim().toLowerCase(Locale.ROOT);
        String label = rawLabel == null ? "" : rawLabel.trim().toLowerCase(Locale.ROOT);
        if (filter.isEmpty() && label.isEmpty()) return true;
        String[] candidates = new String[] { project, projectPath, docPath };
        for (String raw : candidates) {
            if (raw == null) continue;
            String c = raw.trim().toLowerCase(Locale.ROOT);
            if (c.isEmpty()) continue;
            if (!filter.isEmpty() && (c.equals(filter) || c.startsWith(filter + "/") || c.endsWith("/" + filter))) {
                return true;
            }
            if (!label.isEmpty() && (c.equals(label) || c.contains(label))) {
                return true;
            }
        }
        return false;
    }

    public static String mapDeepLinkFromHash(String raw, String fallbackCategory) {
        if (raw == null || raw.trim().isEmpty()) return defaultDeepLinkForCategory(fallbackCategory);
        String trimmed = raw.trim();
        if (trimmed.startsWith("anywhereai://open?")) {
            return sanitizeWidgetDeepLink(trimmed, fallbackCategory);
        }
        if (trimmed.startsWith("#/")) {
            String body = trimmed.substring(2);
            String pathPart = body;
            String queryPart = "";
            int qIdx = body.indexOf('?');
            if (qIdx >= 0) {
                pathPart = body.substring(0, qIdx);
                queryPart = body.substring(qIdx + 1);
            }
            int slashIdx = pathPart.indexOf('/');
            String page = slashIdx >= 0 ? pathPart.substring(0, slashIdx) : pathPart;
            String param = slashIdx >= 0 ? pathPart.substring(slashIdx + 1) : null;
            StringBuilder sb = new StringBuilder("anywhereai://open?page=").append(page);
            if (param != null && !param.isEmpty()) {
                sb.append("&param=").append(urlEncode(param));
            }
            if (!queryPart.isEmpty()) {
                sb.append("&").append(queryPart);
            }
            return sanitizeWidgetDeepLink(sb.toString(), fallbackCategory);
        }
        return defaultDeepLinkForCategory(fallbackCategory);
    }

    public static String formatIsoUtc(long epochMs) {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date(epochMs));
    }

    private static String urlEncode(String v) {
        try {
            return URLEncoder.encode(v, StandardCharsets.UTF_8.name()).replace("+", "%20");
        } catch (Exception ignored) {
            return v;
        }
    }

    /**
     * Build a `WidgetSnapshot` strictly from structured Hub JSON APIs:
     *  - `anywhere.daily` (`/api/v1/daily/summary`)
     *  - Core Microkernel HITL (`/api/v1/hitl/pending`)
     *  - Unified Widget Summary (`/api/v1/widgets/summary`)
     * Replaces the retired 635-line `WidgetMarkdownParser.java`.
     */
    public static WidgetSnapshot buildFromStructuredApi(
            JsonObject dailySummary,
            JsonObject hitlPending,
            JsonObject widgetsSummary,
            WidgetConfig config,
            String lang,
            String theme,
            String hubOrigin,
            String source,
            Date nowDate
    ) {
        Date now = nowDate != null ? nowDate : new Date();
        WidgetConfig cfg = config != null ? config : WidgetConfig.defaults();
        String today = formatYmd(now, 0);
        String lastDay = formatYmd(now, Math.max(0, cfg.scheduleDays - 1));
        int maxItems = Math.max(1, Math.min(cfg.maxItems, 50));
        Set<String> seenProjects = new LinkedHashSet<>();

        WidgetSnapshot snap = new WidgetSnapshot();
        snap.mode = "live";
        snap.generatedAt = now.getTime();
        snap.source = source != null ? source : SOURCE_BACKGROUND;
        snap.lang = "en".equals(lang) ? "en" : "zh";
        snap.theme = theme != null ? theme : "system";
        snap.hubOrigin = hubOrigin;

        List<TodoEntry> allTodos = new ArrayList<>();
        if (dailySummary != null && dailySummary.has("todos") && dailySummary.get("todos").isJsonArray()) {
            for (JsonElement el : dailySummary.getAsJsonArray("todos")) {
                if (!el.isJsonObject()) continue;
                JsonObject o = el.getAsJsonObject();
                if ("sealed".equalsIgnoreCase(str(o, "sensitivity", "public"))) continue;
                String id = optStr(o, "id");
                String title = optStr(o, "title");
                if (id == null || title == null) continue;
                String due = optStr(o, "dueDate");
                boolean isOverdue = due != null && due.compareTo(today) < 0;
                String project = optStr(o, "projectId");
                if (project != null && seenProjects.add(project)) {
                    snap.projects.add(new ProjectOption(project, project));
                }
                if (!cfg.includeOverdueTodos && isOverdue) continue;
                if (!matchesProject(cfg.projectFilter, cfg.projectFilterLabel, project, project, null)) continue;

                TodoEntry t = new TodoEntry();
                t.id = id;
                t.text = title;
                t.due = due;
                t.overdue = isOverdue;
                String rawPrio = optStr(o, "priority");
                if ("p0".equalsIgnoreCase(rawPrio) || "p1".equalsIgnoreCase(rawPrio)) t.priority = "high";
                else if ("p2".equalsIgnoreCase(rawPrio)) t.priority = "medium";
                else if ("p3".equalsIgnoreCase(rawPrio)) t.priority = "low";
                else t.priority = rawPrio;
                t.project = project;
                t.projectPath = project;
                t.docPath = "daily/sql";
                t.state = optStr(o, "state");
                t.deepLink = mapDeepLinkFromHash(optStr(o, "deepLink"), CAT_TODOS);
                allTodos.add(t);
            }
        }
        snap.todosTotalOpen = allTodos.size();
        snap.todos = new ArrayList<>(allTodos.subList(0, Math.min(maxItems, allTodos.size())));

        List<EventEntry> allEvents = new ArrayList<>();
        if (dailySummary != null && dailySummary.has("events") && dailySummary.get("events").isJsonArray()) {
            for (JsonElement el : dailySummary.getAsJsonArray("events")) {
                if (!el.isJsonObject()) continue;
                JsonObject o = el.getAsJsonObject();
                if ("sealed".equalsIgnoreCase(str(o, "sensitivity", "public"))) continue;
                String id = optStr(o, "id");
                String title = optStr(o, "title");
                String startAt = optStr(o, "startAt");
                if (id == null || title == null || startAt == null) continue;
                String status = str(o, "status", "confirmed");
                if ("cancelled".equalsIgnoreCase(status)) continue;
                String endAt = optStr(o, "endAt");
                if (endAt == null) endAt = startAt;
                String startDay = startAt.length() >= 10 ? startAt.substring(0, 10) : "";
                String endDay = endAt.length() >= 10 ? endAt.substring(0, 10) : startDay;
                if (!endDay.isEmpty() && endDay.compareTo(today) < 0) continue;
                if (!startDay.isEmpty() && startDay.compareTo(lastDay) > 0) continue;
                String project = optStr(o, "projectId");
                if (project != null && seenProjects.add(project)) {
                    snap.projects.add(new ProjectOption(project, project));
                }
                if (!matchesProject(cfg.projectFilter, cfg.projectFilterLabel, project, project, null)) continue;

                EventEntry ev = new EventEntry();
                ev.id = id;
                ev.title = title;
                ev.start = startAt;
                ev.end = endAt;
                ev.allDay = bool(o, "allDay", false);
                ev.ongoing = false;
                ev.location = optStr(o, "location");
                ev.project = project;
                ev.status = status;
                ev.deepLink = mapDeepLinkFromHash(optStr(o, "deepLink"), CAT_SCHEDULE);
                allEvents.add(ev);
            }
        }
        snap.eventsTotalCount = allEvents.size();
        snap.events = new ArrayList<>(allEvents.subList(0, Math.min(maxItems, allEvents.size())));

        List<InboxEntry> allInbox = new ArrayList<>();
        int blocking = 0;
        if (hitlPending != null && hitlPending.has("appRequests") && hitlPending.get("appRequests").isJsonArray()) {
            for (JsonElement el : hitlPending.getAsJsonArray("appRequests")) {
                if (!el.isJsonObject()) continue;
                JsonObject o = el.getAsJsonObject();
                String reqId = optStr(o, "requestId");
                String sid = optStr(o, "sessionId");
                if (reqId == null || sid == null) continue;
                String privacy = str(o, "privacy", "normal");
                InboxEntry ie = new InboxEntry();
                ie.id = "req:" + reqId;
                ie.kind = str(o, "kind", "approval");
                ie.urgency = "blocking";
                if ("normal".equalsIgnoreCase(privacy)) {
                    String title = optStr(o, "action");
                    if (title == null) title = optStr(o, "title");
                    ie.title = title != null ? title : ("en".equals(snap.lang) ? "Approval required" : "待你审批");
                    ie.subtitle = optStr(o, "detail");
                } else {
                    ie.title = "en".equals(snap.lang) ? "Private approval required" : "隐私会话待处理";
                    ie.subtitle = null;
                }
                ie.source = "kernel.hitl";
                long askedAt = numLong(o, "askedAt", 0L);
                if (askedAt > 0L) ie.createdAt = formatIsoUtc(askedAt);
                ie.deepLink = "anywhereai://open?page=chat&param=" + urlEncode(sid);
                blocking++;
                allInbox.add(ie);
            }
        }
        if (hitlPending != null && hitlPending.has("confirmations") && hitlPending.get("confirmations").isJsonArray()) {
            for (JsonElement el : hitlPending.getAsJsonArray("confirmations")) {
                if (!el.isJsonObject()) continue;
                JsonObject o = el.getAsJsonObject();
                String id = optStr(o, "id");
                if (id == null) continue;
                String privacy = str(o, "privacy", "normal");
                InboxEntry ie = new InboxEntry();
                ie.id = "conf:" + id;
                ie.kind = "confirmation";
                ie.urgency = "blocking";
                if ("normal".equalsIgnoreCase(privacy)) {
                    String reason = optStr(o, "reason");
                    ie.title = reason != null ? reason : str(o, "sessionTitle", "Action confirmation");
                } else {
                    ie.title = "en".equals(snap.lang) ? "Private confirmation" : "隐私会话确认";
                }
                ie.source = "kernel.hitl";
                String sid = optStr(o, "sessionId");
                ie.deepLink = sid != null ? ("anywhereai://open?page=chat&param=" + urlEncode(sid)) : "anywhereai://open?page=chat";
                blocking++;
                allInbox.add(ie);
            }
        }
        if (hitlPending != null && hitlPending.has("waitingHumanLease") && hitlPending.get("waitingHumanLease").isJsonArray()) {
            for (JsonElement el : hitlPending.getAsJsonArray("waitingHumanLease")) {
                if (!el.isJsonObject()) continue;
                JsonObject o = el.getAsJsonObject();
                String id = optStr(o, "id");
                String sid = optStr(o, "sessionId");
                if (id == null || sid == null) continue;
                InboxEntry ie = new InboxEntry();
                ie.id = "lease:" + id;
                ie.kind = "human_lease";
                ie.urgency = "blocking";
                String title = optStr(o, "title");
                ie.title = title != null ? title : ("en".equals(snap.lang) ? "Waiting for human" : "等待人工接管");
                ie.source = "kernel.hitl";
                long createdAt = numLong(o, "createdAt", 0L);
                if (createdAt > 0L) ie.createdAt = formatIsoUtc(createdAt);
                ie.deepLink = "anywhereai://open?page=chat&param=" + urlEncode(sid);
                blocking++;
                allInbox.add(ie);
            }
        }
        if (widgetsSummary != null && widgetsSummary.has("cards") && widgetsSummary.get("cards").isJsonArray()) {
            for (JsonElement el : widgetsSummary.getAsJsonArray("cards")) {
                if (!el.isJsonObject()) continue;
                JsonObject o = el.getAsJsonObject();
                if (!"inbox.pending".equals(optStr(o, "widgetId"))) continue;
                String id = optStr(o, "id");
                String title = optStr(o, "title");
                if (id == null || title == null) continue;
                String tone = "info";
                if (o.has("badge") && o.get("badge").isJsonObject()) {
                    tone = str(o.getAsJsonObject("badge"), "tone", "info");
                }
                boolean isBlocking = "alert".equalsIgnoreCase(tone);
                if (isBlocking) blocking++;
                InboxEntry ie = new InboxEntry();
                ie.id = id;
                ie.kind = str(o, "subtitle", "acceptance");
                ie.urgency = isBlocking ? "blocking" : "pending";
                ie.title = title;
                ie.subtitle = optStr(o, "subtitle");
                ie.source = "anywhere.inbox";
                ie.deepLink = mapDeepLinkFromHash(optStr(o, "deepLink"), CAT_INBOX);
                allInbox.add(ie);
            }
        }
        snap.inboxBlockingCount = blocking;
        snap.inboxTotalCount = allInbox.size();
        snap.inbox = new ArrayList<>(allInbox.subList(0, Math.min(maxItems, allInbox.size())));
        return snap;
    }
}
