# WeFlow 接入核查与边界

核查日期：2026-11-21。对应产品设计：`information-sources.md`。本轮只读核查公开仓库和既有参考副本，没有运行 WeFlow、读取微信数据库、取得微信凭据或下载其发行二进制。本文是工程接入决策与事实记录，不代替法律意见或数据主体授权。

## 1. 结论与版本范围

首版采用用户自行选择的导出文件与独立摄入接口。AnywhereAI 不打包、复制或自动安装 WeFlow，也不实现微信进程注入、密钥提取或数据库解密。用户已有且有权使用的 ChatLab 文本导出可进入平台；文件桥只监控用户明确指定的导出结果。

需要区分两个版本：

| 核查对象 | 固定 revision | 实际观察 |
| --- | --- | --- |
| 当前远端 HEAD | `2e8a24e40f18f614375d2b3ef6be6cf4719918b2` | LICENSE 为 CC BY-NC-SA 4.0；README 写着「WeFlow 或许将以全新的面貌归来，敬请期待」。GitHub tree 中已无历史 `docs/HTTP-API.md`、导出类型和 formatter；固定 revision 的相应 raw 地址返回 404 |
| 既有只读参考版本 | `b4d334d6accc7b4d92cb0c54124eaf67d61e9807` | 存在 HTTP API 文档、ChatLab 类型和导出 formatter；这些文件也从同一固定 revision 的公开 raw 地址取得，均返回成功；LICENSE 同为 CC BY-NC-SA 4.0 |

因此，下文 API 是**历史版本的文档事实**，不能作为当前发行版本已可用的承诺。当前未验证可安装版本、用户设备兼容性、微信版本兼容性或实时消息读取。界面推荐文字应链接项目并提示自行核实版本与许可；不得写成「一键启用最新版 WeFlow 即可同步」。

## 2. 许可证与集成决策

公开 LICENSE 是 **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International**，不是 MIT 或 Apache-2.0：

- §2(a)(1) 的复制、分享与改编授权限定 NonCommercial；§1(i) 对非商业目的有定义。
- §3(a) 有署名要求；§3(b) 对分享改编材料有同方式共享要求。
- §2(b)(1) 明确不授予隐私、人格等权利；§2(b)(2) 不授予专利、商标权；§2(a)(6) 不构成官方背书。

这些限制不满足本仓库允许直接引入依赖/源码的 MIT、Apache-2.0 范围。工程决策是保持 WeFlow 为用户外置工具；没有复制其源码到 AnywhereAI，ChatLab 适配按公开字段独立编写。未把读取文件或调用本地 HTTP 自动解释为已获商业使用许可。产品发行前若希望捆绑、自动安装、修改或商业推广 WeFlow，应先取得权利方的明确许可，并核对分发、微信服务条款与数据处理授权；不能仅凭“开源”判定允许。

接收用户有权处理的数据和嵌入提取软件是不同的权限问题。聊天中的其他参与者、企业群和邮件仍可能包含个人或企业信息。用户需要选择有权处理的会话/导出，并遵守适用约束；外置并不豁免这些义务。

## 3. 历史 HTTP API：可以参考，尚未直连验证

固定历史版本 `docs/HTTP-API.md` 记载：

| 项目 | 历史文档内容 | AnywhereAI 接入要求 |
| --- | --- | --- |
| 本地服务 | 设置页显式开启；默认 `127.0.0.1:5031` | 如后续增加适配，必须由用户选择自己的回环服务，不自动打开监听或对外转发 |
| 鉴权 | 健康检查免鉴权；其他 API 支持 Bearer header、query 或 JSON body token | 只采用 Authorization header，不把令牌写入 URL、日志或界面诊断文本 |
| 消息读取 | `/api/v1/messages`、`/api/v1/sessions`、`/api/v1/sessions/:id/messages`；支持 ChatLab 格式 | 未来只读适配按用户指定会话拉取；不读取联系人/媒体等超出选择的范围 |
| 推送 | `/api/v1/push/messages`，需额外启用主动推送；事件 `message.new`、`message.revoke` | 当前没有实现此订阅器。后续需做重连、持久游标、重放与撤回语义，不能仅连 SSE 就宣称不会丢数据 |
| 推送字段 | `sessionId`、`rawid`、`sourceName`、`groupName`、`content`、`timestamp`（Unix 秒）等 | id 保留字符串；来源由平台摄入令牌确定。撤回事件不直接修改已摄入原文，须先定义删除/撤回与留存规则 |

首版文件桥不调用以上 API。它向用户配置的中枢 POST `/api/v1/ingest/import`；`--watch` 在文件变化时重新提交，并发送 `/api/v1/ingest/heartbeat`。心跳只能证明桥在运行，不能证明 WeFlow 正在成功读取微信。即使文件不再更新，桥仍可能正常；健康展示必须保留最近事件与最近心跳的区别。

## 4. 已参考的 ChatLab 数据契约

历史 `electron/services/export/types.ts` 与 `formatters/ChatLabFormatter.ts` 显示：

