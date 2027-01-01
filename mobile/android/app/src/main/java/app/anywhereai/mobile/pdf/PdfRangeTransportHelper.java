package app.anywhereai.mobile.pdf;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.Locale;

/**
 * Pure Java HTTP Range (`Accept-Ranges: bytes` / `206 Partial Content`) chunk fetcher backing
 * Android's `PDFDataRangeTransport` (`0.2.0` Phase 3).
 *
 * Security & memory invariants:
 *  - NEVER buffers an entire PDF into heap memory: fetches only bounded byte slices (<= MAX_CHUNK_BYTES = 4 MiB).
 *  - Disables HTTP auto-redirects (`setInstanceFollowRedirects(false)`) so Bearer tokens can NEVER leak cross-origin.
 *  - Rejects non-http(s) schemes and URLs containing embedded userinfo credentials.
 *  - Zero Android framework dependencies so JVM JUnit tests verify every edge case directly.
 */
public final class PdfRangeTransportHelper {
    public static final int DEFAULT_TIMEOUT_MS = 15_000;
    public static final int MAX_CHUNK_BYTES = 4 * 1024 * 1024;

    private PdfRangeTransportHelper() {}

    public static final class ProbeResult {
        public final boolean ok;
        public final int status;
        public final long totalBytes;
        public final boolean acceptRanges;
        public final String contentType;
        public final String etag;
        public final String errorCode;
        public final String errorMessage;

        private ProbeResult(boolean ok, int status, long totalBytes, boolean acceptRanges, String contentType, String etag, String errorCode, String errorMessage) {
            this.ok = ok;
            this.status = status;
            this.totalBytes = totalBytes;
            this.acceptRanges = acceptRanges;
            this.contentType = contentType;
            this.etag = etag;
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }

        public static ProbeResult success(int status, long totalBytes, boolean acceptRanges, String contentType, String etag) {
            return new ProbeResult(true, status, totalBytes, acceptRanges, contentType, etag, null, null);
        }

        public static ProbeResult failure(int status, String errorCode, String errorMessage) {
            return new ProbeResult(false, status, -1, false, null, null, errorCode, errorMessage);
        }
    }

    public static final class RangeChunkResult {
        public final boolean ok;
        public final int status;
        public final long start;
        public final long end;
        public final long totalBytes;
        public final byte[] data;
        public final String errorCode;
        public final String errorMessage;

        private RangeChunkResult(boolean ok, int status, long start, long end, long totalBytes, byte[] data, String errorCode, String errorMessage) {
            this.ok = ok;
            this.status = status;
            this.start = start;
            this.end = end;
            this.totalBytes = totalBytes;
            this.data = data;
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }

        public static RangeChunkResult success(int status, long start, long end, long totalBytes, byte[] data) {
            return new RangeChunkResult(true, status, start, end, totalBytes, data, null, null);
        }

        public static RangeChunkResult failure(int status, String errorCode, String errorMessage) {
            return new RangeChunkResult(false, status, 0, 0, -1, null, errorCode, errorMessage);
        }
    }

