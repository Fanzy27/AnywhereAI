# 信息源、提取管线与日历双向同步：跨组遗留问题与未验证项

> **基线分支 / 提交**：`qa/sources-calendar`（基准提交 `a60bcb8`）
> **最后更新**：2026-12-04
> **定位**：汇总本轮深度协议 Mock 联调中发现、但根因位于本组编辑边界之外（需对应模块负责人修复）的跨组遗留问题，以及受本机环境与测试隔离红线限制未能实际验证的项目。
> **相关文档**：[AGENTS.md](../../AGENTS.md) · [开发、真实数据联调与发布工作流](../DEV_TESTING_WORKFLOW.md) · [信息源接入设计](information-sources.md) · [通用自定义信息源指南](../guide/custom-sources.zh-CN.md)

---

## 一、需跨组修复的问题（编辑边界外）

以下 12 项问题均已在工作区源码中逐行核实（仅做只读定位，未在 `qa/sources-calendar` 擅自修改对应边界外源码）。

### 汇总表

| 编号 | 级别 | 所属模块 | 文件与行号 | 关键符号 | 问题简述 |
|---|---|---|---|---|---|
| KI-01 | **HIGH** | `@anywhereai/docs` | `packages/docs/src/ics.ts:761-772` | `serializeIcsEvent` / `wallToEpochMs` | `tz: 'UTC'` 时硬编码按 `'Asia/Shanghai'` 转 UTC，导致 UTC CalDAV 往返产生 -8h 偏移 |
| KI-02 | **MEDIUM** | `@anywhereai/docs` | `packages/docs/src/ics.ts:372,388-403` | `expandRruleStarts` | `DAILY` RRULE 从 `DTSTART` 逐日迭代且硬顶 `maxIterations = 2_000`，静默丢弃 >5.5 年前开始的每日重复日程 |
| KI-03 | **LOW** | `@anywhereai/docs` | `packages/docs/src/ics.ts:606-607,696` | `parseIcs` | 非全天重复事件 `_durMin` 使用 `Math.max(30, ...)`，把合法的 <30 分钟短日程拉伸为 30 分钟 |
| KI-04 | **LOW** | `@anywhereai/docs` | `packages/docs/src/ics.ts:468-486` | `expandRruleStarts` | `YEARLY` RRULE 忽略 `BYDAY`（如 `4TH`），仅读取 `byMonthDay?.[0] ?? baseD` |
| KI-05 | **MEDIUM（安全）** | `@anywhereai/node` | `node/src/skills.ts:64,125-135` | `ensureSharedSkillsDir` | 直接将 frontmatter `entry.name` 拼入 `join(opts.skillsDir, entry.name)` 写盘，未拦截 `..` 或路径分隔符 |
| KI-06 | **LOW** | `@anywhereai/node` | `node/src/skills.ts:49-51` | `parseFrontmatter` | 未剥离 UTF-8 BOM（`\uFEFF`），导致 BOM 开头的 `SKILL.md` 丢失 frontmatter 元数据 |
| KI-07 | **LOW（既有 TS）** | `@anywhereai/node` | `node/test/{agent-auth-recheck,link-resilience,session-reconcile}.test.ts` | `FakeHub.hellos` / `TerminalController` / `SessionEventDraft` | `tsc -p node/tsconfig.json --noEmit` 存在 5 处既有测试类型错误（生产构建 `tsconfig.build.json` 0 错） |
| KI-08 | **MEDIUM** | `server/core` Chief 工具 | `server/core/src/chief/tools.ts:701-717,180-203` | `source_window_get` / `capResult` | `perEventByteCap` 最小下限 `600` 致满窗 50 条事件超 32 KiB `DRILLDOWN_CAP`，被 `capResult` 折半静默丢弃后 25 条 |
| KI-09 | **MEDIUM** | `server/core` Chief 工具 | `server/core/src/chief/tools.ts:865-895` | `candidate_write` / `applyCandidate` | Bot 模式自动应用多条同文档候选时未传共享 `batchLatestRev`，第 2 条起触发 `E_CONFLICT` |
| KI-10 | **LOW** | `server/core` Chief 工具 | `server/core/src/chief/tools.ts:713,784` | `source_window_get` / `source_query` | 将事件 `title` 硬截断至 200 字符，与开放摄入规范的 500 字符上限不一致 |
| KI-11 | **LOW/MEDIUM** | `web` API 层 | `web/src/lib/api/extraction.ts:1165-1171` | `policyPresetOf` | `defaultLevel === 'approve'` 且任一规则为 `auto_append` 即判定为 `'daily'`，掩盖混合 `auto_all`/`off` 自定义规则 |
| KI-12 | **LOW** | `web` API 层 | `web/src/lib/api/calendarSync.ts:113-114,180,219` | `providerOf` | 未知或未来新增的日历 `provider` 字符串被静默映射为 `'ics'` |

