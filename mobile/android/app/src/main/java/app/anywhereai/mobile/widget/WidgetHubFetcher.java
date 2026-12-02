package app.anywhereai.mobile.widget;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Date;
import java.util.List;

import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

/**
 * Pure Java HTTP fetcher used by Android Home Screen widgets to refresh real data directly from the
 * user's AnywhereAI hub WITHOUT launching the app or WebView.
 *
 * Security invariants:
 *  - Only connects to the user's configured hub URL; never relays through third-party services.
 *  - Bearer token is sent strictly via `Authorization` header and NEVER included in errors or logs.
 *  - On transient network/5xx errors, callers can preserve previously cached items while surfacing
 *    the exact error code & message to the widget and Settings UI.
 */
public final class WidgetHubFetcher {
    private static final int DEFAULT_TIMEOUT_MS = 12_000;
    private static final int MAX_BODY_BYTES = 4 * 1024 * 1024;

    private WidgetHubFetcher() {}

    public static final class FetchResult {
        public final boolean ok;
        public final WidgetSnapshot snapshot;
        public final String errorCode;
        public final String errorMessage;

        private FetchResult(boolean ok, WidgetSnapshot snapshot, String errorCode, String errorMessage) {
            this.ok = ok;
            this.snapshot = snapshot;
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }

        public static FetchResult success(WidgetSnapshot snapshot) {
            return new FetchResult(true, snapshot, null, null);
        }

        public static FetchResult failure(String code, String message, WidgetSnapshot preserved) {
            return new FetchResult(false, preserved, code, message);
        }
    }

    private static final class HttpOutcome {
        final int status;
        final String body;
        final String errorCode;
        final String errorMessage;

        HttpOutcome(int status, String body, String errorCode, String errorMessage) {
            this.status = status;
            this.body = body;
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }
    }

    public static FetchResult fetch(
            String hubUrl,
            String token,
            WidgetConfig config,
            WidgetSnapshot previousSnapshot,
            String lang,
            String theme,
            String source,
            Date nowDate
    ) {
        return fetch(hubUrl, token, config, previousSnapshot, lang, theme, source, nowDate, DEFAULT_TIMEOUT_MS);
    }

    public static FetchResult fetch(
            String hubUrl,
            String token,
            WidgetConfig config,
            WidgetSnapshot previousSnapshot,
            String lang,
            String theme,
            String source,
            Date nowDate,
            int timeoutMs
    ) {
        Date now = nowDate != null ? nowDate : new Date();
        String baseUrl = normalizeBaseUrl(hubUrl);
        if (baseUrl == null || token == null || token.trim().isEmpty()) {
            return failWithPreserved(previousSnapshot, "E_UNAUTHENTICATED", "No hub credentials configured", now);
        }

        String origin = extractOrigin(baseUrl);

        // 1. Primary document library snapshot (Todos + Calendar Events + Projects)
        HttpOutcome docsRes = getJson(baseUrl + "/api/v1/docs/sync", token, timeoutMs);
        if (docsRes.errorCode != null) {
            return failWithPreserved(previousSnapshot, docsRes.errorCode, docsRes.errorMessage, now);
        }
        JsonObject docsJson = parseObject(docsRes.body);
        if (docsJson == null) {
            return failWithPreserved(previousSnapshot, "E_PARSE", "Invalid /api/v1/docs/sync JSON", now);
        }

        // 2. Pending agent approvals / questions (`/api/v1/inbox`)
        HttpOutcome inboxRes = getJson(baseUrl + "/api/v1/inbox?limit=50", token, timeoutMs);
        if (inboxRes.errorCode != null && isAuthError(inboxRes.errorCode)) {
            return failWithPreserved(previousSnapshot, inboxRes.errorCode, inboxRes.errorMessage, now);
        }
        JsonObject liveInboxJson = inboxRes.errorCode == null ? parseObject(inboxRes.body) : null;

        // 3. Extraction inbox (candidates, proposals, acceptances, confirmations) — tolerate 404 on older hubs
        HttpOutcome extRes = getJson(baseUrl + "/api/v1/extraction/inbox", token, timeoutMs);
        if (extRes.errorCode != null && isAuthError(extRes.errorCode)) {
            return failWithPreserved(previousSnapshot, extRes.errorCode, extRes.errorMessage, now);
        }
        JsonObject extractionJson = extRes.errorCode == null ? parseObject(extRes.body) : null;

        List<WidgetMarkdownParser.RawDoc> docs = WidgetMarkdownParser.parseDocsSyncResponse(docsJson);
        WidgetSnapshot fresh = WidgetMarkdownParser.buildFromHubPayloads(
                docs,
                liveInboxJson,
                extractionJson,
                config,
                lang,
                theme,
                origin,
                source,
                now
        );
        // Surface partial inbox failure softly only if both inbox calls failed for non-404 network reasons
        if (inboxRes.errorCode != null && !"E_NOT_FOUND".equals(inboxRes.errorCode)) {
            fresh.lastErrorCode = inboxRes.errorCode;
            fresh.lastErrorMessage = inboxRes.errorMessage;
            fresh.lastErrorAt = now.getTime();
        }
        return FetchResult.success(fresh);
    }

