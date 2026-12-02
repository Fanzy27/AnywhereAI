// Generates all bilingual light & dark SVG diagrams for the README:
//   - docs/assets/readme/flow-routing-acceptance-{zh,en}-{light,dark}.svg
//   - docs/assets/readme/architecture-{zh-,}{light,dark}.svg
// Uses AnywhereAI's Alabaster Atelier palette (warm paper light / warm charcoal dark).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT_DIR = path.resolve(__dirname, '../../docs/assets/readme')
fs.mkdirSync(OUT_DIR, { recursive: true })

const SANS = "-apple-system, BlinkMacSystemFont, 'Geist', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Segoe UI', sans-serif"
const MONO = "'SF Mono', ui-monospace, Menlo, Consolas, monospace"

const PALETTES = {
  light: {
    bg: '#faf8f5',
    outerBorder: '#e2ddd4',
    zoneBg: '#f3f0ea',
    zoneBorder: '#e2ddd4',
    cardBg: '#ffffff',
    cardBorder: '#dfd9ce',
    chipBg: '#f6f3ee',
    chipBorder: '#e2ddd4',
    text: '#171717',
    textBody: '#4a4845',
    textMuted: '#73706a',
    divider: '#e2ddd4',
    terra: '#d97757',
    terraText: '#a84c2e',
    terraTint: '#faede8',
    green: '#266b44',
    greenText: '#1d5736',
    greenTint: '#eaf4ee',
    blue: '#2e5f7a',
    blueText: '#234c63',
    blueTint: '#ebf2f6',
    plum: '#6855a6',
    plumText: '#503f8a',
    plumTint: '#f1eef9',
    arrow: '#9a948a',
    pillBg: '#ffffff',
    pillBorder: '#cbc4b8',
    shadowOpacity: '0.055',
  },
  dark: {
    bg: '#141414',
    outerBorder: '#323236',
    zoneBg: '#1b1b1c',
    zoneBorder: '#323236',
    cardBg: '#202022',
    cardBorder: '#343438',
    chipBg: '#27272a',
    chipBorder: '#3b3b40',
    text: '#f2f1ee',
    textBody: '#c4c2bd',
    textMuted: '#92908a',
    divider: '#323236',
    terra: '#e08364',
    terraText: '#f0a68d',
    terraTint: '#34221c',
    green: '#6bc48c',
    greenText: '#8fd4a8',
    greenTint: '#1a2c22',
    blue: '#79b2cc',
    blueText: '#a2cde0',
    blueTint: '#1b2830',
    plum: '#b5a7df',
    plumText: '#cabfed',
    plumTint: '#252136',
    arrow: '#7a7872',
    pillBg: '#222225',
    pillBorder: '#3f3f45',
    shadowOpacity: '0.32',
  },
}

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

function svgDefs(p) {
  return `<defs>
  <filter id="cardShadow" x="-4%" y="-6%" width="108%" height="118%">
    <feDropShadow dx="0" dy="2.5" stdDeviation="5" flood-color="#000000" flood-opacity="${p.shadowOpacity}" />
  </filter>
  <marker id="arrow" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${p.arrow}" />
  </marker>
  <marker id="arrowTerra" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${p.terra}" />
  </marker>
  <marker id="arrowPlum" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${p.plum}" />
  </marker>
  <marker id="arrowGreen" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${p.green}" />
  </marker>
</defs>`
}