---

### 1. `@anywhereai/docs`（`packages/docs/src/ics.ts`）

#### KI-01 [HIGH] `serializeIcsEvent` 在 `tz: 'UTC'` 时硬编码 `'Asia/Shanghai'` 导致 -8h 偏移
- **位置**：`packages/docs/src/ics.ts:740-777`（核心缺陷 `L761-L772`；依赖 `wallToEpochMs`，`L221-L243`）
- **现象与根因**：当调用方（如 `server/core/src/calendar-sync/providers/caldav.ts:559`）以 `opts.tz === 'UTC'` 序列化非全天日程时，`L762-L770` 将 `ev.start`/`ev.end` 硬编码当作 `'Asia/Shanghai'`（UTC+8）墙钟时间传入 `wallToEpochMs`，再由 `formatUtcStamp` 输出 `Z` 结尾时间戳。若账号或事件本身已是 UTC 时间，每次 CalDAV 写出与回读都会左移 8 小时。
- **触发 / 复现方式**：对 `ev = { start: '2026-12-04T10:00:00', end: '2026-12-04T11:00:00', allDay: false, ... }` 调用 `serializeIcsEvent(ev, { uid: 'u1', tz: 'UTC' })`，产物为 `DTSTART:20261204T020000Z` / `DTEND:20261204T030000Z`；随后以 `parseIcs(ics, { defaultTz: 'UTC' })` 回读，事件变为 `02:00–03:00`。
- **建议修复**：移除 `'Asia/Shanghai'` 硬编码。当 `opts.tz === 'UTC'` 且未单独指定源时区时，直接按 UTC 输出 `formatLocalIcsTime(ev.start) + 'Z'`；若需支持将本地墙钟时区换算为 UTC `Z` 戳，新增显式 `sourceTz` 选项传入 `wallToEpochMs`，并补齐 `tz: 'UTC'` 往返单测。

#### KI-02 [MEDIUM] `DAILY` RRULE 未快进至 `windowStartDay`，丢弃 >5.5 年前开始的每日重复日程
- **位置**：`packages/docs/src/ics.ts:356-403`（`maxIterations = 2_000` 在 `L372`，`DAILY` 循环在 `L388-L403`）
- **现象与根因**：`expandRruleStarts` 处理 `FREQ=DAILY` 时从 `baseDay`（`DTSTART`）起逐日加 `rule.interval`，在到达 `windowStartDay` 前不跳过历史区间。对于无 `COUNT` 限制、起始于 `2000 * interval` 天前（`interval=1` 时约 5.48 年）的长期每日重复事件，循环在进入展开窗之前耗尽 `maxIterations = 2_000` 并返回空数组，导致远端存量每日日程在同步中静默缺失。
- **触发 / 复现方式**：`DTSTART:20200101T090000` 配合 `RRULE:FREQ=DAILY`，以 `expandFrom: '2026-12-01'`、`expandTo: '2027-01-01'` 调用 `parseIcs`，返回 0 条实例。
- **建议修复**：当 `rule.count === undefined` 且 `baseDay < windowStartDay` 时，按 `delta = diffDays(baseDay, windowStartDay)` 直接快进 `day = addDays(baseDay, Math.floor(delta / rule.interval) * rule.interval)`；对 `WEEKLY` 分支（`L405-L422`）亦可按 `7 * rule.interval` 同步快进（注意保留带 `COUNT` 时的准确计数语义）。

#### KI-03 [LOW] 重复事件 `_durMin` 下限 `Math.max(30, ...)` 拉伸 <30 分钟的短日程
- **位置**：`packages/docs/src/ics.ts:606-607`（展开回填见 `L694-L696`）
- **现象与根因**：`L606` 已对零/负时长（`endIso <= dtStart.iso`）兜底补足 30 分钟以满足 `mdEvents.validateEvents()`；但 `L607` 紧接着执行 `durMin = Math.max(30, diffMinutesLocal(dtStart.iso, endIso))`，导致合法的 10/15/20 分钟重复日程（如每日 15 分钟站会）经 `L696` `addMinutesLocal(occStart, _durMin)` 展开后全部被拉长至 30 分钟，且与单次事件行为不一致。
- **触发 / 复现方式**：`DTSTART:20261204T090000`、`DTEND:20261204T091500`、`RRULE:FREQ=DAILY;COUNT=2`，`parseIcs` 产出实例的 `end` 变为 `09:30:00`。
- **建议修复**：将 `L607` 改为 `durMin = Math.max(1, diffMinutesLocal(dtStart.iso, endIso))`（仅在 `L606` 零/负时长兜底时使用 30 分钟）。

