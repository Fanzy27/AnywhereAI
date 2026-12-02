// Unit tests for chat readability helpers (wikilink conversion, notice mapping, hub event labels).
import assert from 'node:assert/strict'
import {
  docPathFromHref,
  encodeInternalMarkdownLinks,
  friendlyNoticeKey,
  hubEventLabelKey,
  linkifyDocRefs,
  normalizeDocTarget,
  splitPlainTextTokens,
  stripWikilinksForPreview,
  workerSessionFromHref,
} from '../src/features/chat/wikilinks.ts'
import { stripPreviewText } from '../src/features/chat/sessionPreview.ts'

// 1. [[path|title]] and [[path]] become clickable #/docs/ links
assert.equal(
  linkifyDocRefs('已把这件事记进 [[inbox/tasks|待办清单]]，详情看 [[projects/alpha]]。'),
  '已把这件事记进 [待办清单](#/docs/inbox/tasks)，详情看 [alpha](#/docs/projects/alpha)。',
)

// 2. Strips trailing .md except AGENTS.md
assert.equal(linkifyDocRefs('见 [[notes/idea.md|灵感]] 和 [[projects/AGENTS.md|项目规范]]'), '见 [灵感](#/docs/notes/idea) 和 [项目规范](#/docs/projects/AGENTS.md)')

// 3. Never touches fenced code blocks or inline code spans
const withCode = '请看 [[inbox/tasks|待办]]，但 `[[inbox/tasks|不替换]]` 以及：\n```md\n[[projects/alpha|代码块里不动]]\n```\n结束。'
assert.equal(
  linkifyDocRefs(withCode),
  '请看 [待办](#/docs/inbox/tasks)，但 `[[inbox/tasks|不替换]]` 以及：\n```md\n[[projects/alpha|代码块里不动]]\n```\n结束。',
)

// 4. Rejects unsafe traversal or protocol targets
assert.equal(linkifyDocRefs('[[../etc/passwd|bad]] [[https://evil.com|x]]'), '[[../etc/passwd|bad]] [[https://evil.com|x]]')

// 5. Round-trip href parsing including Chinese paths
const linked = linkifyDocRefs('打开 [[notes/会议纪要|会议纪要]]')
const href = linked.match(/\(([^)]+)\)/)?.[1] ?? null
assert.equal(docPathFromHref(href), 'notes/会议纪要')
assert.equal(docPathFromHref('https://example.com'), undefined)

// 6. Friendly notice codes & hub event labels
assert.equal(friendlyNoticeKey('E_DSH_DOC_VALIDATION'), 'cx.notice.docValidation')
assert.equal(friendlyNoticeKey('E_DSH_VAULT_SYNC'), 'cx.notice.vaultSync')
assert.equal(friendlyNoticeKey(undefined, 'Vault 同步失败（E_NETWORK）'), 'cx.notice.vaultSync')
assert.equal(friendlyNoticeKey('E_UNKNOWN'), undefined)
assert.equal(hubEventLabelKey('morning_brief'), 'cx.hub.type.morning_brief')
assert.equal(hubEventLabelKey('monthly_review'), 'cx.hub.type.monthly_review')
assert.equal(hubEventLabelKey('report_handoff'), 'cx.hub.type.report_handoff')
assert.equal(hubEventLabelKey('todo_due'), 'cx.hub.type.todo_due')
assert.equal(hubEventLabelKey('custom_unknown'), undefined)

// 7. Worker floating-modal chip links ([[worker:<sessionId>|label]]) & code-span safety
const workerMsg = '日报已写入 [[journal/2026/11/2026-11-30|今日日记]]。[[worker:ses_report_20261130|查看本次日报工作过程]]，但 `[[worker:ses_code|不替换]]` 保持原样。'
assert.equal(
  linkifyDocRefs(workerMsg),
  '日报已写入 [今日日记](#/docs/journal/2026/11/2026-11-30)。[查看本次日报工作过程](#/worker-session/ses_report_20261130)，但 `[[worker:ses_code|不替换]]` 保持原样。',
)
assert.equal(workerSessionFromHref('#/worker-session/ses_report_20261130'), 'ses_report_20261130')
assert.equal(workerSessionFromHref('#/docs/inbox/tasks'), undefined)
assert.equal(linkifyDocRefs('[[worker:../bad|x]]'), '[[worker:../bad|x]]')

