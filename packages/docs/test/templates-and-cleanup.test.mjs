import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PACKS,
  packDocs,
  newJournalDoc,
  journalPathOf,
  renderProjectTemplateDoc,
  parseTodos,
  parseEvents,
  buildIndex,
  validate,
  matchTemplatePlaceholderTodoLine,
  stripTemplatePlaceholderTodos,
  isTemplatePlaceholderText,
  stripTemplatePlaceholderLines,
} from '../dist/index.js'

test('renderProjectTemplateDoc produces valid project docs with zero placeholder todos or events', () => {
  for (const lang of ['zh', 'en']) {
    const body = renderProjectTemplateDoc('RL Research', '2026-12-02', lang)
    assert.deepEqual(validate(body), [], `${lang} project template must validate cleanly`)
    assert.deepEqual(parseTodos('projects/rl-research', body), [], `${lang} project template must have 0 todos`)
    assert.deepEqual(parseEvents('projects/rl-research', body), [], `${lang} project template must have 0 events`)
    assert.ok(!body.includes('第一项具体任务'), 'must not contain legacy placeholder task')
    assert.ok(body.includes('tasks project=self'), 'keeps live project query block')
  }
})

test('all 4 starter packs across zh/en instantiate zero placeholder todos, zero fake events, and zero broken links', () => {
  for (const pack of PACKS) {
    for (const lang of ['zh', 'en']) {
      const docs = packDocs(pack.id, lang)
      const bodyMap = Object.fromEntries(docs.map((d) => [d.path, d.body]))
      for (const d of docs) {
        assert.deepEqual(validate(d.body), [], `${pack.id}/${lang} ${d.path} validation`)
        assert.deepEqual(parseTodos(d.path, d.body), [], `${pack.id}/${lang} ${d.path} must have 0 todos`)
        assert.deepEqual(parseEvents(d.path, d.body), [], `${pack.id}/${lang} ${d.path} must have 0 events`)
        assert.ok(!d.body.includes('[[]]'), `${pack.id}/${lang} ${d.path} must not contain empty wikilink`)
        assert.ok(!/^\s*[-*+]\s+周一 08:00/m.test(d.body), `${pack.id}/${lang} ${d.path} timetable hint must not be a list item`)
        assert.ok(!/^\s*[-*+]\s+Mon 08:00/m.test(d.body), `${pack.id}/${lang} ${d.path} timetable hint must not be a list item`)
      }
      const idx = buildIndex(
        docs.map((d) => ({ path: d.path })),
        (p) => bodyMap[p],
      )
      assert.deepEqual(idx.todos, [], `${pack.id}/${lang} indexed todos must be empty`)
      assert.deepEqual(idx.events, [], `${pack.id}/${lang} indexed events must be empty`)
    }
  }
})

test('simulating 14 consecutive days of daily notes + project creation produces 0 placeholder todos', () => {
  const bodies = {}
  const docs = []
  for (let day = 1; day <= 14; day++) {
    const iso = `2026-12-${String(day).padStart(2, '0')}`
    const jPath = journalPathOf(iso)
    const jBody = newJournalDoc(iso, day % 2 === 0 ? 'en' : 'zh')
    assert.deepEqual(validate(jBody), [], `${jPath} validates`)
    bodies[jPath] = jBody
    docs.push({ path: jPath, type: 'daily', title: iso })

    if (day % 3 === 0) {
      const pPath = `projects/proj-day-${day}`
      const pBody = renderProjectTemplateDoc(`Project Day ${day}`, iso, day % 2 === 0 ? 'en' : 'zh')
      assert.deepEqual(validate(pBody), [], `${pPath} validates`)
      bodies[pPath] = pBody
      docs.push({ path: pPath, type: 'project', title: `Project Day ${day}` })
    }
  }

  const index = buildIndex(docs, (p) => bodies[p])
  assert.equal(index.todos.length, 0, `expected 0 todos after 14 days, got: ${JSON.stringify(index.todos)}`)
  assert.equal(index.events.length, 0)
})