#### KI-04 [LOW] `YEARLY` RRULE 忽略 `BYDAY`，仅按 `byMonthDay[0]` 展开
- **位置**：`packages/docs/src/ics.ts:468-486`（关键在 `L476-L483`）
- **现象与根因**：`parseRrule`（`L338-L346`）已解析 `BYDAY`（含正负序数 `ord`），`MONTHLY` 分支（`L440-L453`）也已实现按序数星期计算，但 `YEARLY` 分支 `L478` 只取 `const md = rule.byMonthDay?.[0] ?? baseD`，完全忽略 `rule.byDay`（也忽略多个 `byMonthDay`）。
- **触发 / 复现方式**：`DTSTART:20261126T000000`、`RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH`（感恩节），展开 `2027` 年时产出 `2027-11-26`（周五）而非 `2027-11-25`（第 4 个周四）。
- **建议修复**：将 `MONTHLY` 的单月候选日解析逻辑（`L434-L457`）抽取为共享函数供 `YEARLY` 复用，并补测正/负 `BYDAY` 序数与多 `BYMONTHDAY` 场景。

---

### 2. `@anywhereai/node`（`node/src/skills.ts` 与 `node/test/`）

#### KI-05 [MEDIUM / 安全] `ensureSharedSkillsDir` 未校验 frontmatter `entry.name` 存在路径穿越风险
- **位置**：`node/src/skills.ts:113-139`（拼接写盘在 `L125-L135`，`entry.name` 来自 `parseFrontmatter` `L64`）
- **现象与根因**：`discoverDeviceSkills` 读取种子目录中 `SKILL.md` 的 frontmatter `name` 作为 `entry.name`；`ensureSharedSkillsDir` 直接用 `join(opts.skillsDir, entry.name)`（`L126`）与 `join(opts.skillsDir, \`${entry.name}.md\`)`（`L128`）执行 `mkdirSync` 与 `writeFileSync`，未拒绝 `..`、`/`、`\` 或绝对路径。若受控/外部 `seedDirs` 中出现恶意或误写的 `name` 字段，会在 `opts.skillsDir` 之外创建目录并落盘 `SKILL.md`。
- **触发 / 复现方式**：在 `seedDir/demo/SKILL.md` 写入 `---\nname: ../escaped\n---` 并调用 `ensureSharedSkillsDir({ skillsDir, seedDirs: [seedDir] })`，会在 `skillsDir` 父目录生成 `escaped/SKILL.md`。
- **建议修复**：对 `entry.name` 施加严格白名单校验（仅允许单段安全名如 `/^[A-Za-z0-9._-]+$/` 且禁止 `.`/`..`/路径分隔符/控制字符），并校验 `resolve(targetDir)` 位于 `resolve(opts.skillsDir) + sep` 之内；不合规条目跳过并记录警告。

#### KI-06 [LOW] `parseFrontmatter` 未剥离 UTF-8 BOM（`\uFEFF`）
- **位置**：`node/src/skills.ts:49-68`（关键在 `L50-L51`）
- **现象与根因**：`parseFrontmatter` 直接执行 `/^---\n([\s\S]*?)\n---/.exec(text)` 而未先移除文件首字节可能存在的 UTF-8 BOM（`\uFEFF`）。带 BOM 的 `SKILL.md` 会无法命中正则，导致 `name`、`description`、`whenToUse` 全部失效。
- **触发 / 复现方式**：将 `'\uFEFF---\nname: my-skill\ndescription: helper\n---\nbody'` 写入 `SKILL.md` 并调用 `discoverDeviceSkills`，返回条目的 `description` 退化为文件名/目录名、`whenToUse` 为空串。
- **建议修复**：将 `L50` 改为 `const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')` 并补充单测。

