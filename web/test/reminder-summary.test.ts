import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatReminderPlainText,
  formatReminderRichText,
  formatReminderSummary,
  serializeSummaryParts,
} from '../src/features/notifications/reminderSummary.ts'

test('formatReminderSummary strips wikilink syntax into readable titles while preserving clickable doc/worker links', () => {
  const res = formatReminderSummary(
    '已更新 [[projects/paper-a|论文实验项目 A]] 与 [[projects/my_doc_v2.md]]，过程见 [[worker:ses_run1|查看执行轨迹]]',
  )
  assert.equal(res.plain, '已更新 论文实验项目 A 与 my_doc_v2，过程见 查看执行轨迹')
  assert.equal(res.plain.includes('[['), false)
  assert.equal(res.plain.includes('|'), false)
  assert.equal(
    res.rich,
    '已更新 [[projects/paper-a|论文实验项目 A]] 与 [[projects/my_doc_v2|my_doc_v2]]，过程见 [[worker:ses_run1|查看执行轨迹]]',
  )

  // Escaped pipe, fullwidth pipe, fragment anchor, bold-wrapped & backtick-wrapped wikilinks
  const variants = formatReminderSummary(
    '**[[projects/paper-a\\|消融表 A]]** / `[[projects/note#sec1｜第一版方案]]` / [[projects/plan|**重点计划**]]',
  )
  assert.equal(variants.plain, '消融表 A / 第一版方案 / 重点计划')
  assert.equal(
    variants.rich,
    '[[projects/paper-a|消融表 A]] / [[projects/note|第一版方案]] / [[projects/plan|重点计划]]',
  )

  // Malformed / unsafe path wikilink degrades to readable title with zero brackets/pipe and no clickable link
  const unsafe = formatReminderSummary('查看 [[../etc/passwd|可读标题]]')
  assert.equal(unsafe.plain, '查看 可读标题')
  assert.equal(unsafe.rich, undefined)
})

test('formatReminderSummary strips Markdown headings, emphasis, links, quotes, lists, and code without mangling prose', () => {
  const raw = [
    '## **每日进展**',
    '> 已核对 ~~旧口径~~ *新口径* 与 __关键指标__，详情见 [飞书表格](https://example.com/a_(1)) 和 ![架构图](https://example.com/pic.png)',
    '- [x] 运行 `eval_v2.py` 脚本',
    '1. 同步 [论文实验项目 A](#/docs/projects/paper-a)',
    '---',
    '算式 2 * 3 = 6 与 4 * 5 = 20 保持完整，**未闭合粗体也被清理',
  ].join('\n')

  const res = formatReminderSummary(raw, 400)
  assert.equal(
    res.plain,
    '每日进展 已核对 旧口径 新口径 与 关键指标，详情见 飞书表格 和 架构图 运行 eval_v2.py 脚本 同步 论文实验项目 A 算式 2 * 3 = 6 与 4 * 5 = 20 保持完整，未闭合粗体也被清理',
  )
  assert.equal(res.plain.includes('##'), false)
  assert.equal(res.plain.includes('**'), false)
  assert.equal(res.plain.includes('~~'), false)
  assert.equal(res.plain.includes('`'), false)
  assert.equal(res.plain.includes(']('), false)
  assert.equal(res.plain.includes('[['), false)
  // Internal `#/docs/...` Markdown link was upgraded to a clickable wikilink in rich text
  assert.ok(res.rich?.includes('[[projects/paper-a|论文实验项目 A]]'))

  // Plain text without links omits `rich`
  const plainOnly = formatReminderSummary('### **普通提醒**：今天 18:00 提交周报')
  assert.equal(plainOnly.plain, '普通提醒：今天 18:00 提交周报')
  assert.equal(plainOnly.rich, undefined)
  assert.equal(formatReminderPlainText('**A**'), 'A')
  assert.equal(formatReminderRichText('**A**'), 'A')
})

test('formatReminderSummary truncates by visible length without chopping wikilinks in half', () => {
  const raw = '前缀文本 [[projects/very/deep/nested/folder/document-name-here|短标题]] 后缀很长很长'
  const res = formatReminderSummary(raw, 10) // '前缀文本 ' (5) + '短标题' (3) + ' 后' (2) = 10 visible chars
  assert.equal(res.plain.length <= 10, true)
  assert.equal(res.plain, '前缀文本 短标题 后')
  assert.equal(res.rich, '前缀文本 [[projects/very/deep/nested/folder/document-name-here|短标题]] 后')
  assert.equal(res.plain.includes('[['), false)
})

test('serializeSummaryParts produces safe inline parts for macOS menu bar rendering', () => {
  const rich = formatReminderRichText('请审阅 [[projects/paper-a|论文实验项目 A]] 与 [[docs/plan|季度计划]]。')
  const parts = serializeSummaryParts(rich)
  assert.deepEqual(parts, [
    { t: '请审阅 ' },
    { t: '论文实验项目 A', h: '#/docs/projects/paper-a' },
    { t: ' 与 ' },
    { t: '季度计划', h: '#/docs/docs/plan' },
    { t: '。' },
  ])
  assert.equal(serializeSummaryParts('纯文本摘要无链接'), undefined)
})