    public static boolean isSafeHeaderValue(String raw) {
        if (raw == null) return true;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c < 0x20 || c >= 0x7f) return false;
        }
        return true;
    }

    public static boolean isSafeHttpUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        String trimmed = rawUrl.trim();
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c < 0x20 || c == 0x7f) return false;
        }
        try {
            URI u = URI.create(trimmed);
            String scheme = u.getScheme();
            if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme)) return false;
            if (u.getUserInfo() != null) return false;
            return u.getHost() != null && !u.getHost().isEmpty();
        } catch (Exception ignored) {
            return false;
        }
    }

    private static int effectivePort(URI u) {
        int port = u.getPort();
        if (port > 0) return port;
        return "https".equalsIgnoreCase(u.getScheme()) ? 443 : 80;
    }

    /**
     * Enforce origin & path confinement for Android Capacitor native range requests:
     *  - Rejects path traversal (`..`, `%2e`, `\`) and requires an allowlisted Hub binary endpoint path.
     *  - When a configured Hub URL is known, requires exact `(scheme, host, effectivePort)` match so
     *    Bearer tokens can NEVER be sent cross-origin and arbitrary LAN/metadata SSRF is blocked.
     */
    public static boolean isAllowedHubPdfRangeUrl(String rawUrl, String configuredHubUrl) {
        if (!isSafeHttpUrl(rawUrl)) return false;
        try {
            URI target = URI.create(rawUrl.trim());
            String rawPath = target.getRawPath();
            if (rawPath == null || rawPath.isEmpty()) return false;
            String lowerRaw = rawPath.toLowerCase(Locale.ROOT);
            if (lowerRaw.contains("..") || lowerRaw.contains("%2e") || lowerRaw.contains("\\") || lowerRaw.contains("%5c")) {
                return false;
            }
            boolean allowedPath =
                    (rawPath.startsWith("/api/v1/plugins/") && rawPath.contains("/blobs/"))
                            || rawPath.startsWith("/api/v1/attachments/")
                            || rawPath.startsWith("/api/v1/docs/assets/")
                            || (rawPath.startsWith("/api/v1/sessions/") && rawPath.endsWith("/files/raw"))
                            || (rawPath.startsWith("/api/v1/devices/") && rawPath.endsWith("/files/raw"));
            if (!allowedPath) return false;

            if (configuredHubUrl != null && !configuredHubUrl.trim().isEmpty()) {
                if (!isSafeHttpUrl(configuredHubUrl)) return false;
                URI hub = URI.create(configuredHubUrl.trim());
                if (!target.getScheme().equalsIgnoreCase(hub.getScheme())) return false;
                if (!target.getHost().equalsIgnoreCase(hub.getHost())) return false;
                if (effectivePort(target) != effectivePort(hub)) return false;
            } else {
                String host = target.getHost().toLowerCase(Locale.ROOT);
                if ("169.254.169.254".equals(host) || "metadata.google.internal".equals(host)) {
                    return false;
                }
            }
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static long parseContentLengthHeader(HttpURLConnection conn) {
        String raw = conn.getHeaderField("Content-Length");
        if (raw != null && !raw.trim().isEmpty()) {
            try {
                long parsed = Long.parseLong(raw.trim());
                if (parsed >= 0L) return parsed;
            } catch (NumberFormatException ignored) {
                // fallback below
            }
        }
        int len = conn.getContentLength();
        return len >= 0 ? (long) len : -1L;
    }

    /** Parse `Content-Range: bytes start-end/total` -> returns `[start, end, total]` or null. */
    public static long[] parseContentRange(String header) {
        if (header == null) return null;
        String trimmed = header.trim();
        if (!trimmed.toLowerCase(Locale.ROOT).startsWith("bytes ")) return null;
        String rest = trimmed.substring(6).trim();
        int slash = rest.indexOf('/');
        if (slash <= 0) return null;
        String rangePart = rest.substring(0, slash).trim();
        String totalPart = rest.substring(slash + 1).trim();
        int dash = rangePart.indexOf('-');
        if (dash <= 0) return null;
        try {
            long start = Long.parseLong(rangePart.substring(0, dash).trim());
            long end = Long.parseLong(rangePart.substring(dash + 1).trim());
            long total = "*".equals(totalPart) ? -1L : Long.parseLong(totalPart);
            if (start < 0 || end < start) return null;
            return new long[] { start, end, total };
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    /** Probe `HEAD` metadata (`Content-Length` & `Accept-Ranges: bytes`) without downloading the PDF body. */
    public static ProbeResult probe(String urlString, String bearerToken, String sessionId, int timeoutMs) {
        if (!isSafeHttpUrl(urlString)) {
            return ProbeResult.failure(0, "E_VALIDATION", "Invalid PDF range URL");
        }
        String cleanToken = bearerToken != null ? bearerToken.trim() : "";
        String cleanSessionId = sessionId != null ? sessionId.trim() : "";
        if (!isSafeHeaderValue(cleanToken) || !isSafeHeaderValue(cleanSessionId)) {
            return ProbeResult.failure(0, "E_VALIDATION", "Invalid control characters in PDF range headers");
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlString.trim());
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("HEAD");
            conn.setConnectTimeout(timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);
            conn.setReadTimeout(timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            if (!cleanToken.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + cleanToken);
            }
            if (!cleanSessionId.isEmpty()) {
                conn.setRequestProperty("X-AA-Session-Id", cleanSessionId);
            }

            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                return ProbeResult.failure(status, "E_REDIRECT_BLOCKED", "HTTP redirect blocked to protect Bearer token");
            }
            if (status == 401) return ProbeResult.failure(status, "E_UNAUTHENTICATED", "HTTP 401 Unauthorized");
            if (status == 403) return ProbeResult.failure(status, "E_FORBIDDEN", "HTTP 403 Forbidden");
            if (status == 404) return ProbeResult.failure(status, "E_NOT_FOUND", "HTTP 404 Not Found");
            if (status < 200 || status >= 300) {
                return ProbeResult.failure(status, "E_HTTP_" + status, "HTTP " + status);
            }

            long totalBytes = parseContentLengthHeader(conn);
            String acceptRanges = conn.getHeaderField("Accept-Ranges");
            boolean supportsRange = acceptRanges != null && "bytes".equalsIgnoreCase(acceptRanges.trim());
            return ProbeResult.success(status, totalBytes, supportsRange, conn.getContentType(), conn.getHeaderField("ETag"));
        } catch (IOException e) {
            return ProbeResult.failure(0, "E_NETWORK", sanitize(e.getMessage()));
        } catch (Exception e) {
            return ProbeResult.failure(0, "E_NETWORK", sanitize(e.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Fetch a bounded byte slice `[start, endInclusive]` via HTTP `Range: bytes=start-end` (`206 Partial Content`). */
    public static RangeChunkResult readRange(
            String urlString,
            String bearerToken,
            String sessionId,
            long start,
            long endInclusive,
            int timeoutMs
    ) {
        if (!isSafeHttpUrl(urlString)) {
            return RangeChunkResult.failure(0, "E_VALIDATION", "Invalid PDF range URL");
        }
        String cleanToken = bearerToken != null ? bearerToken.trim() : "";
        String cleanSessionId = sessionId != null ? sessionId.trim() : "";
        if (!isSafeHeaderValue(cleanToken) || !isSafeHeaderValue(cleanSessionId)) {
            return RangeChunkResult.failure(0, "E_VALIDATION", "Invalid control characters in PDF range headers");
        }
        if (start < 0 || endInclusive < start) {
            return RangeChunkResult.failure(0, "E_VALIDATION", "Invalid byte range bounds");
        }
        // Subtraction cannot overflow because 0 <= start <= endInclusive (guards against endInclusive == Long.MAX_VALUE)
        if ((endInclusive - start) >= MAX_CHUNK_BYTES) {
            return RangeChunkResult.failure(0, "E_VALIDATION", "Requested chunk exceeds 4 MiB cap");
        }

        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlString.trim());
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);
            conn.setReadTimeout(timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestProperty("Range", "bytes=" + start + "-" + endInclusive);
            if (!cleanToken.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + cleanToken);
            }
            if (!cleanSessionId.isEmpty()) {
                conn.setRequestProperty("X-AA-Session-Id", cleanSessionId);
            }

            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                return RangeChunkResult.failure(status, "E_REDIRECT_BLOCKED", "HTTP redirect blocked to protect Bearer token");
            }
            if (status == 401) return RangeChunkResult.failure(status, "E_UNAUTHENTICATED", "HTTP 401 Unauthorized");
            if (status == 403) return RangeChunkResult.failure(status, "E_FORBIDDEN", "HTTP 403 Forbidden");
            if (status == 404) return RangeChunkResult.failure(status, "E_NOT_FOUND", "HTTP 404 Not Found");
            if (status == 416) return RangeChunkResult.failure(status, "E_RANGE_UNSATISFIABLE", "HTTP 416 Range Not Satisfiable");
            if (status != 206 && status != 200) {
                return RangeChunkResult.failure(status, "E_HTTP_" + status, "Unexpected HTTP " + status);
            }

            byte[] chunk = readBoundedBytes(conn.getInputStream(), MAX_CHUNK_BYTES);
            if (status == 206) {
                long[] cr = parseContentRange(conn.getHeaderField("Content-Range"));
                long actualStart = cr != null ? cr[0] : start;
                long actualEnd = cr != null ? cr[1] : (start + chunk.length - 1);
                long total = cr != null ? cr[2] : -1L;
                return RangeChunkResult.success(206, actualStart, actualEnd, total, chunk);
            }
            // Server ignored Range and returned 200: safely slice only the requested window (overflow-safe).
            if (start >= chunk.length) {
                return RangeChunkResult.failure(416, "E_RANGE_UNSATISFIABLE", "Requested byte range beyond EOF");
            }
            int sliceStart = (int) start;
            long clampedEnd = Math.min((long) chunk.length - 1L, endInclusive);
            int sliceLen = (int) (clampedEnd - start + 1L);
            byte[] sliced = new byte[Math.max(0, sliceLen)];
            if (sliced.length > 0) {
                System.arraycopy(chunk, sliceStart, sliced, 0, sliced.length);
            }
            return RangeChunkResult.success(200, sliceStart, sliceStart + sliced.length - 1L, chunk.length, sliced);
        } catch (IOException e) {
            return RangeChunkResult.failure(0, "E_NETWORK", sanitize(e.getMessage()));
        } catch (Exception e) {
            return RangeChunkResult.failure(0, "E_NETWORK", sanitize(e.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static byte[] readBoundedBytes(InputStream in, int cap) throws IOException {
        try (InputStream stream = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = stream.read(buf)) != -1) {
                total += n;
                if (total > cap) {
                    throw new IOException("PDF range response exceeded " + cap + " bytes");
                }
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private static String sanitize(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "PDF range request failed";
        String redacted = raw.replaceAll("(?i)bearer\\s+\\S+", "Bearer [redacted]");
        return redacted.length() > 160 ? redacted.substring(0, 160) : redacted;
    }
}
