package app.anywhereai.mobile.widget;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.Spinner;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import java.util.ArrayList;
import java.util.List;

import app.anywhereai.mobile.R;
import app.anywhereai.mobile.widget.WidgetModels.InstanceOverride;
import app.anywhereai.mobile.widget.WidgetModels.ProjectOption;
import app.anywhereai.mobile.widget.WidgetModels.WidgetConfig;
import app.anywhereai.mobile.widget.WidgetModels.WidgetSnapshot;

/**
 * Lightweight native Android AppWidget configuration activity shown when placing a widget
 * from the launcher tray (or reconfiguring an existing widget). Pre-populates with the user's
 * remembered global WidgetConfig so confirming takes one tap.
 */
public class WidgetConfigActivity extends AppCompatActivity {
    private int appWidgetId = AppWidgetManager.INVALID_APPWIDGET_ID;
    private String category = WidgetModels.CAT_TODOS;
    private final List<ProjectOption> projectChoices = new ArrayList<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setResult(RESULT_CANCELED);

        Intent intent = getIntent();
        if (intent != null && intent.getExtras() != null) {
            appWidgetId = intent.getExtras().getInt(
                    AppWidgetManager.EXTRA_APPWIDGET_ID,
                    AppWidgetManager.INVALID_APPWIDGET_ID
            );
        }
        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            finish();
            return;
        }

        AppWidgetManager mgr = AppWidgetManager.getInstance(this);
        AppWidgetProviderInfo info = mgr.getAppWidgetInfo(appWidgetId);
        if (info != null && info.provider != null) {
            String cls = info.provider.getClassName();
            if (cls.endsWith("AnywhereInboxWidgetProvider")) category = WidgetModels.CAT_INBOX;
            else if (cls.endsWith("AnywhereScheduleWidgetProvider")) category = WidgetModels.CAT_SCHEDULE;
            else category = WidgetModels.CAT_TODOS;
        }

        setContentView(R.layout.activity_widget_config);

        WidgetConfig cfg = WidgetStore.loadConfig(this);
        WidgetSnapshot snap = WidgetStore.loadSnapshot(this);
        InstanceOverride existing = WidgetStore.loadInstanceOverride(this, appWidgetId);
        boolean zh = !"en".equals(snap.lang);

        TextView titleView = findViewById(R.id.cfg_title);
        TextView hintView = findViewById(R.id.cfg_hint);
        TextView projectLabel = findViewById(R.id.cfg_project_label);
        TextView daysLabel = findViewById(R.id.cfg_days_label);
        TextView countLabel = findViewById(R.id.cfg_count_label);
        View projectSection = findViewById(R.id.cfg_project_section);
        Spinner projectSpinner = findViewById(R.id.cfg_project_spinner);
        View daysSection = findViewById(R.id.cfg_days_section);
        Spinner daysSpinner = findViewById(R.id.cfg_days_spinner);
        Spinner countSpinner = findViewById(R.id.cfg_count_spinner);
        Button confirmBtn = findViewById(R.id.cfg_confirm_btn);
        Button cancelBtn = findViewById(R.id.cfg_cancel_btn);

        if (projectLabel != null) projectLabel.setText(zh ? "项目筛选" : "Project filter");
        if (daysLabel != null) daysLabel.setText(zh ? "日程范围" : "Schedule range");
        if (countLabel != null) countLabel.setText(zh ? "显示条数" : "Max items");

        String catName = WidgetModels.CAT_INBOX.equals(category)
                ? (zh ? "收件箱小组件" : "Inbox Widget")
                : WidgetModels.CAT_SCHEDULE.equals(category)
                ? (zh ? "日程小组件" : "Schedule Widget")
                : (zh ? "待办列表小组件" : "Todo List Widget");
        titleView.setText("AnywhereAI · " + catName);
        hintView.setText(!"live".equals(snap.mode)
                ? (zh ? "提示：当前尚未连接服务器，添加后打开 App 完成连接即可展示真实数据。" : "Note: Connect to your AnywhereAI server in the app to display live data.")
                : (zh ? "已预填你保存的配置，可直接点击确认添加到桌面。" : "Pre-filled with your saved settings. Tap Confirm to place on Home Screen."));

        // Project selector (applies to Todos & Schedule)
        if (WidgetModels.CAT_INBOX.equals(category)) {
            projectSection.setVisibility(View.GONE);
        } else {
            projectSection.setVisibility(View.VISIBLE);
            projectChoices.clear();
            projectChoices.add(new ProjectOption("", zh ? "全部项目" : "All projects"));
            for (ProjectOption p : snap.projects) projectChoices.add(p);

            List<String> labels = new ArrayList<>();
            for (ProjectOption p : projectChoices) labels.add(p.title);
            ArrayAdapter<String> projAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, labels);
            projectSpinner.setAdapter(projAdapter);

            String wantedFilter = (existing != null && existing.projectFilter != null) ? existing.projectFilter : cfg.projectFilter;
            int sel = 0;
            for (int i = 0; i < projectChoices.size(); i++) {
                if (projectChoices.get(i).path.equals(wantedFilter)) {
                    sel = i;
                    break;
                }
            }
            projectSpinner.setSelection(sel);
        }

        // Schedule window selector (Schedule only)
        final int[] dayValues = new int[]{1, 3, 7};
        if (WidgetModels.CAT_SCHEDULE.equals(category)) {
            daysSection.setVisibility(View.VISIBLE);
            String[] dayLabels = zh
                    ? new String[]{"仅今天", "未来 3 天", "未来 7 天"}
                    : new String[]{"Today only", "Next 3 days", "Next 7 days"};
            daysSpinner.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, dayLabels));
            int curDays = (existing != null && existing.scheduleDays > 0) ? existing.scheduleDays : cfg.scheduleDays;
            daysSpinner.setSelection(curDays == 1 ? 0 : (curDays == 7 ? 2 : 1));
        } else {
            daysSection.setVisibility(View.GONE);
        }

        // Max items selector
        final int[] countValues = new int[]{5, 8, 12};
        String[] countLabels = zh
                ? new String[]{"最多 5 条", "最多 8 条", "最多 12 条"}
                : new String[]{"Up to 5 items", "Up to 8 items", "Up to 12 items"};
        countSpinner.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, countLabels));
        int curMax = (existing != null && existing.maxItems > 0) ? existing.maxItems : cfg.maxItems;
        countSpinner.setSelection(curMax == 5 ? 0 : (curMax == 12 ? 2 : 1));

        confirmBtn.setText(zh ? "确认添加到桌面" : "Add to Home Screen");
        cancelBtn.setText(zh ? "取消" : "Cancel");

        cancelBtn.setOnClickListener(v -> finish());
        confirmBtn.setOnClickListener(v -> {
            InstanceOverride ov = new InstanceOverride();
            if (!WidgetModels.CAT_INBOX.equals(category) && !projectChoices.isEmpty()) {
                int idx = Math.max(0, Math.min(projectSpinner.getSelectedItemPosition(), projectChoices.size() - 1));
                ProjectOption chosen = projectChoices.get(idx);
                ov.projectFilter = chosen.path;
                ov.projectFilterLabel = chosen.path.isEmpty() ? "" : chosen.title;
            }
            if (WidgetModels.CAT_SCHEDULE.equals(category)) {
                int dIdx = Math.max(0, Math.min(daysSpinner.getSelectedItemPosition(), dayValues.length - 1));
                ov.scheduleDays = dayValues[dIdx];
            }
            int cIdx = Math.max(0, Math.min(countSpinner.getSelectedItemPosition(), countValues.length - 1));
            ov.maxItems = countValues[cIdx];

            WidgetStore.saveInstanceOverride(this, appWidgetId, ov);
            if (!cfg.configured) {
                cfg.configured = true;
                if (!cfg.enabledCategories.contains(category)) cfg.enabledCategories.add(category);
                if (ov.projectFilter != null) {
                    cfg.projectFilter = ov.projectFilter;
                    cfg.projectFilterLabel = ov.projectFilterLabel;
                }
                if (ov.scheduleDays > 0) cfg.scheduleDays = ov.scheduleDays;
                cfg.maxItems = ov.maxItems;
                WidgetStore.saveConfig(this, cfg);
            }

            BaseAnywhereWidgetProvider.renderWidget(this, AppWidgetManager.getInstance(this), appWidgetId, category, false);
            WidgetRefreshJobService.syncSchedule(this);

            Intent result = new Intent();
            result.putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId);
            setResult(RESULT_OK, result);
            finish();
        });
    }
}
