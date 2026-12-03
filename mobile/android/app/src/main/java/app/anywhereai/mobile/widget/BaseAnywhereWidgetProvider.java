package app.anywhereai.mobile.widget;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.view.View;
import android.widget.RemoteViews;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import app.anywhereai.mobile.MainActivity;
import app.anywhereai.mobile.R;
import app.anywhereai.mobile.widget.WidgetHubFetcher.FetchResult;
import app.anywhereai.mobile.widget.WidgetModels.InstanceOverride;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

/**
 * Shared AppWidgetProvider for AnywhereAI Todos / Inbox / Schedule Home Screen widgets.
 * Supports:
 *  - Instant render from local snapshot cache
 *  - On-widget manual refresh (runs background HTTP sync without opening the app)
 *  - Clear status messages for disconnected, auth denied, refresh failed, disabled category, and empty data
 *  - Deep links directly into the matching screen inside AnywhereAI
 */
public abstract class BaseAnywhereWidgetProvider extends AppWidgetProvider {
    public static final String ACTION_REFRESH_WIDGET = "app.anywhereai.mobile.widget.ACTION_REFRESH_WIDGET";
    public static final String ACTION_OPEN_DEEP_LINK = "app.anywhereai.mobile.widget.ACTION_OPEN_DEEP_LINK";
    public static final String EXTRA_DEEP_LINK = "extra_widget_deep_link";
    public static final String EXTRA_WIDGET_ID = "extra_widget_id";

    private static final ExecutorService REFRESH_EXECUTOR = Executors.newSingleThreadExecutor();

