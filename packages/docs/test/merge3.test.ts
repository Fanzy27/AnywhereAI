import { test } from 'node:test'
import assert from 'node:assert/strict'
import { merge3 } from '../src/merge3.ts'

const BASE_PROJECT = [
  '---',
  'type: project',
  'created: 2026-12-01',
  '---',
  '# AnywhereAI',
  '',
  '## 现状',
  '正在排查文档并发写入问题。',
  '',
  '## 待办',
  '- [ ] 既有任务 <!-- todo:td_base by=agent -->',
  '',
  '## 近期日志',
  '- 2026-12-01 初始化记录',
  '',
].join('\n')

test('merge3 merges disjoint edits in different sections without losing either side', () => {
  const fileEdit = BASE_PROJECT.replace('正在排查文档并发写入问题。', '已完成初步定位并补充日志。')
  const toolAppend = BASE_PROJECT.replace(
    '- [ ] 既有任务 <!-- todo:td_base by=agent -->',
    '- [ ] 既有任务 <!-- todo:td_base by=agent -->\n- [ ] 新增待办 A [[projects/anywhereai/todo-tdauo9qy|详情]] <!-- todo:td_auo9qy by=agent -->',
  )
  const merged = merge3(BASE_PROJECT, fileEdit, toolAppend, { mergePureInsertions: true })
  assert.ok(merged !== null)
  assert.ok(merged.includes('已完成初步定位并补充日志。'))
  assert.ok(merged.includes('todo:td_auo9qy'))
  assert.ok(merged.includes('todo:td_base'))
})

test('merge3 with mergePureInsertions preserves concurrent appends at the same todo boundary', () => {
  const fileAppend = BASE_PROJECT.replace(
    '- [ ] 既有任务 <!-- todo:td_base by=agent -->',
    '- [ ] 既有任务 <!-- todo:td_base by=agent -->\n- [ ] 文件工具补充的待办',
  )
  const toolAppend = BASE_PROJECT.replace(
    '- [ ] 既有任务 <!-- todo:td_base by=agent -->',
    '- [ ] 既有任务 <!-- todo:td_base by=agent -->\n- [ ] 工具追加的待办 [[projects/anywhereai/todo-tdmmes27|详情]] <!-- todo:td_mmes27 by=agent -->',
  )
  assert.equal(merge3(BASE_PROJECT, fileAppend, toolAppend), null, 'strict mode flags same-line insertion')
  const merged = merge3(BASE_PROJECT, fileAppend, toolAppend, { mergePureInsertions: true })
  assert.ok(merged !== null)
  assert.ok(merged.includes('todo:td_mmes27'))
  assert.ok(merged.includes('- [ ] 文件工具补充的待办'))
  assert.ok(merged.indexOf('todo:td_mmes27') < merged.indexOf('文件工具补充的待办'))
})

test('merge3 keeps section-local appended item before a concurrently appended heading at EOF', () => {
  const base = '---\ntype: project\n---\n# P\n\n## 待办\n- [ ] t0\n'
  const mineHeading = base + '\n## 风险\n- 风险项\n'
  const theirsTodo = base + '- [ ] t1 <!-- todo:td_1 by=agent -->\n'
  const merged = merge3(base, mineHeading, theirsTodo, { mergePureInsertions: true })
  assert.ok(merged !== null)
  assert.ok(merged.indexOf('td_1') < merged.indexOf('## 风险'), 'todo stays under ## 待办 before new heading')
})

test('merge3 returns null on true overlapping edits to the same line', () => {
  const mine = BASE_PROJECT.replace('正在排查文档并发写入问题。', '版本 A')
  const theirs = BASE_PROJECT.replace('正在排查文档并发写入问题。', '版本 B')
  assert.equal(merge3(BASE_PROJECT, mine, theirs, { mergePureInsertions: true }), null)
})

test('merge3 handles identical convergent edits cleanly without duplication', () => {
  const same = BASE_PROJECT.replace('正在排查文档并发写入问题。', '一致修改')
  assert.equal(merge3(BASE_PROJECT, same, same, { mergePureInsertions: true }), same)
})
