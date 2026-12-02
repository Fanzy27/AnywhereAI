package app.anywhereai.mobile.widget;

import android.content.Context;
import android.content.SharedPreferences;

import app.anywhereai.mobile.widget.WidgetModels.InstanceOverride;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

/**
 * Private on-device persistence for AnywhereAI Android widgets (`Context.MODE_PRIVATE`).
 * Stores widget config, per-instance overrides, latest snapshot, sync/error telemetry,
 * and hub credentials (wiped immediately when user disconnects).
 */
public final class WidgetStore {
    private static final String PREFS = "anywhereai_widgets_v1";
    private static final String K_HUB_URL = "hub_url";
    private static final String K_HUB_TOKEN = "hub_token";
    private static final String K_CONFIG = "config_json";
    private static final String K_SNAPSHOT = "snapshot_json";
    private static final String K_LAST_SYNC_AT = "last_sync_at";
    private static final String K_LAST_SOURCE = "last_source";
    private static final String K_LAST_ERR_CODE = "last_err_code";
    private static final String K_LAST_ERR_MSG = "last_err_msg";
    private static final String K_LAST_ERR_AT = "last_err_at";
    private static final String K_INSTANCE_PREFIX = "instance_";

    private WidgetStore() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static synchronized WidgetConfig loadConfig(Context ctx) {
        return WidgetConfig.fromJsonString(prefs(ctx).getString(K_CONFIG, null));
    }

    public static synchronized void saveConfig(Context ctx, WidgetConfig config) {
        prefs(ctx).edit().putString(K_CONFIG, config.toJson().toString()).commit();
    }

    public static synchronized WidgetSnapshot loadSnapshot(Context ctx) {
        return WidgetSnapshot.fromJsonString(prefs(ctx).getString(K_SNAPSHOT, null));
    }

    public static synchronized void saveSnapshot(Context ctx, WidgetSnapshot snapshot, boolean clearError) {
        SharedPreferences.Editor ed = prefs(ctx).edit()
                .putString(K_SNAPSHOT, snapshot.toJson().toString());
        if (snapshot.generatedAt > 0 && "live".equals(snapshot.mode)) {
            ed.putLong(K_LAST_SYNC_AT, snapshot.generatedAt);
            ed.putString(K_LAST_SOURCE, snapshot.source != null ? snapshot.source : WidgetModels.SOURCE_APP);
        }
        if (clearError && snapshot.lastErrorCode == null) {
            ed.remove(K_LAST_ERR_CODE).remove(K_LAST_ERR_MSG).remove(K_LAST_ERR_AT);
        } else if (snapshot.lastErrorCode != null) {
            ed.putString(K_LAST_ERR_CODE, snapshot.lastErrorCode);
            ed.putString(K_LAST_ERR_MSG, snapshot.lastErrorMessage != null ? snapshot.lastErrorMessage : "");
            ed.putLong(K_LAST_ERR_AT, snapshot.lastErrorAt > 0 ? snapshot.lastErrorAt : System.currentTimeMillis());
        }
        ed.commit();
    }

    public static synchronized void recordError(Context ctx, String code, String message, long atMs) {
        prefs(ctx).edit()
                .putString(K_LAST_ERR_CODE, code)
                .putString(K_LAST_ERR_MSG, message != null ? message : "")
                .putLong(K_LAST_ERR_AT, atMs)
                .commit();
    }

    public static synchronized void saveCredentials(Context ctx, String url, String token) {
        if (url == null || url.trim().isEmpty() || token == null || token.trim().isEmpty()) {
            clearCredentials(ctx);
            return;
        }
        prefs(ctx).edit()
                .putString(K_HUB_URL, url.trim())
                .putString(K_HUB_TOKEN, token.trim())
                .commit();
    }

    public static synchronized void clearCredentials(Context ctx) {
        WidgetSnapshot current = loadSnapshot(ctx);
        WidgetSnapshot empty = WidgetSnapshot.disconnected(current.lang);
        prefs(ctx).edit()
                .remove(K_HUB_URL)
                .remove(K_HUB_TOKEN)
                .remove(K_LAST_ERR_CODE)
                .remove(K_LAST_ERR_MSG)
                .remove(K_LAST_ERR_AT)
                .putString(K_SNAPSHOT, empty.toJson().toString())
                .commit();
    }

    public static synchronized String getHubUrl(Context ctx) {
        return prefs(ctx).getString(K_HUB_URL, null);
    }

    public static synchronized String getHubToken(Context ctx) {
        return prefs(ctx).getString(K_HUB_TOKEN, null);
    }

    public static synchronized boolean hasCredentials(Context ctx) {
        String u = getHubUrl(ctx);
        String t = getHubToken(ctx);
        return u != null && !u.trim().isEmpty() && t != null && !t.trim().isEmpty();
    }

    public static synchronized long getLastSyncAt(Context ctx) {
        return prefs(ctx).getLong(K_LAST_SYNC_AT, 0);
    }

    public static synchronized String getLastRefreshSource(Context ctx) {
        return prefs(ctx).getString(K_LAST_SOURCE, null);
    }

    public static synchronized String getLastErrorCode(Context ctx) {
        return prefs(ctx).getString(K_LAST_ERR_CODE, null);
    }

    public static synchronized String getLastErrorMessage(Context ctx) {
        return prefs(ctx).getString(K_LAST_ERR_MSG, null);
    }

    public static synchronized long getLastErrorAt(Context ctx) {
        return prefs(ctx).getLong(K_LAST_ERR_AT, 0);
    }

    public static synchronized void saveInstanceOverride(Context ctx, int appWidgetId, InstanceOverride ov) {
        if (ov == null) {
            removeInstanceOverride(ctx, appWidgetId);
            return;
        }
        prefs(ctx).edit().putString(K_INSTANCE_PREFIX + appWidgetId, ov.toJson().toString()).commit();
    }

    public static synchronized InstanceOverride loadInstanceOverride(Context ctx, int appWidgetId) {
        return InstanceOverride.fromJsonString(prefs(ctx).getString(K_INSTANCE_PREFIX + appWidgetId, null));
    }

    public static synchronized void removeInstanceOverride(Context ctx, int appWidgetId) {
        prefs(ctx).edit().remove(K_INSTANCE_PREFIX + appWidgetId).commit();
    }
}
