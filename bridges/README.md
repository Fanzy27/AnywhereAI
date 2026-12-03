# 外置信息源桥接工具（`bridges/`）

本目录提供零外部依赖（独立 Node 24+）的通用外部信息源桥接脚本，全部基于 AnywhereAI 开放摄入协议（`anywhere.sources/1`），与内置云端连接器共享同一套 AI 分窗、监控员整理、分级审批与总管联动管线。

完整双语用户指南见：[自定义信息源接入指南（中文）](../docs/guide/custom-sources.zh-CN.md) / [Custom Sources Guide (EN)](../docs/guide/custom-sources.md)。
面向 Agent 的设备公共纯 Markdown 技能见：[`skills/custom-source/SKILL.md`](../skills/custom-source/SKILL.md)（运行时同步至每台设备的 `~/.anywhereai/skills/custom-source/SKILL.md`）。

---

## 1. 通用本地目录 / 会议纪要桥：`bridges/folder-bridge.mjs`（推荐）

用于把本地保存的**会议记录、录音转写、Markdown / TXT 笔记或 JSON 导出目录**持续接入 AnywhereAI 信息源监控：

- 支持 `.md`、`.markdown`、`.txt` 及 `.json`（`normalized` 或 ChatLab 格式）；
- 自动提取 YAML `title` / 首个 `# 标题`，长文（> 6,000 字）按章节和段落自动分段同批推送，避免被截断；
- 基于文件 SHA-256 生成版本化 `externalId`：未改动文件自动跳过，改稿补充自动推送新版本且不会触发 `409 E_CONFLICT`；
- 自动上报目录、遵循白名单/全量监控范围并定时上报在线心跳。

```sh
# 1) 单次验证（先用 --once 跑通）
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/folder-bridge.mjs \
  --path ~/Documents/Meetings \
  --kind meeting \
  --subject-kind meeting \
  --group-by file \
  --state ~/.anywhereai-meetings-state.json \
  --once

# 2) 持续监听（去掉 --once，默认每 30 秒检查一次）
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/folder-bridge.mjs \
  --path ~/Documents/Meetings \
  --kind meeting \
  --subject-kind meeting \
  --interval 30 \
  --state ~/.anywhereai-meetings-state.json
```

常用参数：`--config <file>`、`--path <dir-or-file>`、`--kind meeting|note|message|email`、`--subject-kind meeting|feed|group|person|channel|mailbox`、`--group-by file|folder|single`、`--chunk-chars 6000`、`--ext .md,.txt,.json`、`--interval 30`、`--state <state.json>`、`--once`。

---

## 2. 单文件 JSON 导出桥：`bridges/source-feed.mjs`

监听单个 `normalized` JSON 或 ChatLab JSON 导出文件（≤ 1.5 MB），按来源监控范围在本地过滤后提交到 `/api/v1/ingest/import`：

```sh
# 持续监听（默认 30 秒检查一次；仅导入一次去掉 --watch）
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/source-feed.mjs <EXPORT_JSON> --watch
```

`normalized` JSON 格式示例：

```json
{
  "events": [{
    "externalId": "meeting-notes:2026-12-03:1",
    "occurredAt": "2026-12-03T09:00:00+08:00",
    "kind": "meeting",
    "subject": { "id": "meeting:weekly-sync", "kind": "meeting", "label": "每周例会" },
    "title": "周会纪要",
    "text": "会议结论与行动项内容。"
  }]
}
```

---

## 3. WeFlow 独立 CLI 桥：`bridges/weflow-bridge.mjs`（微信合规参考场景）

在未安装 AnywhereAI 桌面端的机器上，如你已自行安装配置好第三方开源工具 WeFlow（CC BY-NC-SA 4.0，详见 [核查记录](../docs/backend/weflow-integration-audit.md)）并开启本机回环 HTTP API（`127.0.0.1:5031`）与 API Token，可用此桥同步所选会话：

```sh
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
WEFLOW_API_TOKEN=<你的WeFlow_Token> \
  node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --state ~/.anywhereai-weflow.json
```

---

## 安全约定与验证

- 所有脚本仅允许 HTTPS 或本机回环 HTTP（`127.0.0.1` / `localhost` / `[::1]`），禁止将令牌放在 URL 或命令行参数中；`anywhereai-source.json` 建议 `chmod 600`。
- 日志仅输出统计数量与安全错误码，绝不打印正文、路径或密钥。

```sh
# 在 platform/ 目录下验证所有桥接脚本与单测（Node 24+）
node --check bridges/folder-bridge.mjs
node --check bridges/source-feed.mjs
node --check bridges/source-protocol.mjs
node --check bridges/weflow-bridge.mjs
node --test --test-reporter=spec bridges/test/folder-bridge.test.mjs bridges/test/source-protocol.test.mjs bridges/test/weflow-bridge.test.mjs
node --experimental-strip-types --test --test-reporter=spec --test-timeout=50000 bridges/test/source-feed-real.test.mjs
```
