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

    private final AtomicInteger docsStatus = new AtomicInteger(200);
    private final AtomicInteger extractionStatus = new AtomicInteger(200);
    private final AtomicReference<String> lastAuthHeader = new AtomicReference<>("");
    private final AtomicReference<String> docsBody = new AtomicReference<>("");
    private final AtomicInteger delayMs = new AtomicInteger(0);

    @Before
    public void setUp() throws Exception {
        docsBody.set("{\"asOfSeq\":5,\"docs\":["
                + "{\"path\":\"inbox/tasks\",\"revision\":1,\"body\":\"# 收件箱待办\\n- [ ] 真实平台待办 @due(2026-12-02) @prio(high) <!-- todo:td_real -->\",\"lang\":\"zh\",\"updatedAt\":1764641000000},"
                + "{\"path\":\"calendar/2026-12\",\"revision\":1,\"body\":\"---\\ntype: calendar\\n---\\n- 2026-12-02 15:00-16:00 评审会 <!-- event:ev_real status=confirmed -->\",\"lang\":\"zh\",\"updatedAt\":1764641000000}"
                + "]}");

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
        if (path.startsWith("/api/v1/docs/sync")) {
            int d = delayMs.get();
            if (d > 0) Thread.sleep(d);
            lastAuthHeader.set(auth);
            status = docsStatus.get();
            body = docsBody.get();
        } else if (path.startsWith("/api/v1/inbox")) {
            status = 200;
            body = "{\"items\":[{\"sessionId\":\"s1\",\"requestId\":\"r1\",\"kind\":\"question\",\"action\":\"确认发布版本\",\"askedAt\":1764641000000}]}";
        } else if (path.startsWith("/api/v1/extraction/inbox")) {
            status = extractionStatus.get();
            body = status == 200
                    ? "{\"candidates\":[],\"proposals\":[],\"acceptances\":[],\"confirmations\":[]}"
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
    public void fetchesRealTodosInboxAndScheduleOverHttp() throws Exception {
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
    public void tolerates404OnExtractionInboxForOlderHubs() throws Exception {
        extractionStatus.set(404);
        Date now = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).parse("2026-12-02T10:00:00");
        FetchResult res = WidgetHubFetcher.fetch(
                baseUrl, "tok_123", WidgetConfig.defaults(), null, "zh", "light", WidgetModels.SOURCE_BACKGROUND, now, 5000
        );
        assertTrue(res.ok);
        assertEquals(1, res.snapshot.todosTotalOpen);
        assertEquals(1, res.snapshot.inboxTotalCount);
    }

    @Test
    public void classifies401AuthDeniedPreservesPreviousItemsAndNeverLeaksToken() {
        docsStatus.set(401);
        docsBody.set("{\"error\":{\"code\":\"E_TOKEN_REVOKED\",\"message\":\"revoked\"}}");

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
        docsStatus.set(503);
        docsBody.set("unavailable");
        FetchResult r500 = WidgetHubFetcher.fetch(
                baseUrl, "tok_x", WidgetConfig.defaults(), null, "zh", "light", WidgetModels.SOURCE_MANUAL, new Date(), 5000
        );
        assertFalse(r500.ok);
        assertEquals("E_HTTP_5XX", r500.errorCode);

        docsStatus.set(200);
        delayMs.set(400);
        FetchResult rTimeout = WidgetHubFetcher.fetch(
                baseUrl, "tok_x", WidgetConfig.defaults(), null, "zh", "light", WidgetModels.SOURCE_MANUAL, new Date(), 80
        );
        assertFalse(rTimeout.ok);
        assertEquals("E_TIMEOUT", rTimeout.errorCode);
    }
}
