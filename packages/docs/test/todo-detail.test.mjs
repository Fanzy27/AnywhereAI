import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyTodoPatch,
  buildIndex,
  extractTodoWikilinks,
  injectDetailWikilink,
  isTodoDetailDoc,
  parseTodoDetailDoc,
  parseTodos,
  serializeTodo,
  serializeTodoDetailDoc,
  todoDetailOwnerDir,
  todoDetailPath,
  validate,
} from '../src/index.ts'

test('extractTodoWikilinks parses detail badges, whole-line wikilinks, and inline reference links cleanly', () => {
  assert.deepEqual(
    extractTodoWikilinks('下周二组会汇报 [[inbox/tasks/2026-12-01-group-meeting|详情]]'),
    { displayText: '下周二组会汇报', detailDoc: 'inbox/tasks/2026-12-01-group-meeting', inlineLinks: [] },
  )
  assert.deepEqual(
    extractTodoWikilinks('[[inbox/tasks/2026-12-01-group-meeting|下周二组会汇报]]'),
    { displayText: '下周二组会汇报', detailDoc: 'inbox/tasks/2026-12-01-group-meeting', inlineLinks: [] },
  )
  assert.deepEqual(
    extractTodoWikilinks('推进 [[projects/rl|数据高效 RL]] 消融实验（[[projects/rl/ablation|详情]]）'),
    { displayText: '推进 数据高效 RL 消融实验', detailDoc: 'projects/rl/ablation', inlineLinks: ['projects/rl'] },
  )
})

test('injectDetailWikilink places [[path|详情]] before @tags and avoids duplicating existing detail links', () => {
  assert.equal(
    injectDetailWikilink('整理实验表格 desktop @due(2026-12-03) @prio(high)', 'inbox/tasks/desktop-a1b2', 'zh'),
    '整理实验表格 desktop [[inbox/tasks/desktop-a1b2|详情]] @due(2026-12-03) @prio(high)',
  )
  assert.equal(
    injectDetailWikilink('整理实验表格 [[inbox/tasks/desktop-a1b2|详情]] @due(2026-12-03)', 'inbox/tasks/desktop-a1b2', 'zh'),
    '整理实验表格 [[inbox/tasks/desktop-a1b2|详情]] @due(2026-12-03)',
  )
  assert.equal(
    injectDetailWikilink('整理实验表格 [[inbox/tasks/desktop-a1b2|详情]] @due(2026-12-03)', undefined, 'zh'),
    '整理实验表格 @due(2026-12-03)',
  )
})

