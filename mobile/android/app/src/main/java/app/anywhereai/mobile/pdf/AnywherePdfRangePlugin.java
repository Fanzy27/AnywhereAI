package app.anywhereai.mobile.pdf;

import android.content.Context;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import app.anywhereai.mobile.widget.WidgetStore;

/**
 * Capacitor Native Bridge for Android `PDFDataRangeTransport` (`0.2.0` Phase 3).
 *
 * Exposes `probe({ url, token, sessionId })` and `readRange({ url, token, sessionId, start, end })`
 * to WebView `pdfjs-dist` so large PDFs stream on-demand via HTTP `206 Partial Content`
 * without ever loading the whole file into WebView memory.
 *
 * Security invariants:
 *  - Restricts `url` strictly to the configured Hub origin + allowlisted Hub binary endpoints
 *    (blocks SSRF and cross-origin Bearer token exfiltration).
 *  - Catches all exceptions on background threads so Capacitor promises can never hang.
 */
@CapacitorPlugin(name = "AnywherePdfRange")
public class AnywherePdfRangePlugin extends Plugin {
    private final ExecutorService ioPool = Executors.newFixedThreadPool(3);

    private String resolveConfiguredHubUrl() {
        Context ctx = getContext();
        return ctx != null ? WidgetStore.getHubUrl(ctx) : null;
    }

    private String resolveEffectiveToken(String callerToken) {
        if (callerToken != null && !callerToken.trim().isEmpty()) {
            return callerToken.trim();
        }
        Context ctx = getContext();
        String stored = ctx != null ? WidgetStore.getHubToken(ctx) : null;
        return stored != null ? stored.trim() : "";
    }

    @PluginMethod
    public void probe(PluginCall call) {
        String url = call.getString("url", "");
        String configuredHub = resolveConfiguredHubUrl();
        if (!PdfRangeTransportHelper.isAllowedHubPdfRangeUrl(url, configuredHub)) {
            call.reject("PDF range URL is not an allowed Hub endpoint", "E_FORBIDDEN");
            return;
        }
        String token = resolveEffectiveToken(call.getString("token", ""));
        String sessionId = call.getString("sessionId", "");
        ioPool.execute(() -> {
            try {
                PdfRangeTransportHelper.ProbeResult res = PdfRangeTransportHelper.probe(
                        url, token, sessionId, PdfRangeTransportHelper.DEFAULT_TIMEOUT_MS
                );
                if (!res.ok) {
                    call.reject(res.errorMessage != null ? res.errorMessage : "Probe failed", res.errorCode != null ? res.errorCode : "E_NETWORK");
                    return;
                }
                JSObject out = new JSObject();
                out.put("status", res.status);
                out.put("totalBytes", res.totalBytes);
                out.put("acceptRanges", res.acceptRanges);
                if (res.contentType != null) out.put("contentType", res.contentType);
                if (res.etag != null) out.put("etag", res.etag);
                call.resolve(out);
            } catch (Throwable t) {
                call.reject("Unexpected PDF range probe error", "E_INTERNAL");
            }
        });
    }

    @PluginMethod
    public void readRange(PluginCall call) {
        String url = call.getString("url", "");
        String configuredHub = resolveConfiguredHubUrl();
        if (!PdfRangeTransportHelper.isAllowedHubPdfRangeUrl(url, configuredHub)) {
            call.reject("PDF range URL is not an allowed Hub endpoint", "E_FORBIDDEN");
            return;
        }
        String token = resolveEffectiveToken(call.getString("token", ""));
        String sessionId = call.getString("sessionId", "");
        Long startObj = call.getLong("start");
        Long endObj = call.getLong("end");
        if (startObj == null || endObj == null) {
            call.reject("start and end byte offsets are required", "E_VALIDATION");
            return;
        }
        final long start = startObj;
        final long end = endObj;
        ioPool.execute(() -> {
            try {
                PdfRangeTransportHelper.RangeChunkResult res = PdfRangeTransportHelper.readRange(
                        url, token, sessionId, start, end, PdfRangeTransportHelper.DEFAULT_TIMEOUT_MS
                );
                if (!res.ok) {
                    call.reject(res.errorMessage != null ? res.errorMessage : "Range read failed", res.errorCode != null ? res.errorCode : "E_NETWORK");
                    return;
                }
                JSObject out = new JSObject();
                out.put("status", res.status);
                out.put("start", res.start);
                out.put("end", res.end);
                out.put("totalBytes", res.totalBytes);
                out.put("base64", Base64.encodeToString(res.data != null ? res.data : new byte[0], Base64.NO_WRAP));
                call.resolve(out);
            } catch (Throwable t) {
                call.reject("Unexpected PDF range read error", "E_INTERNAL");
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        ioPool.shutdownNow();
        super.handleOnDestroy();
    }
}
