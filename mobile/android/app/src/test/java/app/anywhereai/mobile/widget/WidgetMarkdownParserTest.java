package app.anywhereai.mobile.widget;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import org.junit.Test;

import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

import app.anywhereai.mobile.widget.WidgetMarkdownParser.RawDoc;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class WidgetMarkdownParserTest {

    @Test
    public void parsesTodosEventsProjectsAndInboxMatchingPlatformSemantics() throws Exception {
        Date now = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).parse("2026-12-02T10:30:00");

        List<RawDoc> docs = Arrays.asList(
                new RawDoc("projects/alpha",
                        "---\ntype: project\n---\n# Alpha App\n\n"
                                + "## 待办\n"
                                + "- [ ] 逾期任务 @due(2026-11-30) @prio(low) <!-- todo:t1 by=human -->\n"
                                + "- [ ] 高优今日任务 [[projects/alpha/spec|详情]] @due(2026-12-02) @prio(high) <!-- todo:t2 by=agent -->\n"
                                + "- [x] 已完成任务 @due(2026-12-01) <!-- todo:t3 -->\n"
                                + "```markdown\n- [ ] 代码块中的假待办 @due(2026-12-01)\n```\n"),
                new RawDoc("projects/beta",
                        "---\ntype: project\n---\n# Beta Lab\n\n- [ ] Beta 任务 @due(2026-12-02) @prio(high) <!-- todo:t4 -->\n"),
                new RawDoc("sealed/secret",
                        "---\ntype: project\n---\n# Sealed Secret\n\n- [ ] 绝密待办 @due(2026-12-02)\n"),
                new RawDoc("calendar/2026-12",
                        "---\ntype: calendar\n---\n# 2026-12 日历\n\n"
                                + "- 2026-12-02 all-day Alpha 发版日 @project(Alpha App) <!-- event:e1 status=confirmed by=human -->\n"
                                + "- 2026-12-02 10:00-11:00 组会 @loc(会议室A) @project(Alpha App) <!-- event:e2 status=confirmed by=agent -->\n"
                                + "- 2026-12-02 14:00-15:00 已取消会议 @project(Alpha App) <!-- event:e3 status=cancelled by=human -->\n"
                                + "- 2026-12-20 09:00-10:00 远期评审 @project(Alpha App) <!-- event:e4 status=confirmed by=human -->\n"
                                + "- 2026-12-02 15:00-16:00 Beta 同步 @project(Beta Lab) <!-- event:e5 status=confirmed by=human -->\n")
        );

        JsonObject liveInbox = JsonParser.parseString(
                "{\"items\":[{\"sessionId\":\"ses_1\",\"requestId\":\"req_1\",\"kind\":\"approval\",\"action\":\"运行部署脚本\",\"title\":\"部署 Alpha\",\"askedAt\":1764641000000,\"agentId\":\"claude\"}]}"
        ).getAsJsonObject();

        JsonObject extractionInbox = JsonParser.parseString(
                "{"
                        + "\"confirmations\":[{\"id\":\"cf_1\",\"action\":\"agent_stop\",\"sessionTitle\":\"私密对话\",\"privacy\":\"private\",\"reason\":\"停止运行\",\"createdAt\":1764642000000}],"
                        + "\"acceptances\":[{\"id\":\"ac_1\",\"status\":\"pending\",\"cardKind\":\"acceptance\",\"title\":\"交付验收\",\"summary\":\"已完成文档\",\"createdAt\":1764641500000}],"
                        + "\"proposals\":[{\"id\":\"pr_1\",\"status\":\"pending\",\"risk\":\"high\",\"title\":\"高风险提案\",\"goal\":\"推送配置\",\"createdAt\":1764641800000}],"
                        + "\"candidates\":["
                        + "  {\"id\":\"cd_1\",\"status\":\"pending\",\"kind\":\"todo\",\"title\":\"微信待办候选\",\"sourceId\":\"wechat\",\"createdAt\":1764641200000},"
                        + "  {\"id\":\"cd_skip\",\"status\":\"pending\",\"kind\":\"task\",\"title\":\"待评估任务应跳过\",\"sourceId\":\"wechat\",\"createdAt\":1764641300000}"
                        + "]"
                        + "}"
        ).getAsJsonObject();

        WidgetConfig cfg = WidgetConfig.defaults();
        cfg.configured = true;
        cfg.projectFilter = "projects/alpha";
        cfg.projectFilterLabel = "Alpha App";
        cfg.scheduleDays = 3;
        cfg.maxItems = 8;

        WidgetSnapshot snap = WidgetMarkdownParser.buildFromHubPayloads(
                docs,
                liveInbox,
                extractionInbox,
                cfg,
                "zh",
                "dark",
                "https://hub.example.com",
                WidgetModels.SOURCE_BACKGROUND,
                now
        );

        assertEquals("live", snap.mode);
        assertEquals(2, snap.projects.size());
        assertEquals("projects/alpha", snap.projects.get(0).path);
        assertEquals("projects/beta", snap.projects.get(1).path);

        // Todos: only Alpha open todos (t1 overdue first, then t2 with wikilink stripped), sealed & fenced & done & Beta excluded
        assertEquals(2, snap.todosTotalOpen);
        assertEquals("t1", snap.todos.get(0).id);
        assertTrue(snap.todos.get(0).overdue);
        assertEquals("t2", snap.todos.get(1).id);
        assertEquals("高优今日任务", snap.todos.get(1).text);
        assertFalse(snap.todos.get(1).overdue);

        // Events: e1 all-day first, e2 ongoing second; cancelled, far future, and Beta excluded
        assertEquals(2, snap.eventsTotalCount);
        assertEquals("e1", snap.events.get(0).id);
        assertTrue(snap.events.get(0).allDay);
        assertEquals("e2", snap.events.get(1).id);
        assertTrue(snap.events.get(1).ongoing);
        assertEquals("会议室A", snap.events.get(1).location);

        // Inbox: 5 real items (1 live approval + 1 private confirmation + 1 high-risk proposal + 1 acceptance + 1 todo candidate; task candidate skipped)
        assertEquals(5, snap.inboxTotalCount);
        assertEquals(3, snap.inboxBlockingCount);
        assertTrue("Private session title must be shielded",
                snap.inbox.stream().anyMatch(i -> "conf:cf_1".equals(i.id) && !i.title.contains("私密对话")));
        assertFalse("Pending task candidate must be excluded",
                snap.inbox.stream().anyMatch(i -> "cand:cd_skip".equals(i.id)));
    }

    @Test
    public void formatsInboxCreatedAtInUtcRegardlessOfDeviceTimezone() {
        TimeZone original = TimeZone.getDefault();
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("Asia/Shanghai"));
            // 1704067200000L == 2024-01-01T00:00:00Z
            JsonObject liveInbox = JsonParser.parseString(
                    "{\"items\":[{\"sessionId\":\"ses_tz\",\"requestId\":\"req_tz\",\"kind\":\"approval\",\"action\":\"UTC Check\",\"askedAt\":1704067200000}]}"
            ).getAsJsonObject();
            WidgetSnapshot snap = WidgetMarkdownParser.buildFromHubPayloads(
                    Arrays.asList(),
                    liveInbox,
                    null,
                    WidgetConfig.defaults(),
                    "en",
                    "light",
                    "https://hub.example.com",
                    WidgetModels.SOURCE_BACKGROUND,
                    new Date(1704067200000L)
            );
            assertEquals(1, snap.inbox.size());
            assertEquals("2024-01-01T00:00:00Z", snap.inbox.get(0).createdAt);
        } finally {
            TimeZone.setDefault(original);
        }
    }

    @Test
    public void sanitizesWidgetDeepLinkAllowList() {
        assertEquals(
                "anywhereai://open?page=docs&param=projects%2Falpha",
                WidgetModels.sanitizeWidgetDeepLink("anywhereai://open?page=docs&param=projects%2Falpha", WidgetModels.CAT_TODOS)
        );
        assertEquals(
                "anywhereai://open?page=settings&param=server",
                WidgetModels.sanitizeWidgetDeepLink("anywhereai://open?page=settings&param=server", WidgetModels.CAT_INBOX)
        );
        assertEquals(
                "anywhereai://open?page=today",
                WidgetModels.sanitizeWidgetDeepLink("https://evil.example/phish", WidgetModels.CAT_TODOS)
        );
        assertEquals(
                "anywhereai://open?page=inbox",
                WidgetModels.sanitizeWidgetDeepLink("anywhereai://connect?url=https://evil.example&token=leak", WidgetModels.CAT_INBOX)
        );
        assertEquals(
                "anywhereai://open?page=calendar",
                WidgetModels.sanitizeWidgetDeepLink("anywhereai://open?page=unknown", WidgetModels.CAT_SCHEDULE)
        );
        assertEquals(
                "anywhereai://open?page=today",
                WidgetModels.sanitizeWidgetDeepLink(null, WidgetModels.CAT_TODOS)
        );
    }
}
