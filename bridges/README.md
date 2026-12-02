# 外置信息源文件桥

这个桥读取用户主动选择的导出 JSON，按来源的监控对象配置过滤后上报 Core。它不提取微信数据库、不获取其他 App 凭据、不启动 WeFlow，也不监听端口或创建转发。

## 最短配置步骤

1. 在平台左侧「信息源」→「添加信息源」，选平台和接入方式。
2. 选择要监控的联系人私聊、群聊或其他对象；每项可启用/暂停并填写备注。没有配置范围就不能完成添加。
3. 文件导入：选择自己的 ChatLab 导出，预览会话，确认所选对象；外部桥：保存范围后下载一次性 `source-connection.json`。
4. 将下载文件放入自己的配置目录，选定要持续读取的导出文件，然后运行：

```sh
# 独立 Node 24，无额外 npm 依赖；示例路径需替换
AA_SOURCE_CONFIG_FILE=<CONFIG_JSON> node bridges/source-feed.mjs <EXPORT_JSON> --watch
# 仅导入一次则去掉 --watch
```

配置文件由平台生成，不必手写。它含摄入令牌，不要上传仓库、分享或写进 URL；macOS/Linux 可 `chmod 600 <CONFIG_JSON>`。配置可选 `file` 字段，相对配置文件所在目录解析，命令行指定导出文件优先。

已有环境配置仍可用：`AA_HUB_URL`、`AA_SOURCE_TOKEN`、`AA_SOURCE_FORMAT`，覆盖配置文件同名用途。令牌只从环境/下载配置读取，不提供命令行令牌参数。HTTPS 中枢或本机回环 HTTP 可用，URL 里的用户名、密码、查询参数与片段拒绝。

## 范围与目录

桥每 30 秒读取自己来源的接入政策；只上报已选择且启用对象的正文。目录中新的群聊/联系人只是可选对象，不自动监控。未选导出只上报目录和心跳，不发送其中正文。监控范围改变即使文件没有改动也重新处理，服务端稳定事件 ID 去重。

联系人表示该联系人的私聊会话，群聊另外选择；备注是用户配置的来源上下文，不是执行命令。本阶段不调用模型分析。

默认 `chatlab`，文件最多 1.5 MB、单批最多 500 个事件。ChatLab 需非空文本和稳定字符串 `platformMessageId`；媒体空正文、录音、附件、撤回和编辑未适配，整批无法支持时明确失败。私聊缺稳定会话 ID 的旧导出使用名称回退，改名或重名影响身份，需保持导出命名稳定。

`normalized` 文件可以是事件数组或 `{ "events": [...] }`，每条新选定范围的事件必须含明确 subject：

```json
{
  "events": [{
    "externalId":"meeting-notes:example:1",
    "occurredAt":"2026-01-01T09:00:00+08:00",
    "kind":"meeting",
    "subject":{"id":"meeting:example","kind":"meeting","label":"示例会议"},
    "title":"会议纪要",
    "text":"示例内容。"
  }]
}
```

外部适配的完整实战手册（含极简 `POST /api/v1/ingest/push`、`curl`/Python/Node/n8n 与 WeFlow 完整示例及总管 `/custom-source` 技能）见 [自定义信息源接入指南（中文）](../docs/guide/custom-sources.zh-CN.md) / [Custom Sources Guide (EN)](../docs/guide/custom-sources.md)。底层协议契约见 [接入协议 v1](../docs/backend/source-ingest-protocol.md)，双放置架构见 [信息源接入架构](../docs/backend/source-connectors.md)。

## WeFlow 独立 CLI 桥（无桌面客户端场景）

如果运行 WeFlow 的电脑没有启动 AnywhereAI 桌面端，可使用零依赖 CLI 桥 `bridges/weflow-bridge.mjs` 将本机回环 `http://127.0.0.1:5031` 的 WeFlow HTTP 服务同步至中枢：

```sh
# 推荐：直接使用界面下载的 anywhereai-source.json（支持 --config 或 AA_SOURCE_CONFIG_FILE）
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --state ~/.anywhereai-weflow.json
# 首次验证连通与目录发现可追加 --once；如 WeFlow 开启了鉴权，设置 WEFLOW_API_TOKEN（兼容 WEFLOW_TOKEN）
# 也支持纯环境变量：AA_HUB_URL（兼容 AA_BASE_URL）+ AA_SOURCE_TOKEN
```

WeFlow 由用户独立下载并核实许可（CC BY-NC-SA 4.0），见 [核查记录](../docs/backend/weflow-integration-audit.md)。

## 回执和恢复

`export_received` 日志只含 accepted/duplicates/filtered 数量；全部未选是 `export_filtered`，不会伪装成成功收到正文。桥只在服务器确认后记录文件与配置水位；网络未知结果下一轮重读当前文件，同事件同内容只算重复，相同 ID 不同内容明确冲突。不要自动修改事件 ID 来逃避冲突。

没有独立持久 outbox：失败期间用户覆盖或删除源文件无法由桥恢复，请保留导出直到确认。心跳正常代表桥能联系平台，不证明上游提取工具正在产生新消息。暂停来源会让上传明确失败；轮换令牌后更新下载配置或启动器。

脚本日志只含数量和安全错误码，无正文、路径、令牌或原始 URL。停止用 Ctrl+C 或 SIGTERM。Core 再次强制校验监控范围，不能以本地过滤替代服务端权限。

## 验证

```sh
# platform/，前置独立 Node 24
node --check bridges/source-feed.mjs
node --check bridges/source-protocol.mjs
node --test --test-reporter=spec bridges/test/source-protocol.test.mjs
node --experimental-strip-types --test --test-reporter=spec --test-timeout=50000 bridges/test/source-feed-real.test.mjs
# 真实 Core、临时 PostgreSQL 和桥子进程
(cd server/core && node scripts/with-pg.ts -- node --test --test-reporter=spec --test-timeout=45000 test/source-bridge.test.ts)
```

新增策略需要覆盖真实本地未选正文不上传、目录发现不自动启用、monitoring 修改后文件未变化仍补传。运行输出由交付记录给出，不把协议设计当成通过。
