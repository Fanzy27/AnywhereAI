# 信息源接入协议 v1

日期：2026-11-22（2026-12-03 增补：极简 `POST /api/v1/ingest/push`、通用目录桥 `bridges/folder-bridge.mjs`、按对象独立分窗与长会议纪要读取）。自写协议，复用现有 HTTPS/JSON/Core 身份与去重机制；不引入另一套服务器或第三方提取软件。面向用户的完整通用接入实战手册见 [`docs/guide/custom-sources.zh-CN.md`](../guide/custom-sources.zh-CN.md)。

## 用户配置流程

产品页左边只列已添加的信息源和「添加信息源」。右边是所选来源的监控对象、接入配置和实际接收记录。点击添加时才选择微信、飞书、会议、邮件或通用接口；未添加的平台不作为已接入来源出现。

不要求用户先给“来源”命名。选择类型后自动显示「微信」「邮件」等，多个账户可用可选的账户备注区分。添加必须选择接入方式并配置监控范围，不能只填名字后出现一个没有配置的来源。

微信最方便的现有路径：自行取得有权处理的 ChatLab 文本导出 → 选择文件 → 平台预览会话元数据 → 勾选联系人私聊/群聊并添加备注 → 确认接入和导入。持续接入由独立文件桥检查该导出文件；微信提取由用户选择的工具完成，平台不启动注入、解密或自动安装 WeFlow。

桥接模式：来源配置指定要接收的对象 → 获得一次性连接配置 → 在用户选定的导出电脑启动桥 → 桥只上报目录和已选择对象的消息。目录里的新群聊不会自动加入监控，需要用户勾选保存。

## 连接配置

界面可以下载 `source-connection.json`，结构如下。示例不包含真实凭据：

```json
{
  "protocolVersion": "1",
  "hubUrl": "https://hub.example.invalid",
  "token": "<SOURCE_TOKEN>",
  "format": "chatlab"
}
```

用户不用手写模板。下载文件含一次性摄入令牌，应放到自己的配置目录、避免同步/分享；macOS/Linux 可 `chmod 600 <CONFIG_JSON>`。Web 文件选择器不能取得用户磁盘绝对路径，所以启动时显式选择真实导出路径：

```sh
# 独立 Node 24；无需安装更多 npm 依赖
AA_SOURCE_CONFIG_FILE=<CONFIG_JSON> node bridges/source-feed.mjs <EXPORT_JSON> --watch
```

配置可选 `file` 字段，路径相对于配置文件所在目录；命令行文件路径覆盖它。环境变量 `AA_HUB_URL`、`AA_SOURCE_TOKEN`、`AA_SOURCE_FORMAT` 覆盖下载配置，不把凭据放在 URL 或命令参数中。没有下载配置时沿用这些环境变量。配置文件和导出文件分别最多 16 KB、1.5 MB。

## 身份与端点

所有业务走 HTTPS；仅本机回环允许 HTTP。请求头 `Authorization: Bearer <SOURCE_TOKEN>`，不采用 URL token。每个来源的令牌只对应一个 source，不能通过载荷填写其他 sourceId。所有客户端配置更新要求普通 client write；总管 token 无权调用客户端配置接口。

| 方法/端点 | 身份 | 内容与权限 |
| --- | --- | --- |
| POST `/api/v1/sources/preview` | client write | `{format:"chatlab",data}`，只解析目录元数据并返回 `{subjects}`；不创建来源、不保存消息正文 |
| POST `/api/v1/sources` | client write | 类型、接入方式、已选对象、保留策略；返回来源和一次令牌 |
| PATCH `/api/v1/sources/:id` | client write | 更新 monitoring、接入方式、暂停/保留设置 |
| GET `/api/v1/sources/:id/catalog` | client read | 返回这个来源已发现的目录 `{subjects}`；发现不等于允许摄入 |
| GET `/api/v1/ingest/config` | source token | 仅自己来源的 `{protocolVersion:"1",sourceId,connectionMode,monitoring,paused}`；不能读正文、其他来源或模型凭据 |
| POST `/api/v1/ingest/catalog` | source token | `{subjects:[...]}`，有界目录元数据，不自动启用目标 |
| POST `/api/v1/ingest/push` | source token | 推荐通用入口：单条或 `{events:[...]}` 批量推送（支持别名、自动归类 `meeting:`/`mailbox:`/`feed:`、`?dryRun=true`、`Idempotency-Key` 与自动目录发现） |
| POST `/api/v1/ingest/events` | source token | 统一事件批次，严格范围校验 |
| POST `/api/v1/ingest/import` | source token | ChatLab/统一事件导入；回执 accepted/duplicates/filtered |
| POST `/api/v1/ingest/heartbeat` | source token | 桥的 ok/error 心跳，与最近消息时间分开 |

`GET ingest/config` 是原摄入令牌仅写入规则的窄例外：读自己的接入政策是桥在上传前保护未选内容所必需；没有授予历史消息读取权限。普通 read client 不得创建、导入或更新范围。

## 对象和范围

