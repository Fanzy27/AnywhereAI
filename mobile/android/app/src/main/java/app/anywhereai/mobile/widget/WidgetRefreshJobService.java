package app.anywhereai.mobile.widget;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

import java.util.Date;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import app.anywhereai.mobile.widget.WidgetHubFetcher.FetchResult;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

/**
 * Periodic Android JobScheduler background refresher for AnywhereAI Home Screen widgets.
 * Runs directly against the user's AnywhereAI Hub without launching the app/WebView,
 * requires network connectivity, and persists across reboots.
 */
public class WidgetRefreshJobService extends JobService {
    public static final int JOB_ID = 7401;
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();

    public static void syncSchedule(Context context) {
        Context app = context.getApplicationContext();
        JobScheduler scheduler = (JobScheduler) app.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler == null) return;

        WidgetConfig cfg = WidgetStore.loadConfig(app);
        int pinned = BaseAnywhereWidgetProvider.countAllPinned(app);
        boolean shouldRun = cfg.refreshIntervalMinutes > 0 && WidgetStore.hasCredentials(app) && pinned > 0;

        if (!shouldRun) {
            scheduler.cancel(JOB_ID);
            return;
        }

        long intervalMs = Math.max(15, cfg.refreshIntervalMinutes) * 60_000L;
        JobInfo existing = null;
        for (JobInfo j : scheduler.getAllPendingJobs()) {
            if (j.getId() == JOB_ID) {
                existing = j;
                break;
            }
        }
        if (existing != null && existing.getIntervalMillis() == intervalMs) {
            return;
        }

        ComponentName service = new ComponentName(app, WidgetRefreshJobService.class);
        JobInfo job = new JobInfo.Builder(JOB_ID, service)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(intervalMs)
                .setPersisted(true)
                .build();
        try {
            scheduler.schedule(job);
        } catch (Exception ignored) {
            // OEM restrictions may refuse persisted jobs; manual & foreground sync stay active.
        }
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        final Context app = getApplicationContext();
        EXECUTOR.execute(() -> {
            boolean needsReschedule = false;
            try {
                if (!WidgetStore.hasCredentials(app) || BaseAnywhereWidgetProvider.countAllPinned(app) == 0) {
                    syncSchedule(app);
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
                        WidgetModels.SOURCE_BACKGROUND,
                        new Date()
                );
                if (res.ok) {
                    WidgetStore.saveSnapshot(app, res.snapshot, true);
                } else {
                    WidgetStore.saveSnapshot(app, res.snapshot, false);
                    WidgetStore.recordError(app, res.errorCode, res.errorMessage, System.currentTimeMillis());
                    // Do not aggressively retry auth errors; let periodic timer or user reconnect handle it.
                    needsReschedule = !WidgetHubFetcher.isAuthError(res.errorCode);
                }
                BaseAnywhereWidgetProvider.refreshAllWidgets(app, false);
            } finally {
                jobFinished(params, needsReschedule);
            }
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }
}