    protected abstract String getCategory();

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        for (int id : appWidgetIds) {
            renderWidget(context, appWidgetManager, id, getCategory(), false);
        }
        WidgetRefreshJobService.syncSchedule(context);
    }

    @Override
    public void onEnabled(Context context) {
        super.onEnabled(context);
        WidgetRefreshJobService.syncSchedule(context);
    }

    @Override
    public void onDisabled(Context context) {
        super.onDisabled(context);
        WidgetRefreshJobService.syncSchedule(context);
    }

    @Override
    public void onDeleted(Context context, int[] appWidgetIds) {
        super.onDeleted(context, appWidgetIds);
        for (int id : appWidgetIds) {
            WidgetStore.removeInstanceOverride(context, id);
        }
        WidgetRefreshJobService.syncSchedule(context);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent == null || intent.getAction() == null) return;

        if (ACTION_OPEN_DEEP_LINK.equals(intent.getAction())) {
            String link = WidgetModels.sanitizeWidgetDeepLink(intent.getStringExtra(EXTRA_DEEP_LINK), getCategory());
            openDeepLink(context, link);
            return;
        }

        if (ACTION_REFRESH_WIDGET.equals(intent.getAction())) {
            final Context app = context.getApplicationContext();
            refreshAllWidgets(app, true);
            final PendingResult pendingResult = goAsync();
            REFRESH_EXECUTOR.execute(() -> {
                try {
                    if (!WidgetStore.hasCredentials(app)) {
                        WidgetStore.recordError(app, "E_UNAUTHENTICATED", "Server not connected", System.currentTimeMillis());
                        refreshAllWidgets(app, false);
                        return;
                    }
                    WidgetConfig cfg = WidgetStore.loadConfig(app);
                    WidgetSnapshot prev = WidgetStore.loadSnapshot(app);
                    FetchResult res = WidgetHubFetcher.fetch(
                            WidgetStore.getHubUrl(app),
                            WidgetStore.getHubToken(app),
                            cfg,
                            prev,
                            prev.lang,
                            prev.theme,
                            WidgetModels.SOURCE_MANUAL,
                            new Date()
                    );
                    if (res.ok) {
                        WidgetStore.saveSnapshot(app, res.snapshot, true);
                    } else {
                        WidgetStore.saveSnapshot(app, res.snapshot, false);
                        WidgetStore.recordError(app, res.errorCode, res.errorMessage, System.currentTimeMillis());
                    }
                    refreshAllWidgets(app, false);
                } finally {
                    pendingResult.finish();
                }
            });
        }
    }

    public static void renderWidget(
            Context context,
            AppWidgetManager mgr,
            int appWidgetId,
            String category,
            boolean refreshing
    ) {
        WidgetSnapshot snap = WidgetStore.loadSnapshot(context);
        WidgetConfig cfg = WidgetStore.loadConfig(context);
        InstanceOverride ov = WidgetStore.loadInstanceOverride(context, appWidgetId);
        boolean zh = !"en".equals(snap.lang);

        RemoteViews rv = new RemoteViews(context.getPackageName(), R.layout.widget_anywhere);

        // Header title & count
        rv.setTextViewText(R.id.widget_title, categoryTitle(category, zh));
        int badgeCount = badgeCountFor(category, snap, cfg, ov);
        rv.setTextViewText(R.id.widget_badge, String.valueOf(badgeCount));

        String effectiveFilter = (ov != null && ov.projectFilter != null) ? ov.projectFilter : cfg.projectFilter;
        String effectiveLabel = (ov != null && ov.projectFilter != null) ? ov.projectFilterLabel : cfg.projectFilterLabel;
        if (!WidgetModels.CAT_INBOX.equals(category) && effectiveFilter != null && !effectiveFilter.isEmpty()) {
            rv.setViewVisibility(R.id.widget_project_chip, View.VISIBLE);
            rv.setTextViewText(R.id.widget_project_chip, (effectiveLabel != null && !effectiveLabel.isEmpty()) ? effectiveLabel : effectiveFilter);
        } else {
            rv.setViewVisibility(R.id.widget_project_chip, View.GONE);
        }

        // Error / warning state
        String errCode = WidgetStore.getLastErrorCode(context);
        if (errCode == null) errCode = snap.lastErrorCode;

        // Header tap → open matching page (route auth errors directly to server settings)
        String headerDeepLink = (!"live".equals(snap.mode) || (errCode != null && WidgetHubFetcher.isAuthError(errCode)))
                ? "anywhereai://open?page=settings&param=server"
                : (!cfg.isCategoryEnabled(category) ? "anywhereai://open?page=settings&param=widgets" : defaultDeepLinkForCategory(category));
        rv.setOnClickPendingIntent(R.id.widget_header_clickable, deepLinkPendingIntent(context, appWidgetId * 10 + 1, headerDeepLink));

        // Refresh button tap → broadcast ACTION_REFRESH_WIDGET (no app launch!)
        Intent refreshIntent = new Intent(context, providerClassFor(category));
        refreshIntent.setAction(ACTION_REFRESH_WIDGET);
        refreshIntent.putExtra(EXTRA_WIDGET_ID, appWidgetId);
        PendingIntent refreshPi = PendingIntent.getBroadcast(
                context,
                appWidgetId * 10 + 2,
                refreshIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | immutableFlag()
        );
        rv.setOnClickPendingIntent(R.id.widget_refresh_btn, refreshPi);

        // Error / warning banner
        if (refreshing) {
            rv.setViewVisibility(R.id.widget_banner, View.VISIBLE);
            rv.setTextViewText(R.id.widget_banner, zh ? "正在从服务器刷新…" : "Refreshing from server…");
            rv.setOnClickPendingIntent(R.id.widget_banner, refreshPi);
        } else if (errCode != null && WidgetHubFetcher.isAuthError(errCode)) {
            rv.setViewVisibility(R.id.widget_banner, View.VISIBLE);
            rv.setTextViewText(R.id.widget_banner, zh ? "权限被拒或凭据失效 · 点此重新连接" : "Auth denied · Tap to reconnect");
            rv.setOnClickPendingIntent(R.id.widget_banner, deepLinkPendingIntent(context, appWidgetId * 10 + 3, "anywhereai://open?page=settings&param=server"));
        } else if (errCode != null) {
            rv.setViewVisibility(R.id.widget_banner, View.VISIBLE);
            rv.setTextViewText(R.id.widget_banner, zh ? ("刷新失败 (" + errCode + ") · 点右上角重试") : ("Refresh failed (" + errCode + ") · Tap retry"));
            rv.setOnClickPendingIntent(R.id.widget_banner, refreshPi);
        } else {
            rv.setViewVisibility(R.id.widget_banner, View.GONE);
        }

        // Scrollable list backed by WidgetListService
        Intent svcIntent = new Intent(context, WidgetListService.class);
        svcIntent.putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId);
        svcIntent.putExtra(WidgetListService.EXTRA_CATEGORY, category);
        svcIntent.setData(Uri.parse(svcIntent.toUri(Intent.URI_INTENT_SCHEME)));
        rv.setRemoteAdapter(R.id.widget_list, svcIntent);
        rv.setEmptyView(R.id.widget_list, R.id.widget_empty);

        // Template PendingIntent for row taps
        Intent rowTemplate = new Intent(context, providerClassFor(category));
        rowTemplate.setAction(ACTION_OPEN_DEEP_LINK);
        int templateFlags = PendingIntent.FLAG_UPDATE_CURRENT | mutableFlag();
        PendingIntent rowPi = PendingIntent.getBroadcast(context, appWidgetId * 10 + 4, rowTemplate, templateFlags);
        rv.setPendingIntentTemplate(R.id.widget_list, rowPi);

        // Empty / disconnected / disabled prompt
        String emptyMsg;
        String emptyLink;
        if (!"live".equals(snap.mode)) {
            emptyMsg = zh ? "尚未连接服务器\n点击打开 AnywhereAI 完成连接" : "Server not connected\nTap to open AnywhereAI";
            emptyLink = "anywhereai://open?page=settings&param=server";
        } else if (!cfg.isCategoryEnabled(category)) {
            emptyMsg = zh ? "该类小组件未启用\n点击前往「桌面小组件」配置" : "This widget category is off\nTap to configure";
            emptyLink = "anywhereai://open?page=settings&param=widgets";
        } else if (!WidgetModels.CAT_INBOX.equals(category) && effectiveFilter != null && !effectiveFilter.isEmpty()) {
            emptyMsg = zh ? ("当前筛选项目下暂无" + categoryTitle(category, true)) : ("No items in selected project");
            emptyLink = "anywhereai://open?page=settings&param=widgets";
        } else if (WidgetModels.CAT_TODOS.equals(category)) {
            emptyMsg = zh ? "暂无未完成待办" : "No open todos";
            emptyLink = "anywhereai://open?page=today";
        } else if (WidgetModels.CAT_INBOX.equals(category)) {
            emptyMsg = zh ? "收件箱已清空，暂无待处理项" : "Inbox is clear";
            emptyLink = "anywhereai://open?page=inbox";
        } else {
            emptyMsg = zh ? "当前时间范围内暂无日程" : "No upcoming events";
            emptyLink = "anywhereai://open?page=calendar";
        }
        rv.setTextViewText(R.id.widget_empty, emptyMsg);
        rv.setOnClickPendingIntent(R.id.widget_empty, deepLinkPendingIntent(context, appWidgetId * 10 + 5, emptyLink));

        // Footer timestamp
        long syncAt = WidgetStore.getLastSyncAt(context);
        if (syncAt <= 0) syncAt = snap.generatedAt;
        String foot;
        if (refreshing) {
            foot = zh ? "刷新中…" : "Refreshing…";
        } else if (syncAt > 0 && "live".equals(snap.mode)) {
            String hm = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(syncAt));
            foot = zh ? ("更新于 " + hm) : ("Updated " + hm);
        } else {
            foot = "AnywhereAI";
        }
        rv.setTextViewText(R.id.widget_footer, foot);

        mgr.updateAppWidget(appWidgetId, rv);
        mgr.notifyAppWidgetViewDataChanged(appWidgetId, R.id.widget_list);
    }

    public static void refreshAllWidgets(Context context, boolean refreshing) {
        AppWidgetManager mgr = AppWidgetManager.getInstance(context);
        refreshCategory(context, mgr, AnywhereTodoWidgetProvider.class, WidgetModels.CAT_TODOS, refreshing);
        refreshCategory(context, mgr, AnywhereInboxWidgetProvider.class, WidgetModels.CAT_INBOX, refreshing);
        refreshCategory(context, mgr, AnywhereScheduleWidgetProvider.class, WidgetModels.CAT_SCHEDULE, refreshing);
    }

    private static void refreshCategory(Context ctx, AppWidgetManager mgr, Class<?> cls, String cat, boolean refreshing) {
        int[] ids = mgr.getAppWidgetIds(new ComponentName(ctx, cls));
        if (ids == null) return;
        for (int id : ids) {
            renderWidget(ctx, mgr, id, cat, refreshing);
        }
    }

    public static int countPinned(Context ctx, Class<?> cls) {
        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);
        int[] ids = mgr.getAppWidgetIds(new ComponentName(ctx, cls));
        return ids != null ? ids.length : 0;
    }

    public static int countAllPinned(Context ctx) {
        return countPinned(ctx, AnywhereTodoWidgetProvider.class)
                + countPinned(ctx, AnywhereInboxWidgetProvider.class)
                + countPinned(ctx, AnywhereScheduleWidgetProvider.class);
    }

    public static Class<?> providerClassFor(String category) {
        if (WidgetModels.CAT_INBOX.equals(category)) return AnywhereInboxWidgetProvider.class;
        if (WidgetModels.CAT_SCHEDULE.equals(category)) return AnywhereScheduleWidgetProvider.class;
        return AnywhereTodoWidgetProvider.class;
    }

    private static int badgeCountFor(String category, WidgetSnapshot snap, WidgetConfig cfg, InstanceOverride ov) {
        if (!"live".equals(snap.mode) || !cfg.isCategoryEnabled(category)) return 0;
        if (WidgetModels.CAT_INBOX.equals(category)) return snap.inboxTotalCount;
        String effectiveFilter = (ov != null && ov.projectFilter != null) ? ov.projectFilter : cfg.projectFilter;
        String effectiveLabel = (ov != null && ov.projectFilter != null) ? ov.projectFilterLabel : cfg.projectFilterLabel;
        Date now = new Date();
        String today = WidgetMarkdownParser.formatYmd(now, 0);
        if (WidgetModels.CAT_TODOS.equals(category)) {
            if (ov == null || ov.projectFilter == null) {
                int dropped = 0;
                if (!cfg.includeOverdueTodos) {
                    for (WidgetModels.TodoEntry t : snap.todos) {
                        boolean isOverdue = (t.due != null && !t.due.isEmpty()) ? t.due.compareTo(today) < 0 : t.overdue;
                        if (isOverdue) dropped++;
                    }
                }
                return Math.max(0, snap.todosTotalOpen - dropped);
            }
            int n = 0;
            for (WidgetModels.TodoEntry t : snap.todos) {
                boolean isOverdue = (t.due != null && !t.due.isEmpty()) ? t.due.compareTo(today) < 0 : t.overdue;
                if (!cfg.includeOverdueTodos && isOverdue) continue;
                if (WidgetMarkdownParser.matchesProject(effectiveFilter, effectiveLabel, t.project, t.projectPath, t.docPath)) n++;
            }
            return n;
        }
        int scheduleDays = (ov != null && ov.scheduleDays > 0) ? ov.scheduleDays : cfg.scheduleDays;
        String lastDay = WidgetMarkdownParser.formatYmd(now, Math.max(0, scheduleDays - 1));
        boolean hasInstanceFilter = ov != null && (ov.projectFilter != null || ov.scheduleDays > 0);
        int visible = 0;
        int expired = 0;
        for (WidgetModels.EventEntry e : snap.events) {
            String startDay = e.start != null && e.start.length() >= 10 ? e.start.substring(0, 10) : "";
            String endDay = e.end != null && e.end.length() >= 10 ? e.end.substring(0, 10) : startDay;
            if (!endDay.isEmpty() && endDay.compareTo(today) < 0) {
                expired++;
                continue;
            }
            if (!startDay.isEmpty() && startDay.compareTo(lastDay) > 0) continue;
            if (WidgetMarkdownParser.matchesProject(effectiveFilter, effectiveLabel, e.project, null, null)) visible++;
        }
        if (hasInstanceFilter) return visible;
        return Math.max(0, snap.eventsTotalCount - expired);
    }

    private static String categoryTitle(String category, boolean zh) {
        if (WidgetModels.CAT_INBOX.equals(category)) return zh ? "收件箱" : "Inbox";
        if (WidgetModels.CAT_SCHEDULE.equals(category)) return zh ? "日程" : "Schedule";
        return zh ? "待办列表" : "Todos";
    }

    private static String defaultDeepLinkForCategory(String category) {
        return WidgetModels.defaultDeepLinkForCategory(category);
    }

    private static PendingIntent deepLinkPendingIntent(Context ctx, int requestCode, String deepLink) {
        Intent intent = new Intent(ctx, MainActivity.class);
        intent.setAction(Intent.ACTION_VIEW);
        intent.setData(Uri.parse(deepLink));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(ctx, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT | immutableFlag());
    }

    private static void openDeepLink(Context ctx, String deepLink) {
        Intent intent = new Intent(ctx, MainActivity.class);
        intent.setAction(Intent.ACTION_VIEW);
        intent.setData(Uri.parse(deepLink));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        ctx.startActivity(intent);
    }

    private static int immutableFlag() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0;
    }

    private static int mutableFlag() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0;
    }
}