#### KI-07 [LOW / 既有 TS] `node/tsconfig.json` 全量类型检查存在 5 处既有测试错误
- **位置**（实跑 `npx tsc -p node/tsconfig.json --noEmit` 捕获）：
  1. `node/test/agent-auth-recheck.test.ts:104`、`L189`、`L269`（3 处 `TS2571: Object is of type 'unknown'`）：`node/test/helpers/fake-hub.ts:13` 将 `hellos` 声明为 `Array<Record<string, unknown>>`，测试直接访问 `hub.hellos.at(-1)!.node.agents` 未收窄类型。
  2. `node/test/link-resilience.test.ts:40`（1 处 `TS2741`）：`fakeTerminals` 缺少 `TerminalController`（`node/src/node.ts:109`）要求的 `closeSession(sessionId: string): Promise<void>` 方法。
  3. `node/test/session-reconcile.test.ts:88-94`（1 处 `TS2352`）：事件草稿对象字面量直接 `as SessionEventDraft` 与联合类型无充分重叠。
- **影响说明**：生产编译 `npx tsc -p node/tsconfig.build.json --noEmit` 为 **0 错误**，且 `node --test` 运行通过；但全量 `node/tsconfig.json` 检查会退出码 `2`，影响 CI 严格类型检查。
- **建议修复**：为 `FakeHub.hellos` 补齐结构体类型定义；在 `link-resilience.test.ts` 的 `fakeTerminals` 补充 `closeSession: async () => {}`；在 `session-reconcile.test.ts` 修正 `emitEvent` 参数类型或安全构造 `SessionEventDraft`。

---

### 3. `server/core` Chief / 监控员 MCP 工具（`server/core/src/chief/tools.ts`）

#### KI-08 [MEDIUM] `source_window_get` 满窗 50 条事件超出 `DRILLDOWN_CAP` 被 `capResult` 折半静默丢弃后 25 条
- **位置**：`server/core/src/chief/tools.ts:501,676-748`（核心在 `L701-L717`），外层裁剪函数 `capResult` 见 `L180-L203`；常量 `LIMITS.chief.drilldownResultBytes = 32_768` 见 `packages/protocol/src/limits.ts:25`。
- **现象与根因**：`source_window_get` 计算单条事件字节上限时采用 `perEventByteCap = Math.max(600, Math.floor((eventsBudgetBytes - slicedEvents.length * 180) / Math.max(1, slicedEvents.length)))`（`L702-L705`，其中 `eventsBudgetBytes = 27_268`）。当窗口满 50 条（或截断至 100 条）且每条消息正文 ≥600 字节时，硬下限 `600` 加上每条事件的 JSON 键名与元数据（~180–250 B）使 `events` 数组序列化体积达 ~38–42 KiB，超过 32 KiB 的 `DRILLDOWN_CAP`。随后 `capResult`（`L183-L196`）反复折半最大数组，将 50 条事件直接砍为前 25 条并仅置 `truncated: true`，导致监控员静默漏读后半窗全部消息。
- **触发 / 复现方式**：向同一监控对象推送 50 条各约 700 字节的消息形成满窗，调用 `source_window_get`，返回结果 `truncated === true` 且 `events.length === 25`。
- **建议修复**：去掉或按 `slicedEvents.length` 动态下调 `600` 硬下限，使 `formattedEvents` 总字节严格受控在 `eventsBudgetBytes` 内；或参考 `source_query`（`L776-L791`）用 `fitPage` + 分页游标按需翻页读取大窗口，杜绝 `capResult` 事后折半丢事件。

#### KI-09 [MEDIUM] Bot 模式 `candidate_write` 未传共享 `batchLatestRev`，同文档自动应用第 2 条起报 `E_CONFLICT`
- **位置**：`server/core/src/chief/tools.ts:829-906`（关键调用在 `L884`）。对照已修复的 Core Worker 路径 `server/core/src/extract/worker.ts:590,612-616` 及 `applyCandidate` 实现 `server/core/src/extract/candidates.ts:355,460-480`。
- **现象与根因**：`applyCandidate` 已支持通过第三参数 `{ batchLatestRev }` 串联同一批次内指向同一文档的 `base_revision` 递进（Core Worker 与 `batchDecideCandidates` 均已接入），但监控员 Bot 模式通过 MCP `candidate_write` 提交多条指向同一文档（如 `inbox/tasks`）且命中 L2/L3 自动写入策略的候选时，`tools.ts:884` 未创建也未传入 `batchLatestRev`。第 1 条写入成功后文档版本升至 `rev + 1`，第 2 条起仍沿用旧 `base_revision = rev`，被 `commit()` 以 `E_CONFLICT` 拒绝并退回待人工审批。
- **触发 / 复现方式**：将信息源设为 L2（`auto_append`）或 L3（`auto_all`），通过监控员 Bot 单次 `candidate_write` 写入 2 条同指向 `inbox/tasks` 的高置信度 `todo` 候选，第 1 条自动写入成功，第 2 条落入 `autoApplySkipped`（冲突）。
- **建议修复**：在 `tools.ts:865` 循环前初始化 `const batchLatestRev = new Map<string, { base: number; next: number }>()`，并在 `L884` 传入 `{ batchLatestRev }`，与 `worker.ts:590,615` 保持一致。