// 8. Real acceptance-card wikilinks, #section fragments, and MarkdownText-safe internal URI encoding
const rlLink = linkifyDocRefs('已整理到 [[projects/data-efficient-rl/algorithm-directions|算法方向清单]] 与 [[projects/data-efficient-rl/algorithm-directions#对比|对比表]]。')
assert.equal(
  rlLink,
  '已整理到 [算法方向清单](#/docs/projects/data-efficient-rl/algorithm-directions) 与 [对比表](#/docs/projects/data-efficient-rl/algorithm-directions)。',
)
const encoded = encodeInternalMarkdownLinks(rlLink)
assert.equal(
  encoded,
  '已整理到 [算法方向清单](aa-doc:projects/data-efficient-rl/algorithm-directions) 与 [对比表](aa-doc:projects/data-efficient-rl/algorithm-directions)。',
)
assert.equal(docPathFromHref('aa-doc:projects/data-efficient-rl/algorithm-directions'), 'projects/data-efficient-rl/algorithm-directions')
assert.equal(docPathFromHref('aa-doc:notes/%E4%BC%9A%E8%AE%AE%E7%BA%AA%E8%A6%81'), 'notes/会议纪要')
assert.equal(docPathFromHref('aa-doc:reports/chart.html'), 'reports/chart.html')
assert.equal(workerSessionFromHref('aa-worker:ses_report_20261130'), 'ses_report_20261130')
assert.equal(
  encodeInternalMarkdownLinks(linkifyDocRefs('[[worker:ses_daily_20261202|查看本次日报工作过程]] 与 [[worker：ses_alt_01]]')),
  '[查看本次日报工作过程](aa-worker:ses_daily_20261202) 与 [查看工作过程](aa-worker:ses_alt_01)',
)
assert.equal(
  encodeInternalMarkdownLinks('直接看 [查看过程](worker:ses_direct_01) 即可'),
  '直接看 [查看过程](aa-worker:ses_direct_01) 即可',
)
// Code spans and fences stay untouched by encodeInternalMarkdownLinks
const withCodeHref = '看 [清单](#/docs/a/b) 但 `[清单](#/docs/a/b)` 与\n```md\n[清单](#/docs/a/b)\n```'
assert.equal(
  encodeInternalMarkdownLinks(withCodeHref),
  '看 [清单](aa-doc:a/b) 但 `[清单](#/docs/a/b)` 与\n```md\n[清单](#/docs/a/b)\n```',
)

// 9. Exact cross-project sample & plain-text tokenizer (UserMsg / OptimisticBubble / HubRow / Acceptance user reply)
const crossProjectSample = '记好了，报告已整理成一份独立文档：[[projects/internal-action-rl/reference-trajectory-engineering|参考轨迹工程]]。'
assert.equal(
  encodeInternalMarkdownLinks(linkifyDocRefs(crossProjectSample)),
  '记好了，报告已整理成一份独立文档：[参考轨迹工程](aa-doc:projects/internal-action-rl/reference-trajectory-engineering)。',
)
assert.deepEqual(splitPlainTextTokens(crossProjectSample), [
  { kind: 'text', value: '记好了，报告已整理成一份独立文档：' },
  {
    kind: 'doc',
    path: 'projects/internal-action-rl/reference-trajectory-engineering',
    href: 'aa-doc:projects/internal-action-rl/reference-trajectory-engineering',
    label: '参考轨迹工程',
  },
  { kind: 'text', value: '。' },
])

// Mixed URL + cross-project doc + worker link + inline code span in plain-text messages
const mixedPlain = '详见 https://example.com/a 和 [[projects/internal-action-rl/reference-trajectory-engineering|参考轨迹工程]] 及 [[worker:ses_daily_20261202|查看过程]]，但 `[[projects/a|保留原样]]` 不转换。'
assert.deepEqual(splitPlainTextTokens(mixedPlain), [
  { kind: 'text', value: '详见 ' },
  { kind: 'url', href: 'https://example.com/a', label: 'https://example.com/a' },
  { kind: 'text', value: ' 和 ' },
  {
    kind: 'doc',
    path: 'projects/internal-action-rl/reference-trajectory-engineering',
    href: 'aa-doc:projects/internal-action-rl/reference-trajectory-engineering',
    label: '参考轨迹工程',
  },
  { kind: 'text', value: ' 及 ' },
  {
    kind: 'worker',
    sessionId: 'ses_daily_20261202',
    href: 'aa-worker:ses_daily_20261202',
    label: '查看过程',
  },
  { kind: 'text', value: '，但 `[[projects/a|保留原样]]` 不转换。' },
])

// 10. Full-width pipe `｜`, table-escaped pipe `\|`, leading `./`, and preview stripping
assert.equal(
  encodeInternalMarkdownLinks(linkifyDocRefs('[[projects/internal-action-rl/reference-trajectory-engineering｜参考轨迹工程]]')),
  '[参考轨迹工程](aa-doc:projects/internal-action-rl/reference-trajectory-engineering)',
)
assert.equal(
  encodeInternalMarkdownLinks(linkifyDocRefs('| 文档 | [[projects/internal-action-rl/reference-trajectory-engineering\\|参考轨迹工程]] |')),
  '| 文档 | [参考轨迹工程](aa-doc:projects/internal-action-rl/reference-trajectory-engineering) |',
)
assert.equal(
  normalizeDocTarget('./projects/internal-action-rl/reference-trajectory-engineering.md#总结'),
  'projects/internal-action-rl/reference-trajectory-engineering',
)
assert.equal(
  stripWikilinksForPreview(crossProjectSample),
  '记好了，报告已整理成一份独立文档：参考轨迹工程。',
)
assert.equal(
  stripPreviewText(crossProjectSample),
  '记好了，报告已整理成一份独立文档：参考轨迹工程。',
)

console.log('PASS chat-readability helpers (all assertions passed)')
