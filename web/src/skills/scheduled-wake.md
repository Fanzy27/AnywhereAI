---
id: scheduled-wake
label_zh: 周期定时任务与条件监控自唤醒
label_en: Recurring schedules & conditional self-wake watchers
when_zh: 需要创建/修改/暂停周期性定时任务（每隔 N 分钟/小时、每天固定时刻），或编写服务器受限条件监控脚本（如机票降价/网页变动自动唤醒）时
when_en: Use when setting up recurring schedules (every N min/hours, daily fixed time) or server-hosted read-only conditional watchers (e.g. flight price drop alerts)
guides: AGENTS.md
tools: schedule, watcher, reminder
---
<!-- lang:zh -->
# 技能：scheduled-wake（周期定时任务与受限条件自唤醒）

使用平台原生的 `schedule`（周期定时任务）与 `watcher`（受限条件监控自唤醒），确保所有定时规则与监控器持久化、界面可见、可暂停/编辑/删除且触发结果可观测。

## 步骤
1. 判断任务类型：一次性提醒用 `reminder`；固定周期（每 N 分钟/小时、每天某时刻、每周）用 `schedule`；依赖外部公开数据变化的条件唤醒（如机票跌破心理价位）用 `watcher`。
2. 周期任务：调用 `schedule(action="create", name=..., every_minutes/every_hours 或 time+repeat, text=...)`；查看用 `list`，修改用 `update`，暂停/恢复用 `pause`/`resume`，删除用 `delete`。
3. 条件监控：调用 `watcher(action="create", name=..., evaluator_kind="script"|"json_threshold"|"regex_match"|"trigger_only", every_minutes=..., cooldown_minutes=..., params={...}, code="...")`；脚本仅用 `ctx.http.getJson`/`ctx.http.getText` 抓取公开 HTTPS 只读数据，返回 `{ wake, title, summary, dedupeKey, state, data }`。
4. 上线前干跑测试：调用 `watcher(action="run", id="wat_xxx", dry_run=true)` 核验数据源和条件逻辑，必要时用 `watcher(action="runs", id="wat_xxx")` 查看历史日志。
5. 自然语言向用户汇报触发频率/条件，并告知可在「设置 → 通知 → 自定义规则」随时查看、修改或暂停。

## 检查清单
- 不创建与平台内置早报/晚报/日报重复的周期任务。
- 监控脚本严格只读（仅公开 HTTPS GET/HEAD），不对外发消息、不花钱、不删数据、不访问内网或携带认证头、不外传用户/平台数据。
- 配置合理的间隔（`every_minutes`）、冷却期（`cooldown_minutes`）与去重键（`dedupeKey`），条件不满足时返回 `{ wake: false }` 保持静默。
- 已干跑验证或检查执行记录，向用户回复时去技术化。

<!-- lang:en -->
# Skill: scheduled-wake (recurring schedules & conditional self-wake watchers)

Use the platform-native `schedule` (recurring tasks) and `watcher` (sandboxed server-side conditional watchers) tools so every schedule and watcher is durable, visible in Settings, editable/pausable, and observable.

## Steps
1. Choose the right mechanism: one-time alerts use `reminder`; fixed recurring intervals or daily/weekly times use `schedule`; external condition triggers (such as flight price drops) use `watcher`.
2. Recurring tasks: call `schedule(action="create", name=..., every_minutes/every_hours or time+repeat, text=...)`; manage via `list`, `update`, `pause`, `resume`, `delete`, `preview`.
3. Conditional watchers: call `watcher(action="create", name=..., evaluator_kind="script"|"json_threshold"|"regex_match"|"trigger_only", every_minutes=..., cooldown_minutes=..., params={...}, code="...")`; scripts only use read-only public HTTPS `ctx.http.getJson`/`ctx.http.getText` and return `{ wake, title, summary, dedupeKey, state, data }`.
4. Verify before relying on it: run `watcher(action="run", id="wat_xxx", dry_run=true)` and inspect `watcher(action="runs", id="wat_xxx")`.
5. Report the schedule or watch condition in plain language and note that it can be viewed, edited, or paused under Settings → Notifications → Custom Rules.

## Checklist
- Do not duplicate built-in morning/evening/daily report schedules.
- Watchers stay strictly read-only (public HTTPS GET/HEAD only): no outbound messaging, no spending money, no data deletion, no private-network SSRF, no auth headers, and no third-party data exfiltration.
- Set sensible `every_minutes`, `cooldown_minutes`, and `dedupeKey`; return `{ wake: false }` silently when the condition is not met.
- Dry-run verified and reported cleanly without internal IDs.