test('stripTemplatePlaceholderTodos removes only exact legacy placeholders and never touches real todos', () => {
  const projectDoc = [
    '---',
    'type: project',
    'created: 2026-11-30',
    'status: 进行中',
    '---',
    '# Demo Project',
    '',
    '## 目标',
    'Real goal.',
    '',
    '## 下一步',
    '1. Real step',
    '',
    '## 待办',
    '',
    '- [x] 第一项具体任务 @prio(high)',
    '- [ ] 第一项具体任务：真实改写过的标题 @prio(high)',
    '- [ ] 第一项具体任务 [[projects/demo/detail|详情]] @prio(high)',
    '- [ ] 第一项具体任务 @due(2026-12-10) @prio(high)',
    '- [ ] 第一项具体任务 @prio(high) <!-- todo:td_real by=agent -->',
    '- [ ] 第一项具体任务 @prio(high) <!-- todo:td_with_notes notes="用户补充了说明" -->',
    '- [ ] 真实业务任务 @prio(high)',
    '',
    '```query',
    'tasks project=self',
    '```',
    '',
    '## 近期日志',
    '- 2026-11-30：立项。',
    '',
  ].join('\n')

  const res = stripTemplatePlaceholderTodos(projectDoc, 'projects/demo')
  assert.equal(res.removed.length, 1)
  assert.equal(res.removed[0].ruleId, 'project-first-task-zh')
  assert.deepEqual(validate(res.body), [])
  const remaining = parseTodos('projects/demo', res.body)
  assert.equal(remaining.length, 6, 'all 6 real/customized todos must remain intact')
  assert.ok(remaining.some((t) => t.text === '真实业务任务'))
  assert.ok(remaining.some((t) => t.text === '第一项具体任务：真实改写过的标题'))
  assert.ok(remaining.some((t) => t.detailDoc === 'projects/demo/detail'))
  assert.ok(remaining.some((t) => t.due === '2026-12-10'))
  assert.ok(remaining.some((t) => t.by === 'agent'))
  assert.ok(remaining.some((t) => t.notes === '用户补充了说明'))

  // Daily placeholder (zh & en) + person placeholder
  const dailyDoc = '---\ntype: daily\ncreated: 2026-11-24\n---\n\n# 2026-11-24 星期二\n\n## 今日重点\n\n- [x] 今天最重要的一件事\n\n## 记录\n\n- 真实记录\n'
  const dailyRes = stripTemplatePlaceholderTodos(dailyDoc, 'journal/2026/11/2026-11-24')
  assert.equal(dailyRes.removed.length, 1)
  assert.equal(dailyRes.removed[0].ruleId, 'daily-important-thing-zh')
  assert.deepEqual(validate(dailyRes.body), [])
  assert.equal(parseTodos('journal/2026/11/2026-11-24', dailyRes.body).length, 0)
  assert.ok(dailyRes.body.includes('- 真实记录'))

  assert.ok(matchTemplatePlaceholderTodoLine('- [ ] The one thing that matters today'))
  assert.ok(matchTemplatePlaceholderTodoLine('- [ ] 下次沟通要跟进的事'))
  assert.equal(matchTemplatePlaceholderTodoLine('- [ ] 下次沟通要跟进的事：确认合同'), null)

  // AGENTS.md guides are never modified
  const guideDoc = '---\ntype: guide\ncreated: 2026-11-18\n---\n# Guide\n- [ ] 第一项具体任务 @prio(high)\n'
  const guideRes = stripTemplatePlaceholderTodos(guideDoc, 'projects/AGENTS.md')
  assert.equal(guideRes.removed.length, 0)
  assert.equal(guideRes.body, guideDoc)
})

test('isTemplatePlaceholderText filters unfilled template guidance while keeping real prose', () => {
  assert.equal(isTemplatePlaceholderText('（1–3 句话说明场景、核心问题与成功标准。）'), true)
  assert.equal(isTemplatePlaceholderText('（3 行内写清核心观点或解决什么问题。）'), true)
  assert.equal(isTemplatePlaceholderText('当下最具体的第一步（≤ 3 条）'), true)
  assert.equal(isTemplatePlaceholderText('今天最核心的一件事'), true)
  assert.equal(isTemplatePlaceholderText('今天最重要的一件事'), true)
  assert.equal(isTemplatePlaceholderText('核心难点：'), true)
  assert.equal(isTemplatePlaceholderText('身份 / 关系：'), true)
  assert.equal(isTemplatePlaceholderText('- 在这里列出正在读的论文，一行一篇，可附与哪个课题相关（如 `[[projects/first-paper]]`）。'), true)
  assert.equal(isTemplatePlaceholderText('> 在这里列出正在读的论文，一行一篇，可附与哪个课题相关（如 `[[projects/first-paper]]`）。'), true)
  assert.equal(isTemplatePlaceholderText('> List the papers you are reading now, one per line, optionally linked to a project (e.g. `[[projects/first-paper]]`).'), true)
  assert.equal(isTemplatePlaceholderText('> 构建、测试、部署的命令写在这里，一行一条，附一句用途。'), true)
  assert.equal(isTemplatePlaceholderText('> 按 `- 周一 08:00 课程名 @ 教室` 的格式添加本学期课程，一行一节课。'), true)
  assert.equal(isTemplatePlaceholderText('用成功轨迹的条件对数似然训练 Agent 的内部动作'), false)
  assert.equal(isTemplatePlaceholderText('完成 ICML 2026 投稿定稿'), false)
  assert.equal(isTemplatePlaceholderText('- Attention Is All You Need（[[projects/first-paper]]）'), false)
})

test('stripTemplatePlaceholderLines hides unfilled demo embed hints while preserving real user entries and code fences', () => {
  assert.equal(
    stripTemplatePlaceholderLines('- 在这里列出正在读的论文，一行一篇，可附与哪个课题相关（如 `[[projects/first-paper]]`）。'),
    '',
  )
  assert.equal(
    stripTemplatePlaceholderLines('> 在这里列出正在读的论文，一行一篇，可附与哪个课题相关（如 `[[projects/first-paper]]`）。\n\n'),
    '',
  )
  assert.equal(
    stripTemplatePlaceholderLines([
      '> 在这里列出正在读的论文，一行一篇，可附与哪个课题相关（如 `[[projects/first-paper]]`）。',
      '',
      '- DeepSeek-R1（[[projects/rl]]）',
    ].join('\n')),
    '- DeepSeek-R1（[[projects/rl]]）',
  )
  const fenced = '```bash\n# 构建、测试、部署的命令写在这里\nnpm test\n```'
  assert.equal(stripTemplatePlaceholderLines(fenced), fenced)
})
