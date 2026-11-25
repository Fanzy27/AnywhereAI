# 首次启动初始化

本文记录首次安装的界面与运行时决策。首次启动自动进入初始化，完成后普通启动不再重复；设置中的「首次使用引导」可再次检查连接。更新已有安装时保留已有文档与配对，不能以升级为由恢复模板。

## 用户流程

| 步骤 | 用户操作 | 实际验证与失败处理 |
| --- | --- | --- |
| 1 使用方式 | 本机一体版 / 已有服务器；选择界面语言 | 本机一体版仅桌面支持，启动真实本机 core + 内嵌 PostgreSQL，不要求另装 Docker/Postgres；浏览器连接已有服务器 |
| 2 位置与连接 | 桌面查看/选择应用数据、文档库副本、工作区；服务器地址与客户端凭证 | 路径复用 data-locations 校验，客户端连接走 health/REST 鉴权；失败留在当前步骤 |
| 3 模型 API | Anthropic Messages / OpenAI Responses 协议、地址、模型、密钥，真实测试并保存；允许稍后配置 | 状态分别显示未配置、验证失败、已验证；稍后配置意味着不可宣称 Agent 已能对话；API 密钥不写入界面偏好或 localStorage |
| 4 本机 Agent | 自动扫描已注册 Claude/Codex CLI，选中接入，真实设备配对与 hello | 只检测既定执行程序；不执行服务器提供的任意命令，不改变 CLI 全局配置；扫描到安装不等于已登录或可完成模型回合 |
| 5 文档结构 | 通用、研究、学生、开发模板，文档语言、类型与目录预览 | 模板来自现有 shipped packs，不复制一套内容；日记与 created 使用安装当天；已有内容均保留 |
| 6 确认 | 展示部署范围、连接、Agent、模型状态和待创建文档，确认安装 | 文档经 HTTP commit、有效 home/nav 审批、base_revision:0 原子提交与 GET 读回；真实成功后才记完成 |

中途退出保留非敏感选择与步骤，下次继续。密钥、配对码与临时令牌不写入步骤记录。网络丢失后写入结果显示「待核对」，不自动重发；用户再次执行初始化时先读取服务端，识别已经提交的文档。并发初始化以 base_revision:0 防止覆盖其他人刚写入的文档。

## 网络能力说明

「本机一体版」把服务端与客户端都安装到这台电脑上，默认只监听回环地址，支持单机使用。电脑关机后本机服务也停止。

多设备必须能连接同一个中枢。只有本机回环地址且没有其他设备可达的服务器地址时，不支持多设备。公网部署需要可达公网 IP 或域名、HTTPS/WSS 与开放对应端口，公网 IP 本身不能保证连通。局域网/VPN 也能连接多设备，但设备必须处于相应网络，不能据此宣称外网可用。初始化只验证当前设备能连通，不自动声称所有外部设备已验证。

浏览器/PWA/手机不能扫描电脑上 CLI，也不能在电脑启动 core；相应操作明确指向桌面安装。连接服务器时配置模型 API 的作用域是本设备启动的 Agent，不能把它描述成服务器总管已配置模型。

## 凭证与进程归属

桌面使用 Electron 主进程的窄 IPC 与 safeStorage，拒绝其他窗口/子 frame/非应用 origin。密钥不返回给界面，不能因为平台钥匙串不可用就悄悄写成明文。模型配置只注入新的 Agent 子进程；不改用户真实 Claude/Codex/DSH 设置。

本机中枢的数据库、设备 outbox/摘要、配置与文档副本均使用应用自己的数据位置，不使用其他工具目录。内嵌 PostgreSQL 使用持久 keep 模式；退出必须先等待节点停止、中枢关闭和数据库进程结束。测试的 HOME、CLI 配置、数据库和工作区全部在 os.tmpdir() 中。

## 文档安装决策

第一次确认模板时，用户批准模板预览中缺失的 home/nav 创建；经现有 /docs/approvals 获取绑定正文的一次性批准令牌，再以客户端身份提交。没有绕过审批策略，也不以 source:sync 避开校验。system/nav 使用 @anywhereai/docs 的 defaultNavText 构建，列全 core 目录。

所有缺失模板文档在一次 commit 中原子创建，已有 home/nav、指南及用户正文全部保留，不自动覆盖。中断后再次执行先检查服务端；模板重装/覆盖现有内容属于设置中的独立重置流程，必须展示差异。写后读回真实修订并镜像到 UI，不再调用 putDocumentBody 产生第二次请求。

## 验证入口

在 platform/ 下前置独立 Node 24 路径，系统 Node 不改：

~~~sh
export PATH=<SPIKE_NODE24_BIN>:$PATH
node --experimental-strip-types e2e/onboarding.mjs
cd web && npx tsc -p . --noEmit && npm run check:i18n && npm run build
~~~

onboarding.mjs 使用内嵌 PostgreSQL、真实 bootCore、真实 REST 和内存 esbuild 导入的 web client，验证四套模板、审批路径、保留修改、断线结果未知与显式恢复、并发原子性、无中枢拒绝、捕获日志脱敏和退出无残留进程；实际输出在 e2e/onboarding-results.json。

实现来源：复用现有 core bootCore/startEmbedded、设备 manager、Claude/Codex adapters、文档 packDocs/defaultNavText 与 HTTP docBackend/docSync；首次启动 IPC、流程编排和界面为自写，未引入第三方源码。

## 本轮实施记录

桌面界面改为仅监听 127.0.0.1 的同源入口，代理 API/healthz/SSE；校验 Host/Origin，不关闭 webSecurity，不扩大 core CORS。每次端口不同，安装偏好通过固定 IPC 原子写入 preferences.json；令牌和模型密钥用 setup-secrets.bin 加密保存。