#### KI-10 [LOW] `source_window_get`（及 `source_query`）将 `title` 截断为 200 字符，与 500 字符规范不符
- **位置**：`server/core/src/chief/tools.ts:713`（`source_window_get`）与 `L784`（`source_query`）；对照文档 `docs/guide/custom-sources.zh-CN.md:12,271`。
- **现象与根因**：开放摄入规范承诺 `title` 入库上限为 500 字符且监控员完整读取 `title`，但上述两处 MCP 钻取工具均执行 `.slice(0, 200)` 静默截断，导致 201–500 字符的较长会议/论文/邮件标题在监控员侧丢失后半段。
- **触发 / 复现方式**：推入 `title` 长度 300 字符的会议事件后调用 `source_window_get` 或 `source_query`，返回事件的 `title` 被截短至 200 字符。
- **建议修复**：将 `L713` 与 `L784` 的 `200` 统一改为 `500`（建议抽为 `LIMITS.extract.titleChars = 500`），与摄入限额及文档保持一致。

---

### 4. `web` 前端 API 层（`web/src/lib/api/`）

#### KI-11 [LOW/MEDIUM] `policyPresetOf` 对含混合自定义规则的策略误判为预设 `'daily'`
- **位置**：`web/src/lib/api/extraction.ts:1165-1171`（调用点：`web/src/features/extraction/ExtractionAnalysis.tsx:155`、`web/src/pages/settings/Autonomy.tsx:301`）；对照后端预设定义 `server/core/src/extract/policy.ts:139-152`（`presetRules`）。
- **现象与根因**：`policyPresetOf` 在 `defaultLevel === 'approve'` 时仅检查 `policy.rules.some((r) => r.level === 'auto_append')`（`L1169`）即返回 `'daily'`。若策略同时混合了 `auto_all`、`off` 或按 `candidateKind` 细分的自定义规则，UI 仍会误将其显示为标准预设 `'daily'`，掩盖高权限自动写或自定义豁免规则（同理 `L1166` 仅凭 `defaultLevel === 'auto_all'` 返回 `'hands_off'` 亦未校验自定义 `rules`）。
- **触发 / 复现方式**：传入 `{ sourceId: 's1', defaultLevel: 'approve', rules: [{ zone: 'journal', level: 'auto_append', threshold: 0.85, dailyCap: 20 }, { zone: 'projects', level: 'auto_all', threshold: 0.7, dailyCap: 50 }] }`，`policyPresetOf` 返回 `'daily'` 而非 `undefined`。
- **建议修复**：严格对照 `presetRules` 的完整结构判断预设归属（如 `'daily'` 要求所有规则均为无 `candidateKind` 的 `auto_append` 且分区集合恰好匹配默认 5 分区），凡存在异构或自定义规则一律返回 `undefined` 以在界面显式标注为自定义策略。

#### KI-12 [LOW] `providerOf` 将未知日历提供方字符串静默降级为 `'ics'`
- **位置**：`web/src/lib/api/calendarSync.ts:113-114`（调用点：`parseCalendarAccount` `L180`、`parseCalendarConflict` `L219`）。
- **现象与根因**：`providerOf` 对非 `'ics' | 'caldav' | 'feishu' | 'lark'` 的任意值均静默返回 `'ics'`。若服务端未来新增提供方（如 `google`、`outlook`）或返回异常值，旧版前端会将其伪装为只读 ICS 订阅，展示不匹配的表单字段与同步能力。
- **触发 / 复现方式**：对 `{ id: 'acc_1', name: 'Google', provider: 'google', direction: 'bidirectional' }` 调用 `parseCalendarAccount`，返回结果 `provider` 被静默改写为 `'ics'`。
- **建议修复**：将未知提供方显式映射为受控的 `'unknown'`（或保留原始 `rawProvider` 并在 UI 展示只读兼容提示），而非静默伪装成 `'ics'`。

---

## 二、受本机环境与隔离红线限制未验证项