```json
{
  "connectionMode": "bridge",
  "monitoring": {
    "mode": "selected",
    "targets": [
      {"id":"wechat:group:example-group-id","kind":"group","label":"示例项目群","enabled":true,"note":"此群讨论示例项目；关注交付时间。"},
      {"id":"wechat:private:示例联系人","kind":"person","label":"示例联系人","enabled":true,"note":"只接收与这个联系人的私聊。"}
    ]
  }
}
```

- `connectionMode` 为 `file` 或 `bridge`，不冒充飞书 OAuth、IMAP 或微信直接提取。
- 新界面始终配置 `mode:"selected"`，至少一个目标；目标可暂停而无需删除备注。旧来源兼容 `mode:"all"`，右侧明确显示需要核对监控范围，不把旧默认当作用户新授权。
- kind：`person`、`group`、`channel`、`meeting`、`mailbox`、`feed`。选择联系人表示接收**该联系人的私聊会话**；不是在所有群里搜索这个人。
- id 稳定且同来源内唯一，最多 300 字符；label 最多 200 字符；note 最多 2000 字符。最多 2000 个目录对象/配置目标，同 id 冲突类型或重复目标拒绝。
- label 只用于显示，不能拿重名显示名当作可靠账号 identity。旧 ChatLab 的会话 id 为 `platform + ':' + type + ':' + (groupId ?? meta.name)`；有 groupId 优先用 id，缺失时用导出名称回退。私聊重名、改名会影响识别，应保持稳定导出名称，或由外部适配器提供稳定原始账号/会话 id。
- 每项 note 是用户配置的上下文备注。本阶段不执行模型分析，不把备注或外部正文当作用户的执行授权；后续模型只能用它理解来源、生成需审批的候选。

## 统一事件

```json
{
  "events": [{
    "externalId":"example-message-id-1",
    "occurredAt":"2026-01-01T09:00:00+08:00",
    "kind":"message",
    "subject":{"id":"wechat:group:example-group-id","kind":"group","label":"示例项目群"},
    "actor":"示例发送者",
    "conversation":"示例项目群",
    "text":"示例内容。"
  }]
}
```

新选定范围事件必须提供 subject；不能用正文或 actor 猜测归属。同 id 和 kind 且 enabled 才允许摄入。缺 subject 为整批 `E_VALIDATION`；有效但未选/停用对象计入 `filtered`，不保存其正文或去重回执。后续选中该对象，重新提交可以首次入库。外部桥应在**本机**过滤未选正文，Core 再次强制校验，不能只做界面过滤。

目录上报只含 id/kind/label，不能塞正文、token、联系人凭据或模型指令。信息源 scope 决定它所属来源，输入不可信，Core 做严格字段和大小验证。

每批 1–500 个事件；HTTP body 上限沿用 2 MB；正文每项 100000 字符。ChatLab 只支持有稳定字符串 platformMessageId 的非空文本，不支持 null 媒体、撤回或附件。任何结构错误整批失败，不能默默跳过无法识别身份的记录。

## 过滤、重放和配置变更

回执 `{accepted,duplicates,filtered,sourceId,receivedAt}`：accepted 是此次新增；duplicates 是之前已收同内容；filtered 是未授权目标。相同来源 externalId 同内容重放不新增；同 id 内容改变整批冲突。不自动把消息编辑替换成原文。

文件桥每 30 秒先读自身配置，再读取变化文件、上报目录、过滤并提交。monitoring 改变时即使文件修改时间不变也重新处理。服务端确认后桥才记住本轮文件/配置水位；网络未知结果保留原消息 id，下一轮重放，由 Core 判重。未选文件仍可发送目录和健康心跳，但不会上传正文。

原始正文按 receivedAt 到期清理，独立接收回执保留到用户删除来源，避免过期原文通过重放复活。删除来源同步清理目录、配置、接收回执和正文；外部文件不删除。

文件桥没有持久 outbox，失败期间源文件被覆盖或删除无法恢复；用户应保留导出直到收到确认。接口不保证微信提取工具持续更新文件，心跳正常也不代表上游有新消息。

## 版本、失败与边界

v1 是现有 `/api/v1` 的加法协议。下载配置和 `GET ingest/config` 明确 `protocolVersion:"1"`；桥遇未知版本拒绝，不能静默误解监控范围。旧接口事件没有 subject 只在 legacy all 来源兼容；新选定范围不降级。

本协议只定义用户配置与数据接收。未实现的飞书官方授权、IMAP、录音转写、WeFlow HTTP/SSE 直连不因选择类型而生效。WeFlow 的当前许可和版本范围见 [独立核查](weflow-integration-audit.md)。不新建监听端口、不自动配置公网入口、不进行端口转发。

核验要求：真实 Core/PG/HTTP 验证范围强制执行、未选正文不落库、catalog 不自动启用、源令牌 config 不能读正文、备注持久化；真实桥子进程验证本地不上传未选正文、30秒配置变更后补传与无凭据日志。实际运行结果由交付报告记录，本文不把协议设计当成测试通过。