| 原字段 | 类型/含义 | 首版映射 |
| --- | --- | --- |
| `chatlab.version` | 字符串；另有 `exportedAt`、`generator` | 校验格式身份；不用于判断来源在线 |
| `meta.name/platform/type/groupId` | 会话名字、平台、group/private、可选群 id | conversation 用 `groupId` 或 name；externalId 含 platform 与 conversation |
| `members[].platformId/accountName` | 成员 id 与显示名 | 可校验；首版不额外建立联系人库 |
| `messages[].sender/accountName` | 发送者 id/显示名 | actor 用 accountName 或 sender |
| `messages[].timestamp` | Unix 秒 | 乘 1000 转 UTC occurredAt；receivedAt 由中枢产生，历史导入不会伪装成刚发生 |
| `messages[].platformMessageId` | 可选字符串；formatter 用 unsigned-int 字符串规范化 | 保持字符串，禁止先转 Number，避免超过 JS 安全整数范围损失精度 |
| `messages[].type/content` | 整数类型、字符串或 null 正文 | 首版只接收非空文本；null 媒体正文导致整批结构化校验失败，不静默跳过 |
| `replyToMessageId/chatRecords` | 可选回复 id/嵌套记录 | 首版不重建回复树、不递归摄入附件或嵌套记录，不声称导出全量无损 |

首版单批最多 500 条；历史 schema 允许 platformMessageId 缺省；平台接收时必须有稳定字符串 id，缺失会整批拒绝。审查发现内容 hash 回退会合并两条同秒同人同内容的独立消息，所以已删除这项回退。同来源同 id 同内容返回 duplicates；同 id 内容改变返回冲突并整批回滚。较大导出应先选择会话/日期并分批；首版不是超大历史档案的流式 importer。

独立实现位置：`server/core/src/sources/import.ts`；文件桥：`bridges/source-feed.mjs`。只参考格式，没有引入 WeFlow 运行时代码、提取代码或许可证材料到产品；本次文档不新增第三方代码分发声明。

## 5. 数据与模型边界

摄入令牌只写一个指定来源，不能读取事件、操作设备、调用 Agent 或写文档。用户从界面导入仍需普通客户端 write 权限。平台保存原始事件，默认保留策略由来源控制；选择云端中枢意味着这些导出内容会传到用户配置的服务器。

首版不自动把聊天交给总管模型，不自动提取待办、不替用户回复联系人。原文作为不可信数据处理。后续初筛/提取员仅能产生可追溯候选，最终文档写入仍走 commit 和审批。网页只把正文当文本展示，不执行正文中的 HTML、指令或链接脚本。

## 6. 已核查与未核查

已实际执行的只读核查：`git ls-remote` 取得当前 HEAD；下载固定当前 LICENSE/README/GitHub tree；确认当前历史路径 raw 404；下载固定历史 LICENSE/README/API/types/formatter；比对字段和 id 处理。上述核查不需要账号、微信凭据或用户聊天记录。

未验证：WeFlow 程序启动、当前发行包可用性、真实微信提取、历史 API 服务启动、API/SSE 网络回合、媒体/语音、撤回/编辑同步、实际联系人授权与法律合规判断。AnywhereAI 的 HTTP 导入和文件桥测试属于平台能力测试，不替代这些未验证项。

后续优先顺序：先完成平台文件/事件入口和权限测试；若用户仍需要实时接入，选择明确可用且有权使用的 WeFlow 版本，约定回环只读 API 与持久重放契约，再做独立适配器。若权利方未许可捆绑，则继续外置，不以集成为由绕过许可。

## 7. 固定来源链接

- [WeFlow 仓库](https://github.com/hicccc77/WeFlow)
- [当前 README（2e8a24e）](https://github.com/hicccc77/WeFlow/blob/2e8a24e40f18f614375d2b3ef6be6cf4719918b2/README.md)
- [当前 LICENSE（2e8a24e）](https://github.com/hicccc77/WeFlow/blob/2e8a24e40f18f614375d2b3ef6be6cf4719918b2/LICENSE)
- [当前完整 tree（GitHub API）](https://api.github.com/repos/hicccc77/WeFlow/git/trees/2e8a24e40f18f614375d2b3ef6be6cf4719918b2?recursive=1)
- [历史 README（b4d334d）](https://github.com/hicccc77/WeFlow/blob/b4d334d6accc7b4d92cb0c54124eaf67d61e9807/README.md)
- [历史 LICENSE（b4d334d）](https://github.com/hicccc77/WeFlow/blob/b4d334d6accc7b4d92cb0c54124eaf67d61e9807/LICENSE)
- [历史 HTTP API 文档](https://github.com/hicccc77/WeFlow/blob/b4d334d6accc7b4d92cb0c54124eaf67d61e9807/docs/HTTP-API.md)
- [历史 ChatLab 类型](https://github.com/hicccc77/WeFlow/blob/b4d334d6accc7b4d92cb0c54124eaf67d61e9807/electron/services/export/types.ts)
- [历史 ChatLab formatter](https://github.com/hicccc77/WeFlow/blob/b4d334d6accc7b4d92cb0c54124eaf67d61e9807/electron/services/export/formatters/ChatLabFormatter.ts)