本轮 `qa/sources-calendar` 严格遵守「零真实外部账号调用、零触碰本机个人数据目录（`~/.anywhereai` / 真实微信数据）、零外部 LLM 费用/副作用」隔离红线，因此以下 5 类场景**尚未完成真机/实网端到端验证**：

1. **真实外部云端服务与公网日历端到端联调**
   - **范围**：Gmail / Outlook OAuth2 授权与增量同步、公网 IMAP 邮件服务器、飞书 / Lark 开放平台（事件推送 + 日历 v4 双向同步）、Slack、Discord（REST + Gateway）、Telegram、微信 ClawBot，以及公网 CalDAV 服务器（iCloud / Nextcloud / Radicale 等）。
   - **未验证原因**：测试隔离红线禁止连接真实外部账号或访问公网生产 API；本轮均以本地 loopback 协议 Mock 服务器完成深测（`qa-connectors-deep.test.ts`、`qa-calendar-sync-deep.test.ts`）。
   - **后续补验建议**：按 [docs/DEV_TESTING_WORKFLOW.md](../DEV_TESTING_WORKFLOW.md) 场景 C 启动 L1 隔离快照中枢，仅配置专用测试账号凭据逐平台验收真实 OAuth 回调、厂商限流与时区往返行为。

2. **真实本机 WeFlow 实例与桌面端宿主联调**
   - **范围**：运行中的本机 WeFlow API（`127.0.0.1:5031`）与 Electron 桌面端内建 WeFlow 同步/桥接链路。
   - **未验证原因**：红线禁止触碰真实 `~/.anywhereai` 与本机个人微信记录；本轮仅以本地 loopback Mock HTTP/SSE 服务端验证（`qa-weflow-skills-deep.test.ts`、`qa-bridges-deep.test.mjs`）。
   - **后续补验建议**：按 [docs/DEV_TESTING_WORKFLOW.md](../DEV_TESTING_WORKFLOW.md) 场景 B（`AA_ALLOW_MULTI_INSTANCE=1` + 独立 `AA_SHELL_DATA` / `AA_HOME`）配合测试微信/WeFlow 实例联调。

3. **真实 LLM 模型回合与监控员 / 总管真实运行时回合**
   - **范围**：`AA_MONITOR_MODE=bot` 下监控员独立 Worker 会话（原生只读文件工具 + 6 个白名单 MCP 工具）的真实大模型推理回合，以及 `task_candidate` 唤醒总管 Anywhere 后的真实多步上下文查询与提案/直接执行回合。
   - **未验证原因**：本轮采用本地 Mock HTTP LLM 端点与 Mock `TestDevice` 验证协议与状态机闭环（`qa-extract-autonomy-deep.test.ts` 等），未接入真实线上模型 API。
   - **后续补验建议**：在 L1 隔离快照中配置测试模型 Key 并仅启用单个受控测试信源，实测端到端提取质量、证据引用准确率与工具调用稳定性。

4. **真实浏览器与移动端 UI 交互目视联调**
   - **范围**：日历视图、外部日历同步配置与冲突解决卡、信息源添加向导与详情页、提取审批流、自主策略设置页在真实 Chromium / Electron / iOS & Android WebView 下的交互、弹窗层叠、焦点管理与深浅色对比度。
   - **未验证原因**：本轮前端已验证 `npx tsc -p . --noEmit`、`npm run check:i18n`（18/18）、全量 301 项单测（含 React 19 SSR 真实渲染与容错断言）及 `npm run build`，但未拉起真实浏览器点击流程或真机调试。
   - **后续补验建议**：按 [docs/DEV_TESTING_WORKFLOW.md](../DEV_TESTING_WORKFLOW.md) 场景 A（`AA_HUB_PROXY` 指向 L1 快照中枢）或 L2 金丝雀在桌面与手机视口逐页走查。

5. **跨平台（Windows / Linux）桥接脚本、信号退出与文件监听行为**
   - **范围**：`bridges/{folder,weflow,source-feed}-bridge.mjs` 与 `node/src/skills.ts` 在 Windows（CRLF、反斜杠路径、非 POSIX 信号退出、文件锁）与 Linux（`inotify`/文件权限）上的真实运行行为。
   - **未验证原因**：本轮仅在 macOS arm64 宿主上执行，未覆盖 Windows / Linux 系统级差异。
   - **后续补验建议**：在对应 OS 宿主或 GitHub Actions 矩阵中补跑 `bridges` 与 `node` 测试集，并专项验证长跑监听与优雅退出。