function pill(x, y, w, h, fill, textColor, label, { border = null, mono = true, fontSize = 10.5 } = {}) {
  const b = border ? ` stroke="${border}" stroke-width="1"` : ''
  const ff = mono ? MONO : SANS
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${fill}"${b} />
<text x="${x + w / 2}" y="${y + h / 2 + fontSize * 0.36}" text-anchor="middle" font-family="${ff}" font-size="${fontSize}" font-weight="600" fill="${textColor}">${esc(label)}</text>`
}

function bulletList(x, startY, step, items, dotColor, textColor, fontSize = 12) {
  return items
    .map(
      (line, i) =>
        `<circle cx="${x}" cy="${startY + i * step}" r="2.6" fill="${dotColor}" /><text x="${x + 11}" y="${startY + i * step + 4}" font-family="${SANS}" font-size="${fontSize}" fill="${textColor}">${esc(line)}</text>`,
    )
    .join('\n')
}

function topAccentBar(x, y, w, color, rx = 11) {
  return `<path d="M ${x + rx} ${y} L ${x + w - rx} ${y} Q ${x + w} ${y} ${x + w} ${y + 4} L ${x} ${y + 4} Q ${x} ${y} ${x + rx} ${y} Z" fill="${color}" />`
}

// ============================================================================
// Diagram 1: Tiered Routing & Centralized Inbox Acceptance Flow (1240 x 585)
// ============================================================================
function buildRoutingAcceptanceSvg(lang, theme) {
  const p = PALETTES[theme]
  const zh = lang === 'zh'
  const T = (z, e) => (zh ? z : e)

  const agents = [
    { label: 'Claude Code', dot: p.terra },
    { label: 'OpenAI Codex', dot: p.green },
    { label: 'Cursor', dot: p.blue },
    { label: 'Antigravity', dot: p.plum },
    { label: 'DSH', dot: p.blue },
    { label: 'CodeBuddy', dot: p.green },
  ]

  // Columns (total width 1240):
  // Col 1: x=34,  w=252 (Inputs)
  // Col 2: x=322, w=282 (Chief & Project Bots)
  // Col 3: x=640, w=264 (Work Agents on Desktop Clients)
  // Col 4: x=940, w=266 (Inbox Acceptance & Markdown Vault)
  const agentChips = agents
    .map((a, idx) => {
      const col = idx % 2
      const row = Math.floor(idx / 2)
      const cx = 656 + col * 120
      const cy = 200 + row * 39
      return `<rect x="${cx}" y="${cy}" width="112" height="30" rx="8" fill="${p.chipBg}" stroke="${p.chipBorder}" />
<circle cx="${cx + 13}" cy="${cy + 15}" r="3.2" fill="${a.dot}" />
<text x="${cx + 22}" y="${cy + 19}" font-family="${SANS}" font-size="11.2" font-weight="500" fill="${p.text}">${esc(a.label)}</text>`
    })
    .join('\n')

  const fs = zh ? 11.6 : 11.1
  const bottomPillW = zh ? 356 : 416
  const bottomPillX = Math.round((463 + 1073) / 2 - bottomPillW / 2)

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1240 585" width="1240" height="585">
${svgDefs(p)}
<rect width="1240" height="585" rx="18" fill="${p.bg}" stroke="${p.outerBorder}" stroke-width="1" />

<!-- Header -->
<text x="36" y="46" font-family="${SANS}" font-size="20" font-weight="600" fill="${p.text}">${esc(T('分级会话路由与收件箱集中验收', 'Tiered Session Routing & Centralized Inbox Review'))}</text>
<text x="36" y="68" font-family="${SANS}" font-size="13" fill="${p.textMuted}">${esc(T('只跟总管或项目管家交代目标，不用自己记会话；任务做完后带着验证材料送到收件箱统一验收', 'Give goals to your Chief or Project Bot; let them handle sessions and bring finished work back to one Inbox'))}</text>
<circle cx="1188" cy="48" r="15" fill="${p.terraTint}" stroke="${p.terra}" stroke-opacity="0.35" />
<circle cx="1188" cy="48" r="4.8" fill="${p.terra}" />
<line x1="36" y1="84" x2="1204" y2="84" stroke="${p.divider}" stroke-width="1" />

<!-- Stage headers -->
${pill(34, 102, 252, 24, p.blueTint, p.blueText, T('1 · 任务来源', '1 · INCOMING WORK'))}
${pill(322, 102, 282, 24, p.plumTint, p.plumText, T('2 · 分级路由与上下文搬运', '2 · TIERED ROUTING & CONTEXT'))}
${pill(640, 102, 264, 24, p.greenTint, p.greenText, T('3 · 各台电脑上的 Work Agents', '3 · WORK AGENTS ON YOUR MACHINES'))}
${pill(940, 102, 266, 24, p.terraTint, p.terraText, T('4 · 集中验收与文档沉淀', '4 · INBOX REVIEW & VAULT'))}

<!-- COL 1: Inputs -->
<rect x="34" y="140" width="252" height="148" rx="12" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
<rect x="34" y="156" width="3.5" height="22" rx="1.75" fill="${p.blue}" />
<text x="50" y="172" font-family="${SANS}" font-size="14" font-weight="600" fill="${p.text}">${esc(T('外部信息源（7×24）', 'External Sources (24/7)'))}</text>
${bulletList(52, 198, 22, zh
  ? ['邮件 · 飞书 · 微信 · Slack · 日历', '按完整对话切片，过滤群聊噪音', '日程/待办入库，需求自动路由']
  : ['Email · Feishu · WeChat · Slack', 'Grouped by thread, noise filtered', 'Events filed; work routed to projects'], p.blue, p.textBody, fs)}

<rect x="34" y="308" width="252" height="148" rx="12" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
<rect x="34" y="324" width="3.5" height="22" rx="1.75" fill="${p.terra}" />
<text x="50" y="340" font-family="${SANS}" font-size="14" font-weight="600" fill="${p.text}">${esc(T('你的直接对话', 'Your Direct Message'))}</text>
${bulletList(52, 366, 22, zh
  ? ['日常琐事与跨项目 → 找总管', '集中项目推进 → 只找项目管家', '说清目标即可，不用翻找旧窗口']
  : ['Daily & cross-project → ask Chief', 'Focused project → ask Project Bot', 'State the goal; skip tracking tabs'], p.terra, p.textBody, fs)}

<!-- Arrows Col 1 -> Col 2 -->
<path d="M 286 214 L 316 214" stroke="${p.arrow}" stroke-width="1.8" fill="none" marker-end="url(#arrow)" />
<path d="M 286 382 L 316 382" stroke="${p.terra}" stroke-width="1.8" fill="none" marker-end="url(#arrowTerra)" />

<!-- COL 2: Chief + Project Bot -->
<rect x="322" y="140" width="282" height="316" rx="14" fill="${p.zoneBg}" stroke="${p.plum}" stroke-opacity="0.45" stroke-width="1.2" />

<rect x="336" y="154" width="254" height="104" rx="10" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
${topAccentBar(336, 154, 254, p.terra, 10)}
<text x="352" y="179" font-family="${SANS}" font-size="14" font-weight="600" fill="${p.text}">${esc(T('总管 Anywhere（Chief）', 'Chief (Anywhere)'))}</text>
${bulletList(354, 202, 21, zh
  ? ['统筹日常事务、日程与跨项目协作', '属于托管项目的事自动转给项目管家']
  : ['Handles daily life & cross-project tasks', 'Routes managed-project work downward'], p.terra, p.textBody, fs)}

<!-- Internal downward routing arrow -->
<line x1="463" y1="258" x2="463" y2="288" stroke="${p.plum}" stroke-width="1.8" marker-end="url(#arrowPlum)" />
${pill(400, 262, 126, 18, p.plumTint, p.plumText, T('按项目自动分流', 'Project dispatch'), { mono: false, fontSize: 10 })}

<rect x="336" y="294" width="254" height="148" rx="10" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
${topAccentBar(336, 294, 254, p.plum, 10)}
<text x="352" y="319" font-family="${SANS}" font-size="14" font-weight="600" fill="${p.text}">${esc(T('项目管家（Project Bot）', 'Project Bot (per project)'))}</text>
${bulletList(354, 342, 21, zh
  ? ['绑定项目文档、代码目录与默认 Agent', '派单前先检索历史会话，优先续聊', '新开会话自动搬运已改文件与结论', '旁路只读询进度，不打断正在干的活']
  : ['Bound to project docs, repo & agent', 'Searches past sessions; resumes first', 'Carries touched files & notes forward', 'Side-asks status without interrupting'], p.plum, p.textBody, fs)}

<!-- Arrow Col 2 -> Col 3 -->
<path d="M 604 298 L 634 298" stroke="${p.plum}" stroke-width="1.8" fill="none" marker-end="url(#arrowPlum)" />

<!-- COL 3: Work Agents on Desktop Clients -->
<rect x="640" y="140" width="264" height="316" rx="14" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
${topAccentBar(640, 140, 264, p.green, 14)}
<text x="656" y="168" font-family="${SANS}" font-size="14" font-weight="600" fill="${p.text}">${esc(T('已实测接入的 Work Agents', 'Tested Work Agents'))}</text>
<text x="656" y="186" font-family="${SANS}" font-size="11.2" fill="${p.textMuted}">${esc(T('经各电脑客户端与 SSH 中继执行', 'Via desktop clients & SSH relays'))}</text>

${agentChips}

<rect x="656" y="322" width="232" height="32" rx="8" fill="${p.zoneBg}" stroke="${p.divider}" stroke-dasharray="3 3" />
<text x="772" y="342" text-anchor="middle" font-family="${SANS}" font-size="10.6" fill="${p.textMuted}">${esc(T('+ 其他 ACP Agent（理论兼容，未逐一实测）', '+ Other ACP agents (untested individually)'))}</text>

${bulletList(658, 379, 21, zh
  ? ['保留原生斜杠命令、模型与思考档位', '会话内附文件树、Diff、终端与浏览器', '每步操作留下设备回执与审计记录']
  : ['Native slash commands, models & modes', 'Files, Git diff, terminal & browser view', 'Device receipts & per-agent guardrails'], p.green, p.textBody, fs - 0.2)}

<!-- Arrow Col 3 -> Col 4 -->
<path d="M 904 232 L 934 232" stroke="${p.terra}" stroke-width="1.8" fill="none" marker-end="url(#arrowTerra)" />

<!-- COL 4: Inbox Acceptance + Synced Markdown Vault -->
<rect x="940" y="140" width="266" height="190" rx="12" fill="${p.cardBg}" stroke="${p.terra}" stroke-width="1.4" filter="url(#cardShadow)" />
${topAccentBar(940, 140, 266, p.terra, 12)}
<text x="956" y="167" font-family="${SANS}" font-size="14" font-weight="600" fill="${p.text}">${esc(T('收件箱集中验收', 'Centralized Inbox Review'))}</text>
${bulletList(958, 192, 22, zh
  ? ['禁止 Agent 私自勾掉你的待办', '打包 HTML 报告、截图、文件送审', '电脑与手机原地预览、原卡提修改', '点击「通过」后待办自动勾选完成']
  : ['Agents cannot tick off your to-dos', 'Bundles HTML reports, images & files', 'Preview inline; reply on the same card', 'Click Approve → to-do completes'], p.terra, p.textBody, fs)}
<rect x="954" y="284" width="238" height="32" rx="8" fill="${p.terraTint}" />
<text x="1073" y="304" text-anchor="middle" font-family="${SANS}" font-size="11.2" font-weight="600" fill="${p.terraText}">${esc(T('✓ 通过后自动同步文档与待办', '✓ Approve → updates docs & to-dos'))}</text>

<!-- Down arrow Acceptance -> Vault -->
<line x1="1073" y1="330" x2="1073" y2="354" stroke="${p.green}" stroke-width="1.8" marker-end="url(#arrowGreen)" />

<rect x="940" y="360" width="266" height="96" rx="12" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
<rect x="940" y="376" width="3.5" height="20" rx="1.75" fill="${p.green}" />
<text x="956" y="391" font-family="${SANS}" font-size="13.5" font-weight="600" fill="${p.text}">${esc(T('多端同步 Markdown 文档库', 'Synced Markdown Vault'))}</text>
${bulletList(958, 415, 20, zh
  ? ['纯文本 Markdown + 图片 + HTML', '五层校验、AGENTS.md 护栏、一键撤销']
  : ['Plain Markdown + images + HTML', '5-layer validation, AGENTS.md & Undo'], p.green, p.textBody, fs - 0.1)}

<!-- Bottom feedback loop: Vault -> Chief / Project Bot -->
<path d="M 1073 456 L 1073 522 Q 1073 536 1059 536 L 477 536 Q 463 536 463 522 L 463 462" stroke="${p.arrow}" stroke-width="1.5" stroke-dasharray="5 4" fill="none" marker-end="url(#arrow)" />
<rect x="${bottomPillX}" y="523" width="${bottomPillW}" height="26" rx="13" fill="${p.pillBg}" stroke="${p.pillBorder}" />
<text x="${bottomPillX + bottomPillW / 2}" y="540" text-anchor="middle" font-family="${SANS}" font-size="11.2" fill="${p.textBody}">${esc(T('沉淀的项目文档与结论，自动成为下一轮对话的上下文', 'Saved project docs & outcomes feed the next turn automatically'))}</text>
</svg>`
}