    private static FetchResult failWithPreserved(WidgetSnapshot prev, String code, String message, Date now) {
        WidgetSnapshot kept = prev != null ? WidgetSnapshot.fromJson(prev.toJson()) : WidgetSnapshot.disconnected("zh");
        kept.lastErrorCode = code;
        kept.lastErrorMessage = sanitizeMessage(message);
        kept.lastErrorAt = now.getTime();
        return FetchResult.failure(code, kept.lastErrorMessage, kept);
    }

    private static HttpOutcome getJson(String fullUrl, String token, int timeoutMs) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(fullUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Cache-Control", "no-store");
            conn.setRequestProperty("Authorization", "Bearer " + token);

            int status = conn.getResponseCode();
            InputStream stream = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
            String body = stream != null ? readBounded(stream, MAX_BODY_BYTES) : "";

            if (status >= 200 && status < 300) {
                return new HttpOutcome(status, body, null, null);
            }
            String serverCode = extractServerErrorCode(body);
            if (status == 401) {
                return new HttpOutcome(status, body, serverCode != null ? serverCode : "E_UNAUTHENTICATED", "HTTP 401 Unauthorized");
            }
            if (status == 403) {
                return new HttpOutcome(status, body, serverCode != null ? serverCode : "E_FORBIDDEN", "HTTP 403 Forbidden");
            }
            if (status == 404) {
                return new HttpOutcome(status, body, "E_NOT_FOUND", "HTTP 404 Not Found");
            }
            if (status == 429) {
                return new HttpOutcome(status, body, "E_RATE_LIMITED", "HTTP 429 Rate Limited");
            }
            if (status >= 500) {
                return new HttpOutcome(status, body, "E_HTTP_5XX", "HTTP " + status + " Server Error");
            }
            return new HttpOutcome(status, body, serverCode != null ? serverCode : "E_HTTP_" + status, "HTTP " + status);
        } catch (SocketTimeoutException e) {
            return new HttpOutcome(0, "", "E_TIMEOUT", "Request timed out");
        } catch (IOException e) {
            return new HttpOutcome(0, "", "E_NETWORK", e.getClass().getSimpleName() + ": " + sanitizeMessage(e.getMessage()));
        } catch (Exception e) {
            return new HttpOutcome(0, "", "E_NETWORK", sanitizeMessage(e.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readBounded(InputStream in, int maxBytes) throws IOException {
        try (InputStream stream = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = stream.read(buf)) != -1) {
                total += n;
                if (total > maxBytes) throw new IOException("Response exceeds size cap");
                out.write(buf, 0, n);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static JsonObject parseObject(String raw) {
        if (raw == null || raw.trim().isEmpty()) return null;
        try {
            JsonElement el = JsonParser.parseString(raw);
            return el.isJsonObject() ? el.getAsJsonObject() : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String extractServerErrorCode(String body) {
        JsonObject o = parseObject(body);
        if (o == null) return null;
        if (o.has("error") && o.get("error").isJsonObject()) {
            return WidgetModels.optStr(o.getAsJsonObject("error"), "code");
        }
        return WidgetModels.optStr(o, "code");
    }

    public static boolean isAuthError(String code) {
        return "E_UNAUTHENTICATED".equals(code) || "E_TOKEN_REVOKED".equals(code) || "E_FORBIDDEN".equals(code);
    }

    public static String normalizeBaseUrl(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        try {
            URI u = URI.create(trimmed);
            String scheme = u.getScheme();
            if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme)) return null;
            if (u.getUserInfo() != null) return null;
            while (trimmed.endsWith("/")) trimmed = trimmed.substring(0, trimmed.length() - 1);
            return trimmed;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String extractOrigin(String baseUrl) {
        try {
            URI u = URI.create(baseUrl);
            int port = u.getPort();
            return u.getScheme() + "://" + u.getHost() + (port > 0 ? ":" + port : "");
        } catch (Exception ignored) {
            return baseUrl;
        }
    }

    private static String sanitizeMessage(String msg) {
        if (msg == null || msg.trim().isEmpty()) return "Hub request failed";
        String s = msg.replaceAll("(?i)bearer\\s+\\S+", "Bearer [redacted]");
        return s.length() > 160 ? s.substring(0, 160) : s;
    }
}