移动应用数据时先停 node/core/PG，再复制、重启；界面数据及环境固定位置不可在向导移动。打包附带 core/node/docs/protocol、PG 二进制与迁移，资源在 asar 外；固定 manifest/lock，beforePack 拒绝错误目标架构。模型保存后重新接入 Agent 或重启生效，不中断已有会话；已保存状态不显示虚构 0ms 成功。首启完成前暂停普通 docSync 冲突弹窗，完成后恢复正常同步。

隔离 HOME 的 Electron safeStorage 无法找到登录钥匙串，曾触发系统提示。测试现改为加载 main 前注入隔离 AES-GCM 存储替身，不调用原生钥匙串。替身只在测试入口，生产没有绕过开关；钥匙串不可用则拒绝保存并在 UI 提示解锁/稍后配置。原生钥匙串及正式签名安装未验证，不能由替身测试推断。

## 钥匙串错误的恢复与本轮修复

系统弹出“找不到用于存储 AnywhereAI 的钥匙串”时可取消该提示，不需要新建或删除登录钥匙串。此前该提示来自隔离 HOME 的测试实例；测试现在在加载主进程前提供专用加密存储替身，并且没有生产开关可启用它。若正常安装仍提示钥匙串不可用，先在“钥匙串访问”确认登录钥匙串存在且已解锁，再退出并重开软件。不要删除已有钥匙串或 setup-secrets.bin 来绕过错误。

生产可用性检查与 encryptString 抛错均映射为 E_SECURE_STORAGE_UNAVAILABLE；加密失败发生在创建临时文件之前。设置页及向导都显示“凭证未保存”，setHub 不再吞掉桌面保存失败并广播连接成功。启动恢复失败不会使窗口消失，退出时即使设备状态读取凭证失败，仍继续关闭 core、PostgreSQL 和同源入口。

文档类型选择具有实际效果：预设包未包含用户选择的类型时生成合法的空白起始文档，固定章节复用共享验证器 FIXED_SECTIONS；四套模板中英文均测试六类文档。重启仍保留已有正文和修订。

## DSH 随安装与 API 优先（2026-11-21）

本轮按用户授权更新首启顺序：模型 API → 部署方式与连接 → 文档/应用位置 → 接入 Agent → 文档类型 → 审核初始化。桌面必须先安全保存并验证 API 才能进入下一步；浏览器只连接已部署服务器，不保存模型密钥。旧版中断在第 2–6 步的初始化记录返回 API 步骤，已有文档和配对保留。

安装包携带 DSH `0.2.2-rc.1`、DS-Bot `0.3.8` 与 AnywhereAI runtime，使用 desktop/runtime-package.json 及独立锁文件构建；不依赖用户自行安装 DSH 或设置 AA_DSH_INSTALL。beforePack 同时验证 DSH、DS-Bot 及目标平台 PostgreSQL 二进制。源码依赖采用 npm，未复制或修改上游源码。

模型验证成功后，向导与模型设置页提供「让 DSH 帮我配置」入口。入口复用平台完整真实会话页，使用相同的 SSE、审批和答案接口；不另外实现一个能力受限的 setup chat。API Key 只能通过设置 IPC 安全存储，不在模型聊天中征询或展示。配置助手可以检查环境与帮助服务器配置，选择远程部署之后本机 DSH 保持设备 Agent；仅桌面部署的 DSH 为 Chief。所有服务仅监听回环，不自动创建端口转发。

隔离验收：`node --experimental-strip-types e2e/desktop-setup.mjs` 在实际 Electron 44、真实 Core/嵌入 PG、真实 DeviceNode WS、真实 DSH/DS-Bot 加假 Anthropic 服务下 **8 PASS / 0 FAIL，21,314 ms**。真实 DSH 回合正文只出现一次，配置助手弹层中由统一会话页实时显示；确认模板走真实 HTTP；退出无 PostgreSQL/DSH/fake CLI 残留，重启凭证与设备 ID 保留。密钥存储使用测试专用加密替身，原生钥匙串与签名安装未由此验证。完整运行输出保存 e2e/desktop-setup-results.json。

发现并修复：DeviceNode start 是异步连接，配置助手开会话必须等待真实 online；新安装 runtime 的 DSH 依赖解析锚点需指向完整 runtime/package.json，而不是缺少 DS-Bot/Web 依赖的 agents/package.json。该锚点仅由主进程传入；用户界面不能指定模块或启动命令。临时目录采用 canonical realpath，避免 macOS `/var` 别名导致 Vault 安全校验误报。

最终桌面壳基线 `node desktop/scripts/smoke.mjs`：**21/21 PASS**；`e2e/secure-storage.mjs`：**7 PASS / 0 FAIL，91 ms**；Web TypeScript、i18n、build 退出 0。`beforePack` 对 macOS arm64 的 DSH/DS-Bot/PG 资源校验通过。未由本轮验证：正式签名 DMG、Windows/Linux 原生包、远程服务器切换后的普通 DSH 长会话和公网访问（没有创建转发）。

## 自有服务器IP或域名（2026-11-22）

每位用户在安装服务器版时配置自己的公网IP或域名。域名不是必要条件，IP可申请支持IP标识符的公开受信任ACME短期证书，必须同时安装自动续期及reload。桌面与手机直接HTTPS/WSS，设备主动出站连接；设备不需要公网IP。此前所有服务回环描述仅指内部Core与DSH管理服务，正式服务器入口为公网443；不要求SSH通道。当前IP实例已完成HTTPS和自动续期，桌面真实总管及本机DSH在线。macOS arm64 App已打包启动，未正式签名公证。
