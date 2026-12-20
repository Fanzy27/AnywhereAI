package app.anywhereai.mobile.widget;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import app.anywhereai.mobile.widget.WidgetHubFetcher.FetchResult;
import app.anywhereai.mobile.widget.WidgetModels.TodoEntry;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class WidgetHubFetcherTest {
    private ServerSocket server;
    private Thread serverThread;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private String baseUrl;

    private final AtomicInteger dailyStatus = new AtomicInteger(200);
    private final AtomicInteger hitlStatus = new AtomicInteger(200);
    private final AtomicInteger widgetsStatus = new AtomicInteger(200);
    private final AtomicReference<String> lastAuthHeader = new AtomicReference<>("");
    private final AtomicReference<String> dailyBody = new AtomicReference<>("");
    private final AtomicInteger delayMs = new AtomicInteger(0);

    @Before
    public void setUp() throws Exception {
        dailyBody.set("{\"schemaVersion\":\"daily-summary/1\",\"todayYmd\":\"2026-12-02\","
                + "\"todos\":[{\"id\":\"td_real\",\"title\":\"真实平台待办\",\"state\":\"todo\",\"done\":false,\"priority\":\"p0\",\"dueDate\":\"2026-12-02\",\"sensitivity\":\"public\",\"deepLink\":\"#/today?todo=td_real\"}],"
                + "\"events\":[{\"id\":\"ev_real\",\"title\":\"评审会\",\"startAt\":\"2026-12-02T15:00\",\"endAt\":\"2026-12-02T16:00\",\"allDay\":false,\"status\":\"confirmed\",\"sensitivity\":\"public\",\"deepLink\":\"#/calendar?event=ev_real\"}]}");

        server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        baseUrl = "http://127.0.0.1:" + server.getLocalPort();
        running.set(true);
        serverThread = new Thread(() -> {
            while (running.get()) {
                try (Socket sock = server.accept()) {
                    handleClient(sock);
                } catch (Exception ignored) {
                    if (!running.get()) break;
                }
            }
        });
        serverThread.setDaemon(true);
        serverThread.start();
    }

    private void handleClient(Socket sock) throws Exception {
        sock.setSoTimeout(3000);
        BufferedReader reader = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8));
        String reqLine = reader.readLine();
        if (reqLine == null) return;
        String path = reqLine.split(" ").length > 1 ? reqLine.split(" ")[1] : "/";
        String auth = "";
        String line;
        while ((line = reader.readLine()) != null && !line.isEmpty()) {
            if (line.toLowerCase(Locale.ROOT).startsWith("authorization:")) {
                auth = line.substring("authorization:".length()).trim();
            }
        }

        int status;
        String body;
        if (path.startsWith("/api/v1/daily/summary")) {
            int d = delayMs.get();
            if (d > 0) Thread.sleep(d);
            lastAuthHeader.set(auth);
            status = dailyStatus.get();
            body = dailyBody.get();
        } else if (path.startsWith("/api/v1/hitl/pending")) {
            status = hitlStatus.get();
            body = status == 200
                    ? "{\"appRequests\":[{\"sessionId\":\"s1\",\"requestId\":\"r1\",\"kind\":\"question\",\"action\":\"确认发布版本\"}],\"confirmations\":[],\"waitingHumanLease\":[],\"totalCount\":1}"
                    : "{\"error\":{\"code\":\"E_HTTP_" + status + "\"}}";
        } else if (path.startsWith("/api/v1/widgets/summary")) {
            status = widgetsStatus.get();
            body = status == 200
                    ? "{\"schemaVersion\":\"widgets-summary/1\",\"cards\":[]}"
                    : "{\"error\":{\"code\":\"E_NOT_FOUND\",\"message\":\"not found\"}}";
        } else {
            status = 404;
            body = "{\"error\":{\"code\":\"E_NOT_FOUND\"}}";
        }

        byte[] payload = body.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " OK\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + payload.length + "\r\n"
                + "Connection: close\r\n\r\n";
        OutputStream out = sock.getOutputStream();
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(payload);
        out.flush();
    }

    @After
    public void tearDown() throws Exception {
        running.set(false);
        if (server != null) server.close();
        if (serverThread != null) serverThread.join(1000);
    }

    @Test
    public void fetchesStructuredDailyHitlAndWidgetsOverHttp() throws Exception {
        Date now = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).parse("2026-12-02T10:00:00");
        FetchResult res = WidgetHubFetcher.fetch(
                baseUrl,
                "tok_super_secret_123",
                WidgetConfig.defaults(),
                null,
                "zh",
                "light",
                WidgetModels.SOURCE_MANUAL,
                now,
                5000
        );

        assertTrue(res.ok);
        assertNull(res.errorCode);
        assertEquals("Bearer tok_super_secret_123", lastAuthHeader.get());
        assertEquals(1, res.snapshot.todosTotalOpen);
        assertEquals("真实平台待办", res.snapshot.todos.get(0).text);
        assertEquals(1, res.snapshot.inboxTotalCount);
        assertEquals("确认发布版本", res.snapshot.inbox.get(0).title);
        assertEquals(1, res.snapshot.eventsTotalCount);
        assertEquals("评审会", res.snapshot.events.get(0).title);
    }

    @Test
    public void degradesGracefullyWhenDailyPluginIsDisabled404() throws Exception {
        dailyStatus.set(404);
        dailyBody.set("{\"feature_disabled\":true,\"error\":{\"code\":\"E_PLUGIN_DISABLED\"}}");
        Date now = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).parse("2026-12-02T10:00:00");
        FetchResult res = WidgetHubFetcher.fetch(
                baseUrl, "tok_123", WidgetConfig.defaults(), null, "zh", "light", WidgetModels.SOURCE_BACKGROUND, now, 5000
        );
        assertTrue(res.ok);
        assertEquals(0, res.snapshot.todosTotalOpen);
        assertEquals(1, res.snapshot.inboxTotalCount);
    }

    @Test
    public void classifies401AuthDeniedPreservesPreviousItemsAndNeverLeaksToken() {
        dailyStatus.set(401);
        dailyBody.set("{\"error\":{\"code\":\"E_TOKEN_REVOKED\",\"message\":\"revoked\"}}");

        WidgetSnapshot prev = WidgetSnapshot.disconnected("zh");
        prev.mode = "live";
        TodoEntry cached = new TodoEntry();
        cached.id = "cached_1";
        cached.text = "保留上次缓存待办";
        prev.todos.add(cached);
        prev.todosTotalOpen = 1;

        FetchResult res = WidgetHubFetcher.fetch(
                baseUrl, "tok_never_leak_me", WidgetConfig.defaults(), prev, "zh", "dark", WidgetModels.SOURCE_BACKGROUND, new Date(), 5000
        );

        assertFalse(res.ok);
        assertEquals("E_TOKEN_REVOKED", res.errorCode);
        assertTrue(WidgetHubFetcher.isAuthError(res.errorCode));
        assertNotNull(res.snapshot);
        assertEquals(1, res.snapshot.todos.size());
        assertEquals("保留上次缓存待办", res.snapshot.todos.get(0).text);
        assertFalse("Token must never appear in error message", res.errorMessage.contains("tok_never_leak_me"));
    }

    @Test
    public void classifies500AndTimeoutProperly() {
        dailyStatus.set(503);
        hitlStatus.set(503);
        widgetsStatus.set(503);
        dailyBody.set("unavailable");
        FetchResult r500 = WidgetHubFetcher.fetch(
                baseUrl, "tok_x", WidgetConfig.defaults(), null, "zh", "light", WidgetModels.SOURCE_MANUAL, new Date(), 5000
        );
        assertFalse(r500.ok);
        assertEquals("E_HTTP_5XX", r500.errorCode);

        dailyStatus.set(200);
        hitlStatus.set(200);
        widgetsStatus.set(200);
        delayMs.set(400);
        FetchResult rTimeout = WidgetHubFetcher.fetch(
                baseUrl, "tok_x", WidgetConfig.defaults(), null, "zh", "light", WidgetModels.SOURCE_MANUAL, new Date(), 80
        );
        assertFalse(rTimeout.ok);
        assertEquals("E_TIMEOUT", rTimeout.errorCode);
    }
}