// ============================================================================
// Diagram 2: Updated Architecture — Clear Server (7x24) + Clients (1200 x 900)
// ============================================================================
function buildArchitectureSvg(lang, theme) {
  const p = PALETTES[theme]
  const zh = lang === 'zh'
  const T = (z, e) => (zh ? z : e)

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
${svgDefs(p)}
<rect width="1200" height="900" rx="18" fill="${p.bg}" stroke="${p.outerBorder}" stroke-width="1" />

<!-- Title -->
<text x="40" y="46" font-family="${SANS}" font-size="21" font-weight="600" fill="${p.text}">${esc(T('AnywhereAI 架构：7×24 服务端 + 多端客户端', 'AnywhereAI Architecture: 24/7 Server + Multi-Device Clients'))}</text>
<text x="40" y="70" font-family="${SANS}" font-size="13" fill="${p.textMuted}">${esc(T('服务端负责常驻运行总管、信源监控与文档同步；客户端负责用户交互界面与接入各电脑上的 Work Agents', 'Server runs Chief, source monitors & Vault sync 24/7; clients provide the UI and connect local work agents on each machine'))}</text>
<circle cx="1146" cy="48" r="15" fill="${p.terraTint}" stroke="${p.terra}" stroke-opacity="0.35" />
<circle cx="1146" cy="48" r="4.8" fill="${p.terra}" />
<line x1="40" y1="86" x2="1160" y2="86" stroke="${p.divider}" stroke-width="1" />

<!-- TIER 1: Sources -->
<rect x="36" y="102" width="1128" height="148" rx="14" fill="${p.zoneBg}" stroke="${p.zoneBorder}" />
${pill(52, 114, zh ? 170 : 178, 22, p.blueTint, p.blueText, T('LAYER 1 · 外部信息源', 'LAYER 1 · EXTERNAL SOURCES'))}
<text x="${zh ? 236 : 244}" y="130" font-family="${SANS}" font-size="13.5" font-weight="600" fill="${p.text}">${esc(T('只看你选定的渠道，按完整对话切片过滤噪音', 'Watches only selected channels; groups conversations before extracting'))}</text>

<rect x="52" y="146" width="352" height="90" rx="10" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
<rect x="52" y="160" width="3.5" height="18" rx="1.75" fill="${p.blue}" />
<text x="66" y="173" font-family="${SANS}" font-size="13.2" font-weight="600" fill="${p.text}">${esc(T('云端 7×24 连接器', 'Cloud 24/7 Connectors'))}</text>
<text x="66" y="196" font-family="${SANS}" font-size="11.8" fill="${p.textBody}">${esc(T('Gmail / Outlook（只读 OAuth）· 通用 IMAP', 'Gmail / Outlook (read-only OAuth) · IMAP'))}</text>
<text x="66" y="216" font-family="${SANS}" font-size="11.8" fill="${p.textBody}">${esc(T('飞书 / Lark · Slack · Discord · Telegram · 微信', 'Feishu / Lark · Slack · Discord · Telegram · WeChat'))}</text>

<rect x="424" y="146" width="352" height="90" rx="10" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
<rect x="424" y="160" width="3.5" height="18" rx="1.75" fill="${p.green}" />
<text x="438" y="173" font-family="${SANS}" font-size="13.2" font-weight="600" fill="${p.text}">${esc(T('本地桥接与日历同步', 'Local Bridges & Calendar Sync'))}</text>
<text x="438" y="196" font-family="${SANS}" font-size="11.8" fill="${p.textBody}">${esc(T('微信 WeFlow 本机桥接（仅回环 127.0.0.1）', 'Local WeChat WeFlow bridge (127.0.0.1 only)'))}</text>
<text x="438" y="216" font-family="${SANS}" font-size="11.8" fill="${p.textBody}">${esc(T('飞书 / CalDAV / ICS 日历双向同步 · Webhook', 'Feishu / CalDAV / ICS two-way sync · Webhooks'))}</text>

<rect x="796" y="146" width="352" height="90" rx="10" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
<rect x="796" y="160" width="3.5" height="18" rx="1.75" fill="${p.terra}" />
<text x="810" y="173" font-family="${SANS}" font-size="13.2" font-weight="600" fill="${p.text}">${esc(T('主动对话与快捷速记', 'Direct Chat & Quick Capture'))}</text>
<text x="810" y="196" font-family="${SANS}" font-size="11.8" fill="${p.textBody}">${esc(T('全局速记快捷键（⌘⇧Space）与语音输入', 'Global Quick Capture (⌘⇧Space) & voice input'))}</text>
<text x="810" y="216" font-family="${SANS}" font-size="11.8" fill="${p.textBody}">${esc(T('和总管或项目管家直接发文字、图片与文件', 'Send goals, images & files to Chief or Project Bots'))}</text>

<!-- Connector 1 -> 2 -->
<line x1="600" y1="250" x2="600" y2="288" stroke="${p.terra}" stroke-width="1.8" marker-end="url(#arrowTerra)" />
<rect x="372" y="257" width="456" height="22" rx="11" fill="${p.pillBg}" stroke="${p.pillBorder}" />
<text x="600" y="272" text-anchor="middle" font-family="${SANS}" font-size="11.3" fill="${p.textBody}">${esc(T('服务端强制范围过滤 · 10 分钟静默 / 50 条对话切窗 · 过滤闲聊与注入', 'Server-enforced scope filter · 10-min quiet / 50-msg windowing · noise filtering'))}</text>

<!-- TIER 2: 24/7 Server -->
<rect x="36" y="294" width="1128" height="232" rx="14" fill="${p.zoneBg}" stroke="${p.terra}" stroke-opacity="0.55" stroke-width="1.4" />
${pill(52, 306, zh ? 278 : 292, 22, p.terraTint, p.terraText, T('LAYER 2 · 服务端（推荐 7×24 Linux 服务器）', 'LAYER 2 · SERVER (RECOMMENDED 24/7 LINUX)'))}
<text x="${zh ? 344 : 358}" y="322" font-family="${SANS}" font-size="12.5" fill="${p.textMuted}">${esc(T('合上笔记本照常在线 · 桌面安装包也内置本地服务端方便单机试用', 'Runs while your laptop sleeps · Desktop app also bundles a local server for quick trials'))}</text>

<!-- Server Left: Core -->
<rect x="52" y="340" width="510" height="170" rx="11" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
${topAccentBar(52, 340, 510, p.terra, 11)}
<text x="70" y="366" font-family="${SANS}" font-size="14.5" font-weight="600" fill="${p.text}">${esc(T('平台中枢 Core（@anywhereai/core）', 'Hub Core (@anywhereai/core)'))}</text>
<text x="70" y="384" font-family="${MONO}" font-size="11.2" fill="${p.terraText}">TypeScript · Fastify · Embedded Postgres + pgvector</text>
${bulletList(74, 408, 22, zh
  ? ['Markdown 文档库（支持图片 & HTML）· 五层校验 commit() 与一键撤销',
     '收件箱统一验收卡（HTML / 截图预览 + 原卡多轮回复）与待办联动',
     '会话时间线与 SSE 断线续传 · 推送通知 · AES-256-GCM 凭据加密',
     '统一 MCP 服务器注册表 · 按 Agent × 设备细粒度权限与审计']
  : ['Synced Markdown Vault (+ images & HTML) · 5-layer commit() & Undo',
     'Centralized Inbox Acceptance Cards (HTML/image preview & replies)',
     'Persistent session timeline, SSE resume, Push & AES-256-GCM secrets',
     'Unified MCP registry · per-(Agent, Device) permissions & audit log'], p.terra, p.textBody, 11.8)}

<!-- MCP + SSE link -->
<line x1="564" y1="425" x2="634" y2="425" stroke="${p.plum}" stroke-width="1.8" marker-start="url(#arrowPlum)" marker-end="url(#arrowPlum)" />
${pill(567, 399, 64, 19, p.plumTint, p.plumText, 'MCP+SSE', { fontSize: 9.8 })}

<!-- Server Right: Server Agents -->
<rect x="638" y="340" width="510" height="170" rx="11" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
${topAccentBar(638, 340, 510, p.plum, 11)}
<text x="656" y="366" font-family="${SANS}" font-size="14.5" font-weight="600" fill="${p.text}">${esc(T('服务端常驻 Agent 团队（@anywhereai/agents）', 'Always-On Server Agents (@anywhereai/agents)'))}</text>
<text x="656" y="384" font-family="${SANS}" font-size="11.8" fill="${p.plumText}">${esc(T('总管 Anywhere · 项目管家 · 只读监控员 · 定期报告员', 'Chief Anywhere · Project Bots · Read-Only Monitor · Reporter'))}</text>
${bulletList(660, 408, 22, zh
  ? ['总管 Anywhere：统筹日常工作与生活、跨项目调度与全局记忆',
     '项目管家（Project Bots）：绑定项目文档与目录，自动续聊与搬运上下文',
     '监控员 Bot：四层硬只读隔离，从信息源提取待办、日程与可执行任务',
     '定期报告员与定时唤醒：早晚简报、周复盘与验收卡状态同步']
  : ['Chief Anywhere: manages daily work, life & cross-project coordination',
     'Project Bots: per-project routing, session lookup & context carry',
     'Monitor Bot: 4-layer read-only isolation for extraction & triage',
     'Reporter & Watchers: morning/weekly digests & proactive wakeups'], p.plum, p.textBody, 11.8)}

<!-- Connectors Tier 2 <-> Tier 3 -->
<line x1="412" y1="530" x2="412" y2="574" stroke="${p.green}" stroke-width="1.8" marker-start="url(#arrowGreen)" marker-end="url(#arrowGreen)" />
<rect x="132" y="541" width="560" height="22" rx="11" fill="${p.pillBg}" stroke="${p.pillBorder}" />
<text x="412" y="556" text-anchor="middle" font-family="${SANS}" font-size="11.2" fill="${p.textBody}">${esc(T('客户端主动出站加密 WSS（无需公网入站端口 · 按 Agent × 设备控权）', 'Outbound authenticated WSS (no inbound ports · per-agent permissions)'))}</text>

<line x1="974" y1="530" x2="974" y2="574" stroke="${p.terra}" stroke-width="1.8" marker-start="url(#arrowTerra)" marker-end="url(#arrowTerra)" />
<rect x="802" y="541" width="344" height="22" rx="11" fill="${p.pillBg}" stroke="${p.pillBorder}" />
<text x="974" y="556" text-anchor="middle" font-family="${SANS}" font-size="11.2" fill="${p.textBody}">${esc(T('自动 HTTPS（公网 IP / 域名 / Tailscale）与推送', 'Auto HTTPS (public IP / domain / Tailscale) & push'))}</text>

<!-- TIER 3: Clients (Desktop Left + Mobile Right) -->
<rect x="36" y="580" width="1128" height="276" rx="14" fill="${p.zoneBg}" stroke="${p.zoneBorder}" />
${pill(52, 592, zh ? 236 : 254, 22, p.greenTint, p.greenText, T('LAYER 3 · 客户端（前端 + 本机接入）', 'LAYER 3 · CLIENTS (UI + AGENT HOSTS)'))}
<text x="${zh ? 302 : 320}" y="608" font-family="${SANS}" font-size="13" font-weight="600" fill="${p.text}">${esc(T('把需要干活的每台电脑与随身手机，都连到同一台服务端', 'Connect every computer that runs agents—plus your phone—to the same Server'))}</text>

<!-- Desktop Client (Left, 728px wide, split cleanly into 2 roles) -->
<rect x="52" y="624" width="728" height="216" rx="11" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
${topAccentBar(52, 624, 728, p.green, 11)}
<text x="70" y="650" font-family="${SANS}" font-size="14.5" font-weight="600" fill="${p.text}">${esc(T('桌面客户端（macOS · Windows · Linux，可装多台电脑）', 'Desktop Client (macOS · Windows · Linux, install on every machine)'))}</text>
<text x="70" y="668" font-family="${SANS}" font-size="11.8" fill="${p.greenText}">${esc(T('双重职责：既是用户交互前端，也是把本机 Work Agents 接入服务端的执行节点', 'Two roles in one app: your desktop UI + the local node connecting this machine’s Work Agents'))}</text>

<!-- Sub-card A: UI Frontend -->
<rect x="70" y="682" width="336" height="142" rx="9" fill="${p.zoneBg}" stroke="${p.divider}" />
<text x="86" y="704" font-family="${SANS}" font-size="12.8" font-weight="600" fill="${p.text}">${esc(T('① 用户交互前端', '1. User Interface'))}</text>
${bulletList(88, 728, 22, zh
  ? ['今日工作台、统一日历与多端对话',
     '收件箱验收：HTML 报告与图片原地预览',
     'LiveDoc Markdown 编辑器与双链大纲',
     '菜单栏快查弹窗、全局快捷键与桌宠']
  : ['Today workbench, calendar & unified chat',
     'Inbox review: inline HTML & image preview',
     'LiveDoc Markdown editor, wikilinks & outline',
     'Menu bar popover, global shortcut & desktop pet'], p.blue, p.textBody, 11.4)}

<!-- Sub-card B: Local Work Agent Node -->
<rect x="422" y="682" width="342" height="142" rx="9" fill="${p.zoneBg}" stroke="${p.divider}" />
<text x="438" y="704" font-family="${SANS}" font-size="12.8" font-weight="600" fill="${p.text}">${esc(T('② 本机 Work Agent 接入节点', '2. Local Work Agent Node'))}</text>
${bulletList(440, 728, 22, zh
  ? ['实测接入：Claude Code · Codex · Cursor',
     '以及 Antigravity · DSH · CodeBuddy',
     '其他 ACP 协议 Agent 理论兼容（未逐一实测）',
     '自带文件树、Git Diff、终端与 SSH 远端中继']
  : ['Tested: Claude Code · OpenAI Codex · Cursor',
     'Antigravity · DeepSeek Harness (DSH) · CodeBuddy',
     'Other ACP CLI agents compatible in theory (untested)',
     'File tree, Git diff, real terminal & SSH relay'], p.green, p.textBody, 11.4)}

<!-- Mobile Client (Right, 352px wide) -->
<rect x="796" y="624" width="352" height="216" rx="11" fill="${p.cardBg}" stroke="${p.cardBorder}" filter="url(#cardShadow)" />
${topAccentBar(796, 624, 352, p.terra, 11)}
<text x="814" y="650" font-family="${SANS}" font-size="14.5" font-weight="600" fill="${p.text}">${esc(T('手机客户端（iOS · Android）', 'Mobile Client (iOS · Android)'))}</text>
<text x="814" y="668" font-family="${SANS}" font-size="11.8" fill="${p.terraText}">${esc(T('正式打包安装 · 扫码配对同一台服务端', 'Native apps · pair to your Server via QR code'))}</text>
${bulletList(818, 696, 25, zh
  ? ['桌面小组件：随时看收件箱、日程与待办',
     '收件箱直接预览验收报告与截图，点一下通过',
     '推送审批：出门在外批准远程电脑上的耗时操作',
     '随时给总管或项目管家发消息、语音速记',
     '随身查阅与编辑同步过来的 Markdown 笔记']
  : ['Home-screen widgets: Inbox, Schedule & To-dos',
     'Preview HTML/image deliverables & approve on mobile',
     'Push notifications for blocking remote approvals',
     'Chat with Chief / Project Bots & voice capture',
     'Read & edit your synced Markdown vault anywhere'], p.terra, p.textBody, 11.6)}

<!-- Footer line -->
<text x="600" y="882" text-anchor="middle" font-family="${SANS}" font-size="11.8" fill="${p.textMuted}">${esc(T('开源自托管 · 纯文本 Markdown 为唯一事实来源 · 模型、Agent 与服务器全部由你自己掌控', 'Open-source & self-hosted · Plain Markdown source of truth · Bring your own models, agents, and server'))}</text>
</svg>`
}

const files = [
  ['flow-routing-acceptance-zh-light.svg', buildRoutingAcceptanceSvg('zh', 'light')],
  ['flow-routing-acceptance-zh-dark.svg', buildRoutingAcceptanceSvg('zh', 'dark')],
  ['flow-routing-acceptance-en-light.svg', buildRoutingAcceptanceSvg('en', 'light')],
  ['flow-routing-acceptance-en-dark.svg', buildRoutingAcceptanceSvg('en', 'dark')],
  ['architecture-zh-light.svg', buildArchitectureSvg('zh', 'light')],
  ['architecture-zh-dark.svg', buildArchitectureSvg('zh', 'dark')],
  ['architecture-light.svg', buildArchitectureSvg('en', 'light')],
  ['architecture-dark.svg', buildArchitectureSvg('en', 'dark')],
]

for (const [name, svg] of files) {
  const dest = path.join(OUT_DIR, name)
  fs.writeFileSync(dest, svg, 'utf8')
  console.log('wrote', dest, svg.length, 'bytes')
}
