package app.anywhereai.mobile.widget;

import android.app.ActivityManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.app.NotificationManagerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.Date;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import app.anywhereai.mobile.widget.WidgetHubFetcher.FetchResult;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

/**
 * Capacitor 7 native bridge exposing Android Home Screen widget sync, background refresh,
 * OS permission/restriction diagnostics, and one-tap launcher pinning to the web UI.
 */
@CapacitorPlugin(name = "AnywhereWidget")
public class AnywhereWidgetPlugin extends Plugin {
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void getStatus(PluginCall call) {
        Context ctx = getContext();
        WidgetConfig cfg = WidgetStore.loadConfig(ctx);
        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);

        int todos = BaseAnywhereWidgetProvider.countPinned(ctx, AnywhereTodoWidgetProvider.class);
        int inbox = BaseAnywhereWidgetProvider.countPinned(ctx, AnywhereInboxWidgetProvider.class);
        int schedule = BaseAnywhereWidgetProvider.countPinned(ctx, AnywhereScheduleWidgetProvider.class);
        int total = todos + inbox + schedule;

        boolean pinSupported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && mgr.isRequestPinAppWidgetSupported();

        boolean backgroundRestricted = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            if (am != null) backgroundRestricted = am.isBackgroundRestricted();
        }

        boolean ignoringBattery = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (pm != null) ignoringBattery = pm.isIgnoringBatteryOptimizations(ctx.getPackageName());
        }

        boolean notifEnabled = NotificationManagerCompat.from(ctx).areNotificationsEnabled();

        JSObject pinned = new JSObject();
        pinned.put("todos", todos);
        pinned.put("inbox", inbox);
        pinned.put("schedule", schedule);
        pinned.put("total", total);

        JSObject res = new JSObject();
        res.put("platform", "android");
        res.put("supported", true);
        res.put("bridgeAvailable", true);
        res.put("pinSupported", pinSupported);
        res.put("appGroupAvailable", true);
        res.put("pinnedCounts", pinned);
        res.put("backgroundRestricted", backgroundRestricted);
        res.put("ignoringBatteryOptimizations", ignoringBattery);
        res.put("notificationsEnabled", notifEnabled);
        res.put("hasCredentials", WidgetStore.hasCredentials(ctx));
        res.put("configured", cfg.configured);
        long lastSync = WidgetStore.getLastSyncAt(ctx);
        res.put("lastSyncAt", lastSync > 0 ? lastSync : JSObject.NULL);
        String lastSrc = WidgetStore.getLastRefreshSource(ctx);
        res.put("lastRefreshSource", lastSrc != null ? lastSrc : JSObject.NULL);
        String errCode = WidgetStore.getLastErrorCode(ctx);
        res.put("lastErrorCode", errCode != null ? errCode : JSObject.NULL);
        String errMsg = WidgetStore.getLastErrorMessage(ctx);
        res.put("lastErrorMessage", errMsg != null ? errMsg : JSObject.NULL);
        long errAt = WidgetStore.getLastErrorAt(ctx);
        res.put("lastErrorAt", errAt > 0 ? errAt : JSObject.NULL);
        res.put("refreshIntervalMinutes", cfg.refreshIntervalMinutes);
        call.resolve(res);
    }

    @PluginMethod
    public void syncSnapshot(PluginCall call) {
        final Context app = getContext().getApplicationContext();
        final String configJson = call.getObject("config") != null ? call.getObject("config").toString() : null;
        final String snapshotJson = call.getObject("snapshot") != null ? call.getObject("snapshot").toString() : null;
        final JSObject hubObj = call.getObject("hub");
        final String hubUrl = hubObj != null ? hubObj.getString("url", "") : "";
        final String hubToken = hubObj != null ? hubObj.getString("token", "") : "";

        EXECUTOR.execute(() -> {
            if (configJson != null) {
                WidgetConfig cfg = WidgetConfig.fromJsonString(configJson);
                WidgetStore.saveConfig(app, cfg);
            }
            WidgetSnapshot snap = snapshotJson != null ? WidgetSnapshot.fromJsonString(snapshotJson) : null;
            boolean isLiveMode = snap != null && "live".equals(snap.mode);
            if (hubUrl != null && !hubUrl.isEmpty() && hubToken != null && !hubToken.isEmpty()) {
                WidgetStore.saveCredentials(app, hubUrl, hubToken);
            } else if (!isLiveMode) {
                // Wipe stale encrypted credentials when web explicitly syncs a disconnected state.
                WidgetStore.clearCredentials(app);
            }
            long syncedAt = System.currentTimeMillis();
            if (snap != null) {
                if (snap.generatedAt <= 0) snap.generatedAt = syncedAt;
                syncedAt = snap.generatedAt;
                WidgetStore.saveSnapshot(app, snap, isLiveMode);
            }

            BaseAnywhereWidgetProvider.refreshAllWidgets(app, false);
            WidgetRefreshJobService.syncSchedule(app);

            JSObject res = new JSObject();
            res.put("ok", true);
            res.put("syncedAt", syncedAt);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void clearCredentials(PluginCall call) {
        final Context app = getContext().getApplicationContext();
        EXECUTOR.execute(() -> {
            WidgetStore.clearCredentials(app);
            BaseAnywhereWidgetProvider.refreshAllWidgets(app, false);
            WidgetRefreshJobService.syncSchedule(app);
            JSObject res = new JSObject();
            res.put("ok", true);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void refreshNow(PluginCall call) {
        final Context app = getContext().getApplicationContext();
        EXECUTOR.execute(() -> {
            if (!WidgetStore.hasCredentials(app)) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("code", "E_UNAUTHENTICATED");
                res.put("message", "No server credentials stored");
                call.resolve(res);
                return;
            }
            WidgetConfig cfg = WidgetStore.loadConfig(app);
            WidgetSnapshot prev = WidgetStore.loadSnapshot(app);
            FetchResult fetched = WidgetHubFetcher.fetch(
                    WidgetStore.getHubUrl(app),
                    WidgetStore.getHubToken(app),
                    cfg,
                    prev,
                    prev.lang,
                    prev.theme,
                    WidgetModels.SOURCE_MANUAL,
                    new Date()
            );
            if (fetched.ok) {
                WidgetStore.saveSnapshot(app, fetched.snapshot, true);
                BaseAnywhereWidgetProvider.refreshAllWidgets(app, false);
                JSObject counts = new JSObject();
                counts.put("todos", fetched.snapshot.todosTotalOpen);
                counts.put("inbox", fetched.snapshot.inboxTotalCount);
                counts.put("events", fetched.snapshot.eventsTotalCount);
                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("syncedAt", fetched.snapshot.generatedAt);
                res.put("counts", counts);
                call.resolve(res);
            } else {
                WidgetStore.saveSnapshot(app, fetched.snapshot, false);
                WidgetStore.recordError(app, fetched.errorCode, fetched.errorMessage, System.currentTimeMillis());
                BaseAnywhereWidgetProvider.refreshAllWidgets(app, false);
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("code", fetched.errorCode);
                res.put("message", fetched.errorMessage);
                call.resolve(res);
            }
        });
    }

    @PluginMethod
    public void requestPinWidget(PluginCall call) {
        Context ctx = getContext();
        String kind = call.getString("kind", WidgetModels.CAT_TODOS);
        if (!WidgetModels.isValidCategory(kind)) kind = WidgetModels.CAT_TODOS;

        JSObject res = new JSObject();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            res.put("ok", false);
            res.put("status", "unsupported_os");
            call.resolve(res);
            return;
        }
        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);
        if (!mgr.isRequestPinAppWidgetSupported()) {
            res.put("ok", false);
            res.put("status", "unsupported_launcher");
            call.resolve(res);
            return;
        }

        Class<?> cls = BaseAnywhereWidgetProvider.providerClassFor(kind);
        ComponentName provider = new ComponentName(ctx, cls);
        Intent callbackIntent = new Intent(ctx, cls);
        callbackIntent.setAction(AppWidgetManager.ACTION_APPWIDGET_UPDATE);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
        PendingIntent successCallback = PendingIntent.getBroadcast(ctx, kind.hashCode(), callbackIntent, flags);

        try {
            boolean requested = mgr.requestPinAppWidget(provider, null, successCallback);
            res.put("ok", requested);
            res.put("status", requested ? "requested" : "denied");
        } catch (Exception e) {
            res.put("ok", false);
            res.put("status", "denied");
            res.put("message", e.getMessage());
        }
        call.resolve(res);
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Context ctx = getContext();
        JSObject res = new JSObject();
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.fromParts("package", ctx.getPackageName(), null));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
            res.put("ok", true);
        } catch (Exception e) {
            res.put("ok", false);
        }
        call.resolve(res);
    }
}
