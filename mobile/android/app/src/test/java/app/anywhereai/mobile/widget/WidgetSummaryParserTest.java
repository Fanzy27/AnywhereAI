package app.anywhereai.mobile.widget;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import org.junit.Test;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

import static org.junit.Assert.*;

/**
 * Pure JVM JUnit tests verifying structured JSON widget consumption (after retiring
 * the 635-line `WidgetMarkdownParser.java`) and deep-link sanitization.
 */
public class WidgetSummaryParserTest {

    @Test
    public void buildsSnapshotFromStructuredDailyAndHitlJson() throws Exception {
        Date now = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).parse("2026-12-02T10:30:00");
        WidgetConfig cfg = WidgetConfig.defaults();
        cfg.projectFilter = "projects/alpha";

        JsonObject dailySummary = JsonParser.parseString("{"
                + "\"schemaVersion\":\"daily-summary/1\","
                + "\"todos\":["
                + "{\"id\":\"td_1\",\"title\":\"Overdue alpha\",\"state\":\"todo\",\"done\":false,\"priority\":\"p0\",\"dueDate\":\"2026-11-30\",\"projectId\":\"projects/alpha\",\"sensitivity\":\"public\",\"deepLink\":\"#/today?todo=td_1\"},"
                + "{\"id\":\"td_2\",\"title\":\"Beta task\",\"state\":\"todo\",\"done\":false,\"dueDate\":\"2026-12-02\",\"projectId\":\"projects/beta\",\"sensitivity\":\"public\",\"deepLink\":\"#/today?todo=td_2\"},"
                + "{\"id\":\"td_3\",\"title\":\"Sealed secret\",\"state\":\"todo\",\"done\":false,\"dueDate\":\"2026-12-02\",\"projectId\":\"projects/alpha\",\"sensitivity\":\"sealed\",\"deepLink\":\"#/today?todo=td_3\"}"
                + "],"
                + "\"events\":["
                + "{\"id\":\"ev_1\",\"title\":\"Alpha Standup\",\"startAt\":\"2026-12-02T10:00\",\"endAt\":\"2026-12-02T11:00\",\"allDay\":false,\"location\":\"Room A\",\"projectId\":\"projects/alpha\",\"status\":\"confirmed\",\"sensitivity\":\"public\",\"deepLink\":\"#/calendar?event=ev_1\"},"
                + "{\"id\":\"ev_2\",\"title\":\"Cancelled\",\"startAt\":\"2026-12-02T12:00\",\"allDay\":false,\"projectId\":\"projects/alpha\",\"status\":\"cancelled\",\"sensitivity\":\"public\"}"
                + "]"
                + "}").getAsJsonObject();

        JsonObject hitlPending = JsonParser.parseString("{"
                + "\"appRequests\":[{\"sessionId\":\"ses_1\",\"requestId\":\"req_1\",\"kind\":\"approval\",\"action\":\"Run deploy\"}],"
                + "\"confirmations\":[{\"id\":\"cf_1\",\"privacy\":\"private\",\"sessionTitle\":\"Secret Title\",\"reason\":\"Stop\"}]"
                + "}").getAsJsonObject();

        JsonObject widgetsSummary = JsonParser.parseString("{"
                + "\"cards\":[{\"widgetId\":\"inbox.pending\",\"id\":\"acceptance:acc_1\",\"title\":\"Deliverable ready\",\"subtitle\":\"acceptance\",\"badge\":{\"text\":\"review\",\"tone\":\"warn\"},\"deepLink\":\"#/inbox/acc_1\"}]"
                + "}").getAsJsonObject();

        WidgetSnapshot snap = WidgetModels.buildFromStructuredApi(
                dailySummary, hitlPending, widgetsSummary, cfg, "zh", "dark", "https://hub.example.com", "background", now
        );

        assertEquals("live", snap.mode);
        assertEquals(1, snap.todos.size());
        assertEquals("td_1", snap.todos.get(0).id);
        assertEquals("high", snap.todos.get(0).priority);
        assertTrue(snap.todos.get(0).overdue);
        assertEquals(1, snap.events.size());
        assertEquals("ev_1", snap.events.get(0).id);
        assertEquals("Room A", snap.events.get(0).location);
        assertEquals(3, snap.inboxTotalCount);
        assertEquals(2, snap.inboxBlockingCount);
        assertFalse(snap.inbox.get(1).title.contains("Secret Title"));
        // Review Finding D2-P0-1: verify ProjectOption list populated cleanly (alpha + beta before project filter)
        assertEquals(2, snap.projects.size());
        assertEquals("projects/alpha", snap.projects.get(0).path);
        assertEquals("projects/beta", snap.projects.get(1).path);
    }

    @Test
    public void masksPrivateAppRequestsOnLockscreenWidget() throws Exception {
        Date now = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).parse("2026-12-02T10:30:00");
        JsonObject hitlPending = JsonParser.parseString("{"
                + "\"appRequests\":[{\"sessionId\":\"ses_priv\",\"requestId\":\"req_priv\",\"kind\":\"question\",\"privacy\":\"sensitive\",\"action\":\"Secret Bank Password\",\"detail\":\"Enter PIN\"}]"
                + "}").getAsJsonObject();
        WidgetSnapshot snap = WidgetModels.buildFromStructuredApi(
                null, hitlPending, null, WidgetConfig.defaults(), "en", "light", "https://hub.example.com", "background", now
        );
        assertEquals(1, snap.inbox.size());
        assertFalse(snap.inbox.get(0).title.contains("Secret Bank Password"));
        assertNull(snap.inbox.get(0).subtitle);
    }

    @Test
    public void sanitizesWidgetDeepLinksStrictly() {
        assertEquals(
                "anywhereai://open?page=today",
                WidgetModels.sanitizeWidgetDeepLink("javascript:alert(1)", WidgetModels.CAT_TODOS)
        );
        assertEquals(
                "anywhereai://open?page=inbox",
                WidgetModels.sanitizeWidgetDeepLink("anywhereai://pair?code=123", WidgetModels.CAT_INBOX)
        );
        assertEquals(
                "anywhereai://open?page=chat&param=ses_1",
                WidgetModels.sanitizeWidgetDeepLink("anywhereai://open?page=chat&param=ses_1", WidgetModels.CAT_TODOS)
        );
    }
}
