package app.anywhereai.mobile;

import android.Manifest;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.PermissionRequest;
import android.webkit.WebView;

import androidx.annotation.NonNull;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

import app.anywhereai.mobile.pdf.AnywherePdfRangePlugin;
import app.anywhereai.mobile.widget.AnywhereWidgetPlugin;

public class MainActivity extends BridgeActivity {
    private static final int REQ_WEBVIEW_AUDIO = 9421;
    private PermissionRequest pendingWebAudioRequest;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(AnywhereSpeechPlugin.class);
        registerPlugin(AnywhereWidgetPlugin.class);
        registerPlugin(AnywhereUpdaterPlugin.class);
        registerPlugin(AnywherePdfRangePlugin.class);
        super.onCreate(savedInstanceState);
        // Remote inspection only in debug builds; release APKs keep the WebView closed to DevTools.
        boolean debuggable = (getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (debuggable) WebView.setWebContentsDebuggingEnabled(true);

        // Allow WebView getUserMedia(audio) strictly for our own Capacitor app origin after runtime
        // RECORD_AUDIO grant, so self-hosted Hub SenseVoice fallback can capture microphone audio.
        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView webView = this.bridge.getWebView();
            webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
            webView.setWebChromeClient(new BridgeWebChromeClient(this.bridge) {
                @Override
                public void onPermissionRequest(final PermissionRequest request) {
                    if (isAudioOnlyAppOriginRequest(request)) {
                        runOnUiThread(() -> handleAudioPermissionRequest(request));
                        return;
                    }
                    super.onPermissionRequest(request);
                }
            });
        }
    }

    private boolean isAudioOnlyAppOriginRequest(PermissionRequest request) {
        if (request == null) return false;
        String[] resources = request.getResources();
        if (resources == null || resources.length != 1) return false;
        if (!PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resources[0])) return false;
        Uri origin = request.getOrigin();
        if (origin == null) return false;
        String host = origin.getHost();
        String scheme = origin.getScheme();
        return "localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host) || "capacitor".equalsIgnoreCase(scheme);
    }

    private void handleAudioPermissionRequest(PermissionRequest request) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
            return;
        }
        if (pendingWebAudioRequest != null) {
            try { pendingWebAudioRequest.deny(); } catch (Throwable ignored) {}
        }
        pendingWebAudioRequest = request;
        ActivityCompat.requestPermissions(this, new String[] { Manifest.permission.RECORD_AUDIO }, REQ_WEBVIEW_AUDIO);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        if (requestCode == REQ_WEBVIEW_AUDIO && pendingWebAudioRequest != null) {
            PermissionRequest req = pendingWebAudioRequest;
            pendingWebAudioRequest = null;
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted) req.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
            else req.deny();
            return;
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }
}
