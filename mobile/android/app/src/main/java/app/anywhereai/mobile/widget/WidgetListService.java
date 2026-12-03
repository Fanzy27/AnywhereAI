package app.anywhereai.mobile.widget;

import android.appwidget.AppWidgetManager;
import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;

import java.util.ArrayList;
import java.util.Date;
import java.util.List;

import app.anywhereai.mobile.R;
import app.anywhereai.mobile.widget.WidgetModels.EventEntry;
import app.anywhereai.mobile.widget.WidgetModels.InboxEntry;
import app.anywhereai.mobile.widget.WidgetModels.InstanceOverride;
import app.anywhereai.mobile.widget.WidgetModels.TodoEntry;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

/**
 * RemoteViewsService supplying scrollable real rows (Todos / Inbox / Schedule) to AnywhereAI Android widgets.
 */
public class WidgetListService extends RemoteViewsService {
    public static final String EXTRA_CATEGORY = "extra_widget_category";

    @Override
    public RemoteViewsFactory onGetViewFactory(Intent intent) {
        int widgetId = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID);
        String category = intent.getStringExtra(EXTRA_CATEGORY);
        if (!WidgetModels.isValidCategory(category)) category = WidgetModels.CAT_TODOS;
        return new Factory(getApplicationContext(), widgetId, category);
    }

    private static final class RowItem {
        final String title;
        final String meta;
        final int dotDrawable;
        final String deepLink;

        RowItem(String title, String meta, int dotDrawable, String deepLink) {
            this.title = title;
            this.meta = meta;
            this.dotDrawable = dotDrawable;
            this.deepLink = deepLink;
        }
    }

    private static final class Factory implements RemoteViewsFactory {
        private final Context ctx;
        private final int widgetId;
        private final String category;
        private final List<RowItem> rows = new ArrayList<>();

        Factory(Context ctx, int widgetId, String category) {
            this.ctx = ctx;
            this.widgetId = widgetId;
            this.category = category;
        }

        @Override
        public void onCreate() {}

        @Override
        public void onDataSetChanged() {
            rows.clear();
            WidgetSnapshot snap = WidgetStore.loadSnapshot(ctx);
            WidgetConfig cfg = WidgetStore.loadConfig(ctx);
            InstanceOverride ov = widgetId != AppWidgetManager.INVALID_APPWIDGET_ID
                    ? WidgetStore.loadInstanceOverride(ctx, widgetId)
                    : null;

            if (!"live".equals(snap.mode) || !cfg.isCategoryEnabled(category)) {
                return;
            }

            boolean zh = !"en".equals(snap.lang);
            String effectiveFilter = (ov != null && ov.projectFilter != null) ? ov.projectFilter : cfg.projectFilter;
            String effectiveFilterLabel = (ov != null && ov.projectFilter != null) ? ov.projectFilterLabel : cfg.projectFilterLabel;
            int maxItems = (ov != null && ov.maxItems > 0) ? ov.maxItems : cfg.maxItems;
            int scheduleDays = (ov != null && ov.scheduleDays > 0) ? ov.scheduleDays : cfg.scheduleDays;
            String today = WidgetMarkdownParser.formatYmd(new Date(), 0);
            String lastDay = WidgetMarkdownParser.formatYmd(new Date(), Math.max(0, scheduleDays - 1));

            if (WidgetModels.CAT_TODOS.equals(category)) {
                for (TodoEntry t : snap.todos) {
                    if (rows.size() >= maxItems) break;
                    boolean isOverdue = (t.due != null && !t.due.isEmpty()) ? t.due.compareTo(today) < 0 : t.overdue;
                    if (!cfg.includeOverdueTodos && isOverdue) continue;
                    if (!WidgetMarkdownParser.matchesProject(effectiveFilter, effectiveFilterLabel, t.project, t.projectPath, t.docPath)) {
                        continue;
                    }
                    int dot = isOverdue
                            ? R.drawable.widget_dot_danger
                            : ("high".equals(t.priority) ? R.drawable.widget_dot_warn : R.drawable.widget_dot_normal);
                    StringBuilder meta = new StringBuilder();
                    if (t.due != null && !t.due.isEmpty()) {
                        if (isOverdue) meta.append(zh ? "已逾期 " : "Overdue ").append(t.due);
                        else if (t.due.equals(today)) meta.append(zh ? "今天" : "Today");
                        else meta.append(t.due);
                    } else {
                        meta.append(zh ? "无截止日期" : "No due date");
                    }
                    if (t.project != null && !t.project.isEmpty()) {
                        meta.append(" · ").append(t.project);
                    }
                    rows.add(new RowItem(t.text, meta.toString(), dot, t.deepLink != null ? t.deepLink : "anywhereai://open?page=today"));
                }
            } else if (WidgetModels.CAT_INBOX.equals(category)) {
                for (InboxEntry it : snap.inbox) {
                    if (rows.size() >= maxItems) break;
                    int dot = "blocking".equals(it.urgency) ? R.drawable.widget_dot_danger : R.drawable.widget_dot_warn;
                    String urgencyLabel = "blocking".equals(it.urgency)
                            ? (zh ? "阻塞" : "Blocking")
                            : (zh ? "待处理" : "Pending");
                    StringBuilder meta = new StringBuilder(urgencyLabel);
                    if (it.subtitle != null && !it.subtitle.isEmpty()) {
                        meta.append(" · ").append(it.subtitle);
                    } else if (it.source != null && !it.source.isEmpty()) {
                        meta.append(" · ").append(it.source);
                    }
                    rows.add(new RowItem(it.title, meta.toString(), dot, it.deepLink != null ? it.deepLink : "anywhereai://open?page=inbox"));
                }
            } else if (WidgetModels.CAT_SCHEDULE.equals(category)) {
                for (EventEntry ev : snap.events) {
                    if (rows.size() >= maxItems) break;
                    String startDay = ev.start != null && ev.start.length() >= 10 ? ev.start.substring(0, 10) : "";
                    String endDay = ev.end != null && ev.end.length() >= 10 ? ev.end.substring(0, 10) : startDay;
                    if (!endDay.isEmpty() && endDay.compareTo(today) < 0) continue;
                    if (!startDay.isEmpty() && startDay.compareTo(lastDay) > 0) continue;
                    if (!WidgetMarkdownParser.matchesProject(effectiveFilter, effectiveFilterLabel, ev.project, null, null)) {
                        continue;
                    }
                    int dot = ev.ongoing ? R.drawable.widget_dot_ok : R.drawable.widget_dot_normal;
                    StringBuilder meta = new StringBuilder();
                    if (!startDay.isEmpty() && !startDay.equals(today)) {
                        meta.append(startDay.substring(5)).append(" ");
                    } else {
                        meta.append(zh ? "今天 " : "Today ");
                    }
                    if (ev.allDay) {
                        meta.append(zh ? "全天" : "All day");
                    } else if (ev.start != null && ev.start.length() >= 16) {
                        meta.append(ev.start.substring(11, 16));
                        if (ev.end != null && ev.end.length() >= 16) {
                            meta.append("–").append(ev.end.substring(11, 16));
                        }
                    }
                    if (ev.location != null && !ev.location.isEmpty()) {
                        meta.append(" · ").append(ev.location);
                    } else if (ev.project != null && !ev.project.isEmpty()) {
                        meta.append(" · ").append(ev.project);
                    }
                    rows.add(new RowItem(ev.title, meta.toString(), dot, ev.deepLink != null ? ev.deepLink : "anywhereai://open?page=calendar"));
                }
            }
        }

        @Override
        public void onDestroy() {
            rows.clear();
        }

        @Override
        public int getCount() {
            return rows.size();
        }

        @Override
        public RemoteViews getViewAt(int position) {
            if (position < 0 || position >= rows.size()) return null;
            RowItem item = rows.get(position);
            RemoteViews rv = new RemoteViews(ctx.getPackageName(), R.layout.widget_item_row);
            rv.setImageViewResource(R.id.widget_row_dot, item.dotDrawable);
            rv.setTextViewText(R.id.widget_row_title, item.title);
            rv.setTextViewText(R.id.widget_row_meta, item.meta);

            Intent fillIn = new Intent();
            fillIn.putExtra(BaseAnywhereWidgetProvider.EXTRA_DEEP_LINK, item.deepLink);
            rv.setOnClickFillInIntent(R.id.widget_row_root, fillIn);
            return rv;
        }

        @Override
        public RemoteViews getLoadingView() {
            return null;
        }

        @Override
        public int getViewTypeCount() {
            return 1;
        }

        @Override
        public long getItemId(int position) {
            return position;
        }

        @Override
        public boolean hasStableIds() {
            return false;
        }
    }
}