test('companion detail Markdown doc validates cleanly, preserves extra sections on update, and hydrates buildIndex', () => {
  const path = todoDetailPath('inbox/tasks', '整理实验表格 desktop', 'md_abc123')
  assert.match(path, /^inbox\/task-details\/desktop-[a-z0-9]+$/)

  const detailMd = serializeTodoDetailDoc({
    title: '整理实验表格 desktop',
    todoDocPath: 'inbox/tasks',
    due: '2026-12-03',
    priority: 'high',
    notes: '用 results/ 下 3 个数据集的结果。\n别动原始数据。',
    acceptance: ['表格含 3 个数据集', '每列写清单位'],
    links: ['projects/paper-b'],
    created: '2026-11-27',
    lang: 'zh',
  })
  assert.deepEqual(validate(detailMd), [])

  // Add an extra section manually and re-serialize: extra section + created date must survive
  const withLog = `${detailMd}\n## 执行记录\n\n- 已核对第一个数据集\n`
  const updatedMd = serializeTodoDetailDoc({
    title: '整理实验表格 desktop',
    todoDocPath: 'inbox/tasks',
    notes: '更新后的说明',
    acceptance: ['表格含 4 个数据集'],
    links: ['projects/paper-b'],
    existingBody: withLog,
  })
  assert.ok(updatedMd.includes('created: 2026-11-27'))
  assert.ok(updatedMd.includes('## 执行记录'))
  assert.ok(updatedMd.includes('已核对第一个数据集'))
  assert.deepEqual(parseTodoDetailDoc(updatedMd), {
    notes: '更新后的说明',
    acceptance: ['表格含 4 个数据集'],
    links: ['projects/paper-b'],
  })

  // Agent writes pure Markdown todo + detail doc without any todo: machine comment -> buildIndex hydrates notes, acceptance, links
  const tasksMd = [
    '---', 'type: tasks', 'created: 2026-11-27', '---', '# 待办', '', '## 待办',
    `- [ ] 整理实验表格 desktop [[${path}|详情]] @due(2026-12-03) @prio(high) <!-- agent:Anywhere@0m -->`,
    '',
  ].join('\n')
  assert.deepEqual(validate(tasksMd), [])
  const bodies = new Map([['inbox/tasks', tasksMd], [path, updatedMd]])
  const idx = buildIndex([{ path: 'inbox/tasks', type: 'tasks' }, { path, type: 'note' }], (p) => bodies.get(p))
  assert.equal(idx.todos.length, 1) // acceptance bullets in detail doc are NOT indexed as separate todos
  assert.equal(idx.todos[0]?.text, '整理实验表格 desktop')
  assert.equal(idx.todos[0]?.detailDoc, path)
  assert.equal(idx.todos[0]?.notes, '更新后的说明')
  assert.deepEqual(idx.todos[0]?.acceptance, ['表格含 4 个数据集'])
  assert.deepEqual(idx.todos[0]?.links, ['projects/paper-b'])

  // Patching a plain todo line with detailDoc injects [[path|详情]] into the visible line
  const plainTasks = '---\ntype: tasks\ncreated: 2026-11-27\n---\n# 待办\n\n## 待办\n- [ ] 新任务\n'
  const parsedPlain = parseTodos('inbox/tasks', plainTasks)[0]
  assert.ok(parsedPlain)
  const patched = applyTodoPatch(plainTasks, parsedPlain.id, { detailDoc: 'inbox/tasks/todo-1234', priority: 'high' }, { docPath: 'inbox/tasks' })
  assert.ok(patched.includes('- [ ] 新任务 [[inbox/tasks/todo-1234|详情]] @prio(high)'))
  assert.ok(serializeTodo({ id: 't9', text: '测试', done: false, by: 'human', detailDoc: 'inbox/tasks/t9' }).includes('[[inbox/tasks/t9|详情]]'))
})

test('todoDetailOwnerDir & isTodoDetailDoc route detail docs to dedicated subdirs while staying compatible with legacy paths', () => {
  assert.equal(todoDetailOwnerDir('inbox/tasks'), 'inbox/task-details')
  assert.equal(todoDetailOwnerDir('journal/2026/12/2026-12-05'), 'inbox/task-details')
  assert.equal(todoDetailOwnerDir('projects/alpha/index'), 'projects/alpha/tasks')
  assert.equal(todoDetailOwnerDir('projects/alpha'), 'projects/alpha/tasks')
  assert.equal(todoDetailOwnerDir('projects/alpha/log'), 'projects/alpha/tasks')
  assert.equal(todoDetailOwnerDir('projects/alpha/sub/index'), 'projects/alpha/sub/tasks')
  assert.equal(todoDetailOwnerDir('courses/assignments'), 'courses/tasks')

  assert.match(todoDetailPath('projects/alpha/index', 'Benchmark latency', 'td_123456'), /^projects\/alpha\/tasks\/benchmark-latency-/)
  assert.match(todoDetailPath('projects/alpha', 'Benchmark latency', 'td_123456'), /^projects\/alpha\/tasks\/benchmark-latency-/)

  assert.equal(isTodoDetailDoc({ path: 'inbox/task-details/flight-123', type: 'note' }), true)
  assert.equal(isTodoDetailDoc({ path: 'inbox/tasks/flight-123', type: 'note' }), true)
  assert.equal(isTodoDetailDoc({ path: 'projects/alpha/tasks/fix-bug', type: 'note' }), true)
  assert.equal(isTodoDetailDoc({ path: 'projects/alpha/sub/tasks/fix-bug', type: 'note' }), true)
  assert.equal(isTodoDetailDoc({ path: 'projects/alpha/todo-legacy', type: 'note' }), true)
  assert.equal(isTodoDetailDoc({ path: 'projects/alpha/index', type: 'project' }), false)
  assert.equal(isTodoDetailDoc({ path: 'projects/alpha/docs/spec', type: 'note' }), false)
  assert.equal(isTodoDetailDoc({ path: 'projects/alpha/tasks/AGENTS', type: 'guide' }), false)
})
