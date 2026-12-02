---
id: custom-source
label_zh: 自定义信息源接入配置（Webhook / WeFlow / 外部桥）
label_en: Custom information source setup (Webhook / WeFlow / bridges)
when_zh: 需要把微信（WeFlow）、企业微信、钉钉、iMessage、QQ、WhatsApp、n8n/Zapier、RSS 或自写脚本接入 AnywhereAI 信息源监控，或排查外部推送与范围过滤问题时
when_en: Use when connecting WeFlow (WeChat), WeCom, DingTalk, iMessage, QQ, WhatsApp, n8n/Zapier, RSS, or custom scripts to AnywhereAI's monitoring pipeline, or debugging ingest/scope issues
guides: AGENTS.md
tools: custom_source, sources_list, source_query, device_list, agent_send
---
<!-- lang:zh -->
# 技能：custom-source（自定义信息源接入配置）

使用平台原生的 `custom_source` 工具与开放摄入接口（`POST /api/v1/ingest/push` 及完整 `anywhere.sources/1` 协议），帮用户把任意有权获取的外部消息流接入 AnywhereAI 的完整 AI 监控与自动整理管线。

## 步骤
1. 明确用户要接入的平台/脚本及数据位置，先用 `sources_list` / `custom_source(action="list")` 核对已有配置；如属于内置云端直连平台（Gmail / Outlook / 飞书 / Slack / Discord / Telegram / 微信 ClawBot），先提示可在「信息源 → 添加信息源」直接接入。
2. 说明能力上限与合规边界：任何推入自定义接口的消息都会获得同等级分窗、四层只读监控员整理、文档库上下文去重、分级审批与总管联动；以 WeFlow 为例，因微信条款与非商用许可限制平台不内置解密，需用户自行安装开启本地 API 后通过开放接口接入。
3. 调用 `custom_source(action="create", name=..., kind=..., mode="all"|"selected", cloud_analysis=true)` 创建通道并获取一次性写入令牌与 `config_json`（如需细粒度白名单，可先 `mode="all"` 自动发现目录后再 `update` 收窄并为每项填写提取偏好 `note`）。
4. 调用 `custom_source(action="test_push", id="src_xxx", dry_run=true)`（或真实测试推送）验证格式、鉴权与范围匹配；再根据用户场景提供极简 `POST /api/v1/ingest/push`（`curl` / Python / Node / n8n）、`bridges/weflow-bridge.mjs` 命令，或在用户同意后派发设备 Agent 落地本地桥接脚本。
5. 告知用户可在界面「信息源」页查看接收记录、勾选监控对象和设置 L1/L2/L3 审批级别，并附上 GitHub 完整文档：`https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.zh-CN.md`。

## 检查清单
- 不尝试破解加密、提取微信密钥或绕过第三方平台/系统权限控制；第三方工具（如 WeFlow）由用户自行下载并核实许可与使用条款。
- 令牌仅限写入单个信息源，绝不放入 URL、公开代码仓库或日志，本地配置文件建议 `chmod 600`。
- 区分自定义信息源推送（`custom-source`）与服务器公开网页条件轮询（`scheduled-wake` / `watcher`）。
- 上线前已通过 `test_push` 验证链路，向用户汇报时语言自然、重点清晰。

<!-- lang:en -->
# Skill: custom-source (custom information source setup)

Use the platform-native `custom_source` tool and the open ingest API (`POST /api/v1/ingest/push` and the full `anywhere.sources/1` bridge protocol) to connect any user-authorized external message stream into AnywhereAI's full AI monitoring pipeline.

## Steps
1. Clarify what the user wants to monitor and where the data lives; inspect existing setups via `sources_list` / `custom_source(action="list")`. For built-in 24/7 cloud platforms (Gmail, Outlook, Feishu, Slack, Discord, Telegram, WeChat ClawBot), point them to Sources → Add source first.
2. Explain both the high capability ceiling and compliance boundary: once events enter the custom ingest API they unlock full conversation windowing, the 4-layer read-only Monitor Bot with Vault context, L1/L2/L3 autonomy, Inbox triage, and Chief escalation; using WeFlow as an example, compliance and non-commercial licensing mean AnywhereAI never bundles WeChat decryption, while users can self-configure local WeFlow or custom bridges in minutes.
3. Call `custom_source(action="create", name=..., kind=..., mode="all"|"selected", cloud_analysis=true)` to provision the source and issue its one-time write-only ingest token and `config_json` (starting with `mode="all"` auto-discovers subjects into the catalog; narrow to `mode="selected"` with per-target `note` instructions via `update` anytime).
4. Verify the pipeline with `custom_source(action="test_push", id="src_xxx", dry_run=true)` (or a live test event), then supply a ready-to-run `POST /api/v1/ingest/push` snippet (`curl`/Python/Node/n8n), `bridges/weflow-bridge.mjs` command, or dispatch a device agent to scaffold a local collector script with user approval.
5. Let the user know they can inspect records, toggle targets, and adjust L1/L2/L3 approval levels under Sources, and include the GitHub guide: `https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.md`.

## Checklist
- Never attempt to bypass platform/OS access controls or extract decryption keys; users independently install and verify licenses for third-party tools such as WeFlow.
- Keep scoped ingest tokens out of URLs, git repositories, and logs; store config files with `chmod 600`.
- Distinguish external push streams (`custom-source`) from server-side public HTTPS condition polling (`scheduled-wake` / `watcher`).
- Verify end-to-end delivery with `test_push` and report back in plain language.
