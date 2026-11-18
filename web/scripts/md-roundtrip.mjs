// Self-check for the Markdown-native todo / calendar modules (src/lib/mdTodos.ts, mdEvents.ts, data/seedMd.ts).
// Run:  node scripts/md-roundtrip.mjs      (Node ≥ 22.18 strips TypeScript types natively; the modules use explicit .ts imports)
import assert from 'node:assert/strict'
import { parseTodos, serializeTodo, applyTodoPatch, appendTodo, removeTodo, validateTodos } from '../src/lib/mdTodos.ts'
import { parseEvents, serializeEvent, applyEventPatch, appendEvent, removeEvent, validateEvents, eventDocPath, newCalendarDoc } from '../src/lib/mdEvents.ts'
import { seedMarkdown } from '../src/data/seedMd.ts'
import { buildMock } from '../src/data/mock.ts'
import { journalPathOf, weekPathOf, monthPathOf, shardOf, isoWeek, parseShardPath, legacyJournalRedirect, redirectPath, newJournalDoc } from '../src/lib/shard.ts'
import { shapeTree, defaultOpenPaths, orderFromBody, pathIssues } from '../src/lib/docTree.ts'

let n = 0
const t = (name, fn) => { try { fn(); n++; console.log('✓', name) } catch (e) { console.log('✗', name, '\n ', e.message.split('\n').slice(0, 12).join('\n  ')); process.exitCode = 1 } }
const norm = (x) => JSON.parse(JSON.stringify({ ...x, doc: undefined }))
const normTodo = (x) => { const o = norm(x); if (o.state === 'open') delete o.state; if (!o.state && o.done) o.state = 'done'; return o }
const lines = (s) => s.split('\n')
const diffLines = (a, b) => lines(a).map((l, i) => (l === lines(b)[i] ? null : i)).filter((i) => i !== null)

// ---- 1. the real demo docs (pages/docs/data.ts, bundled with esbuild because it imports extension-less modules) ----
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const tmp = mkdtempSync(join(tmpdir(), 'md-rt-'))
execFileSync(new URL('../node_modules/.bin/esbuild', import.meta.url).pathname, [new URL('../src/pages/docs/data.ts', import.meta.url).pathname, '--bundle', '--format=esm', '--platform=node', `--outfile=${tmp}/data.mjs`, '--log-level=error'])
const { BODIES } = await import(`${tmp}/data.mjs`)
const flatDocs = (ns) => ns.flatMap((n) => [n, ...(n.children ? flatDocs(n.children) : [])])
for (const lang of ['zh', 'en']) {
  const bodies = BODIES[lang], mock = buildMock(lang)
  const titles = Object.fromEntries(flatDocs(mock.docs).filter((d) => d.type === 'project').map((d) => [d.path, d.title]))
  t(`[${lang}] demo docs parse back to the mock todos (ids, bindings, launch, notes, no duplicates)`, () => {
    const got = Object.entries(bodies).flatMap(([p, md]) => parseTodos(p, md, { defaultProject: titles[p] }))
    const extra = got.filter((x) => !mock.todos.some((m) => m.id === x.id))
    // the only additional todos are finished checklist items the journals already contained (human-written lines, derived ids)
    assert.ok(extra.length > 0 && extra.every((x) => x.done && x.id.startsWith('md_') && x.doc.path.startsWith('journal/')), JSON.stringify(extra))
    assert.deepEqual(got.filter((x) => mock.todos.some((m) => m.id === x.id)).map(normTodo).sort((a, b) => a.id.localeCompare(b.id)), mock.todos.map(normTodo).sort((a, b) => a.id.localeCompare(b.id)))
    assert.equal(new Set(got.map((x) => x.id)).size, got.length)
  })
  t(`[${lang}] demo calendar doc parses back to the mock events`, () => {
    const got = Object.entries(bodies).flatMap(([p, md]) => parseEvents(p, md))
    assert.deepEqual(got.map(norm).sort((a, b) => a.id.localeCompare(b.id)), mock.events.map(norm).sort((a, b) => a.id.localeCompare(b.id)))
    assert.ok(bodies['calendar/2026-11'].startsWith('---\ntype: calendar'))
  })
  t(`[${lang}] demo docs have no todo/event validation errors`, () => {
    for (const [p, md] of Object.entries(bodies)) assert.deepEqual([...validateTodos(md), ...validateEvents(md, p.startsWith('calendar/'))], [], p)
  })
  t(`[${lang}] per-todo / per-event serialize → parse is lossless`, () => {
    for (const todo of mock.todos) assert.deepEqual(normTodo(parseTodos('d', serializeTodo(todo))[0]), normTodo(todo))
    for (const ev of mock.events) assert.deepEqual(norm(parseEvents('calendar/2026-11', serializeEvent(ev))[0]), norm(ev))
  })
  t(`[${lang}] every todo of the demo can be patched (toggle, launch fields) without touching other lines`, () => {
    for (const todo of mock.todos) {
      const path = Object.keys(bodies).find((p) => parseTodos(p, bodies[p], { defaultProject: titles[p] }).some((x) => x.id === todo.id))
      const next = applyTodoPatch(bodies[path], todo.id, { done: !todo.done, state: todo.done ? 'ready' : 'done' }, { docPath: path, defaultProject: titles[path] })
      assert.equal(diffLines(bodies[path], next).length, 1, todo.id)
    }
  })
}

// ---- 2. todo patching ----
const DOC = [
  '---', 'type: project', 'created: 2026-10-02', '---', '# P', '', '## 待办',
  '- [ ] 补交叉实验 @due(2026-11-20) @prio(high) <!-- todo:t1 state=running sessions=se_cc1 active=se_cc1 task=tk_2 custom=keepme -->',
  '  * [ ]   weird   spacing @prio(low)  and unknown text <!-- agent:提取员@20m -->',
  '- [x] 已完成 <!-- todo:t2 -->', '',
  '```', '- [ ] inside a fence is not a todo', '```', '## 近期日志', '- 一行笔记', '',
].join('\n')
t('parse: ids, tags, state from comment, plain line gets derived id, fences skipped', () => {
  const ts = parseTodos('projects/x', DOC)
  assert.equal(ts.length, 3)
  assert.deepEqual([ts[0].id, ts[0].state, ts[0].due, ts[0].priority, ts[0].sessionIds, ts[0].activeSessionId, ts[0].taskId, ts[0].doc], ['t1', 'running', '2026-11-20', 'high', ['se_cc1'], 'se_cc1', 'tk_2', { path: 'projects/x', line: 8 }])
  assert.ok(ts[1].id.startsWith('md_') && ts[1].by === 'agent' && ts[1].priority === 'low' && ts[1].text === 'weird spacing and unknown text')
  assert.equal(ts[2].done, true); assert.equal(ts[2].state, 'done')
})
t('no-op patch returns the same string; unknown id returns it too', () => {
  assert.equal(applyTodoPatch(DOC, 't1', {}), DOC)
  assert.equal(applyTodoPatch(DOC, 't1', { due: '2026-11-20' }), DOC)
  assert.equal(applyTodoPatch(DOC, 'nope', { done: true }), DOC)
})
t('patch changes only its own line and keeps unknown meta keys', () => {
  const next = applyTodoPatch(DOC, 't1', { done: true, state: 'done' })
  assert.deepEqual(diffLines(DOC, next), [7])
  assert.equal(lines(next)[7], '- [x] 补交叉实验 @due(2026-11-20) @prio(high) <!-- todo:t1 sessions=se_cc1 active=se_cc1 task=tk_2 custom=keepme -->')
  const back = applyTodoPatch(next, 't1', { done: false, state: 'ready' })
  assert.equal(lines(back)[7], '- [ ] 补交叉实验 @due(2026-11-20) @prio(high) <!-- todo:t1 state=ready sessions=se_cc1 active=se_cc1 task=tk_2 custom=keepme -->')
})
t('patch tags in place / clear with undefined / edit text', () => {
  let m = applyTodoPatch(DOC, 't1', { due: '2026-12-01', priority: undefined })
  assert.equal(lines(m)[7], '- [ ] 补交叉实验 @due(2026-12-01) <!-- todo:t1 state=running sessions=se_cc1 active=se_cc1 task=tk_2 custom=keepme -->')
  m = applyTodoPatch(DOC, 't1', { text: '补全量实验' })
  assert.equal(lines(m)[7], '- [ ] 补全量实验 @due(2026-11-20) @prio(high) <!-- todo:t1 state=running sessions=se_cc1 active=se_cc1 task=tk_2 custom=keepme -->')
  assert.deepEqual(diffLines(DOC, m), [7])
})
t('plain line: toggle keeps spacing, marker and (derived) id; text edit freezes the id', () => {
  const id = parseTodos('projects/x', DOC)[1].id
  const m = applyTodoPatch(DOC, id, { done: true }, { docPath: 'projects/x' })
  assert.equal(lines(m)[8], '  * [x]   weird   spacing @prio(low)  and unknown text <!-- agent:提取员@20m -->')
  assert.equal(parseTodos('projects/x', m)[1].id, id)
  const m2 = applyTodoPatch(DOC, id, { text: '改过的文字' }, { docPath: 'projects/x' })
  assert.equal(parseTodos('projects/x', m2)[1].id, id)
  assert.match(lines(m2)[8], /<!-- todo:md_\w+ -->\s*<!-- agent:提取员@20m -->$/)
  const m3 = applyTodoPatch(DOC, id, { state: 'running', activeSessionId: 'se_x', sessionIds: ['se_x'] }, { docPath: 'projects/x' })
  assert.match(lines(m3)[8], /@prio\(low\)  and unknown text <!-- todo:md_\w+ state=running sessions=se_x active=se_x --> {0,1}<!-- agent:提取员@20m -->$/)
})
t('JSON-valued fields survive (spaces, quotes, > and CJK)', () => {
  const todo = { id: 'tj', text: 'a (b) c', done: false, by: 'human', project: 'X)Y', notes: 'say "hi" --> <b> 好', acceptance: ['one two', 'three'], source: { source: 'Chat · A', at: '2026-11-18T09:00:00', quote: 'q → "r"' }, launch: { agentId: 'ag_cc', budget: { minutes: 60 } }, sessionIds: ['se a', 'se_b'] }
  const line = serializeTodo(todo)
  assert.ok(!/-->.*-->/.test(line.replace(/ <!-- todo:.*-->$/, '')), line)
  assert.deepEqual(normTodo(parseTodos('d', line)[0]), normTodo(todo))
})
t('appendTodo: after last task of the section / at end / empty doc / no trailing newline', () => {
  const todo = { id: 'n1', text: '新的', done: false, by: 'human', due: '2026-11-21' }
  const a = appendTodo(DOC, todo)
  assert.equal(lines(a)[10], '- [ ] 新的 @due(2026-11-21) <!-- todo:n1 -->')
  assert.deepEqual(lines(a).filter((_, i) => i !== 10), lines(DOC))
  assert.equal(appendTodo('# x\n', todo), '# x\n- [ ] 新的 @due(2026-11-21) <!-- todo:n1 -->\n')
  assert.equal(appendTodo('# x', todo), '# x\n- [ ] 新的 @due(2026-11-21) <!-- todo:n1 -->\n')
  assert.equal(appendTodo('', todo), '- [ ] 新的 @due(2026-11-21) <!-- todo:n1 -->\n')
  const q = '## 待办\n```query\ntasks\n```\n## 日志\n'
  assert.equal(appendTodo(q, todo), '## 待办\n```query\ntasks\n```\n- [ ] 新的 @due(2026-11-21) <!-- todo:n1 -->\n## 日志\n')
  assert.equal(removeTodo(a, 'n1'), DOC)
})
t('CRLF documents keep their line endings', () => {
  const crlf = DOC.replace(/\n/g, '\r\n')
  const m = applyTodoPatch(crlf, 't1', { done: true })
  assert.ok(lines(m)[7].endsWith('\r') && lines(m)[7].includes('[x]'))
  assert.equal(parseTodos('d', crlf).length, 3)
})
t('todo validator: structured errors with code/line/expected/fix', () => {
  const bad = ['- [ ] a @prio(urgent) <!-- todo:a -->', '- [ ] b <!-- todo:a state=zzz -->', '- [ ] c <!-- todo:c notes="oops -->', '- [ ] d <!-- todo:d junk -->'].join('\n')
  const is = validateTodos(bad)
  assert.deepEqual(is.map((i) => [i.code, i.line]), [['E_TODO_PRIO', 1], ['E_TODO_STATE', 2], ['E_TODO_ID_DUP', 2], ['E_TODO_META', 3], ['E_TODO_META', 4]])
  assert.ok(is.every((i) => i.expected && i.fix))
})

// ---- 3. events ----
const CAL = newCalendarDoc('2026-11', 'Nov', '2026-11-01') + [
  '- 2026-11-20 09:30-10:30 组会 @loc(会议室) @with(张三,李四) @project(论文) <!-- event:e1 status=confirmed by=agent -->',
  '- 2026-11-20 all-day 讨论期截止 <!-- event:e2 status=pending by=human synced=Feishu conflict=e1 -->',
  '- 2026-11-21 23:00-2026-11-22 01:00 夜班',
  '- 2026-11-23..2026-11-25 全天 会议周 <!-- event:e4 status=cancelled by=sync local=1 foo=bar --> <!-- agent:总管@5m -->',
  '', '随手写的一句话。', '',
].join('\n')
t('events: parse all variants (timed, all-day, overnight, multi-day, plain line, 全天)', () => {
  const es = parseEvents('calendar/2026-11', CAL)
  assert.equal(es.length, 4)
  assert.deepEqual(norm(es[0]), { id: 'e1', title: '组会', start: '2026-11-20T09:30:00', end: '2026-11-20T10:30:00', status: 'confirmed', project: '论文', people: ['张三', '李四'], location: '会议室', by: 'agent' })
  assert.deepEqual([es[1].allDay, es[1].start, es[1].end, es[1].status, es[1].syncedTo, es[1].conflictWith], [true, '2026-11-20T00:00:00', '2026-11-20T23:59:00', 'pending', 'Feishu', 'e1'])
  assert.deepEqual([es[2].start, es[2].end, es[2].by, es[2].status, es[2].id.startsWith('md_ev_')], ['2026-11-21T23:00:00', '2026-11-22T01:00:00', 'human', 'confirmed', true])
  assert.deepEqual([es[3].start, es[3].end, es[3].local, es[3].by], ['2026-11-23T00:00:00', '2026-11-25T23:59:00', true, 'sync'])
})
t('events: plain date lines outside calendar docs are ignored unless they carry an event comment', () => {
  assert.equal(parseEvents('journal/2026/11/2026-11-18', '- 2026-11-20 09:30-10:30 x\n- 2026-11-20 09:30-10:30 y <!-- event:z -->\n').length, 1)
})
t('events: patch one line; status / reschedule; unknown keys and agent marker survive', () => {
  assert.equal(applyEventPatch(CAL, 'e1', {}), CAL)
  const a = applyEventPatch(CAL, 'e2', { status: 'confirmed', conflictWith: undefined })
  assert.deepEqual(diffLines(CAL, a).length, 1)
  assert.match(a, /- 2026-11-20 all-day 讨论期截止 <!-- event:e2 status=confirmed by=human synced=Feishu -->/)
  const b = applyEventPatch(CAL, 'e1', { start: '2026-11-20T10:00:00', end: '2026-11-20T11:30:00' })
  assert.match(b, /- 2026-11-20 10:00-11:30 组会 @loc\(会议室\) @with\(张三,李四\) @project\(论文\) <!-- event:e1 status=confirmed by=agent -->/)
  const c = applyEventPatch(CAL, 'e4', { status: 'confirmed' })
  assert.match(c, /status=confirmed by=sync local=1 foo=bar --> <!-- agent:总管@5m -->$/m)
  const d = applyEventPatch(CAL, 'e1', { title: '组会（改）', location: undefined })
  assert.match(d, /- 2026-11-20 09:30-10:30 组会（改） @with\(张三,李四\) @project\(论文\) <!-- event:e1/)
})
t('events: append keeps chronological order, remove restores the doc', () => {
  const ev = { id: 'e9', title: '新会', start: '2026-11-20T12:00:00', end: '2026-11-20T13:00:00', status: 'pending', by: 'agent' }
  const a = appendEvent(CAL, ev, { docPath: 'calendar/2026-11' })
  const ls = lines(a)
  assert.ok(ls.indexOf(serializeEvent(ev)) === lines(CAL).findIndex((l) => l.includes('event:e2')) + 1)
  assert.equal(removeEvent(a, 'e9', { docPath: 'calendar/2026-11' }), CAL)
  const early = { ...ev, id: 'e0', start: '2026-11-01T08:00:00', end: '2026-11-01T09:00:00' }
  const ae = lines(appendEvent(CAL, early, { docPath: 'calendar/2026-11' }))
  assert.ok(ae.findIndex((l) => l.includes('event:e0')) + 1 === ae.findIndex((l) => l.includes('event:e1')))
  const empty = appendEvent(newCalendarDoc('2026-12', 'Dec', '2026-12-01'), { ...ev, start: '2026-12-02T09:00:00', end: '2026-12-02T10:00:00' })
  assert.equal(eventDocPath({ start: '2026-12-02T09:00:00' }), 'calendar/2026-12'); assert.equal(parseEvents('calendar/2026-12', empty).length, 1)
})
t('event validator: format, time order, status, meta, duplicate ids', () => {
  const bad = ['- 2026-11-20 25:00-26:00 a <!-- event:a -->', '- 2026-11-20 10:00-09:00 b <!-- event:b status=maybe -->', '- 2026-13-40 09:00-10:00 c', '- 2026-11-20 sometime d', '- 2026-11-20 all-day e <!-- event:a x -->', '- 普通笔记，不是事件'].join('\n')
  const is = validateEvents(bad, true)
  assert.deepEqual(is.map((i) => [i.code, i.line]), [['E_EVENT_TIME', 1], ['E_EVENT_TIME', 2], ['E_EVENT_STATUS', 2], ['E_DATE_FORMAT', 3], ['E_EVENT_FORMAT', 4], ['E_EVENT_META', 5], ['E_EVENT_ID_DUP', 5]])
  assert.ok(is.every((i) => i.expected && i.fix))
})

// ---- sharding + tree (spec custom-modules §5, §6) ----
t('shard: paths of day / week / month, ISO week edge cases', () => {
  assert.equal(journalPathOf('2026-11-18'), 'journal/2026/11/2026-11-18')
  assert.equal(weekPathOf('2026-11-18'), 'journal/2026/2026-W47'); assert.equal(monthPathOf('2026-11-18'), 'journal/2026/2026-11')
  assert.deepEqual(isoWeek('2027-01-01'), { year: 2026, week: 53 })          // a week belongs to the year of its Thursday
  assert.equal(weekPathOf('2027-01-01'), 'journal/2026/2026-W53'); assert.equal(weekPathOf('2024-12-30'), 'journal/2025/2025-W01')
  assert.equal(shardOf('fitness', '2026-11-18'), 'fitness/2026/11/2026-11-18'); assert.equal(shardOf('ledger', '2026-11-18', 'YYYY', 'food'), 'ledger/2026/food')
})
t('shard: parseShardPath accepts the layout, flags wrong folders / flat legacy, ignores guides', () => {
  assert.equal(parseShardPath('journal/2026/11/2026-11-18').ok, true)
  assert.equal(parseShardPath('journal/2026/10/2026-11-18').ok, false); assert.equal(parseShardPath('journal/2026/10/2026-11-18').expected, 'journal/2026/11/2026-11-18')
  assert.equal(parseShardPath('journal/2026/2026-W47').ok, true); assert.equal(parseShardPath('journal/2026/2026-W60').ok, false); assert.equal(parseShardPath('journal/2026/2026-11').kind, 'month')
  assert.equal(parseShardPath('journal/2026-11-18').legacy, true); assert.equal(parseShardPath('journal/AGENTS.md'), null); assert.equal(parseShardPath('projects/x'), null)
})
t('shard: old flat links redirect to the sharded path; a redirect table wins; other paths pass through', () => {
  assert.equal(legacyJournalRedirect('journal/2026-11-17'), 'journal/2026/11/2026-11-17'); assert.equal(redirectPath('journal/2026-11-17'), 'journal/2026/11/2026-11-17')
  assert.equal(legacyJournalRedirect('journal/2026/11/2026-11-17'), undefined); assert.equal(redirectPath('projects/paper-a'), 'projects/paper-a')
  assert.equal(redirectPath('journal/2026-11-17', { 'journal/2026-11-17': 'journal/archive/x' }), 'journal/archive/x')
  assert.match(newJournalDoc('2026-11-20', 'en'), /^---\ntype: daily\ncreated: 2026-11-20\n---\n# 2026-11-20 Friday\n\n## Focus/)
})
t('tree: journal groups by year → month (newest first, virtual nodes), latest year+month open, reviews after months', () => {
  const leaf = (path, type = 'daily') => ({ id: path, title: path.split('/').pop(), path, type, zone: 'open' })
  const docs = [{ id: 'j', title: 'Journal', path: 'journal', type: 'folder', zone: 'open', children: [leaf('journal/AGENTS.md', 'guide'),
    leaf('journal/2026/11/2026-11-17'), leaf('journal/2026/11/2026-11-18'), leaf('journal/2026/10/2026-10-30'), leaf('journal/2026/2026-W47', 'review-week'), leaf('journal/2026/2026-11', 'review-month'), leaf('journal/2025/12/2025-12-31'),
    leaf('journal/2026-11-16')] }]
  const out = shapeTree(docs, 'zh'), j = out[0]
  assert.equal(j.guide, 'journal/AGENTS.md')
  const kids = j.children.map((c) => c.path)
  assert.deepEqual(kids, ['journal/AGENTS.md', 'journal/2026', 'journal/2025'])
  const y26 = j.children[1]; assert.equal(y26.virtual, true); assert.equal(y26.id, 'v:journal/2026')
  assert.deepEqual(y26.children.map((c) => c.path), ['journal/2026/11', 'journal/2026/10', 'journal/2026/2026-W47', 'journal/2026/2026-11'])
  assert.equal(y26.children[0].title, '11月'); assert.deepEqual(y26.children[0].children.map((c) => c.title), ['2026-11-18', '2026-11-17', '2026-11-16'])
  assert.deepEqual(defaultOpenPaths(out), ['journal/2026', 'journal/2026/11'])
  assert.deepEqual(shapeTree(out, 'zh'), out)                                   // idempotent
})
t('tree: x.md owns x/ (children nested under the parent), order then natural order, folders without owner stay folders', () => {
  const n = (path, type = 'note', extra = {}) => ({ id: path, title: path, path, type, zone: 'open', ...extra })
  const docs = [{ id: 'p', title: 'P', path: 'projects', type: 'folder', zone: 'open', children: [n('projects/b10', 'project'), n('projects/b2', 'project'), n('projects/a', 'project'), n('projects/a/log'), n('projects/a/log/day1'), n('projects/z', 'project', { order: 1 }), { id: 'f', title: 'F', path: 'projects/misc', type: 'folder', zone: 'open', children: [n('projects/misc/index'), n('projects/misc/q')] }] }]
  const p = shapeTree(docs, 'en', { orderOf: (path) => (path === 'projects/b2' ? 0 : undefined) })[0]
  assert.deepEqual(p.children.map((c) => c.path), ['projects/b2', 'projects/z', 'projects/a', 'projects/b10', 'projects/misc'])   // order 0,1 first; then natural a < b10 < misc
  const a = p.children.find((c) => c.path === 'projects/a'); assert.deepEqual(a.children.map((c) => c.path), ['projects/a/log']); assert.deepEqual(a.children[0].children.map((c) => c.path), ['projects/a/log/day1'])
  assert.equal(p.children.find((c) => c.path === 'projects/misc').landing, 'projects/misc/index')
  assert.equal(orderFromBody('---\ntype: note\norder: 5\n---\n'), 5); assert.equal(orderFromBody('# x'), undefined)
})
t('tree: depth limits (§5.2)', () => {
  assert.deepEqual(pathIssues('a/b/c/d/e/f/g/h'), []); assert.deepEqual(pathIssues('a/b/c/d/e/f/g/h/i'), ['E_TREE_DEPTH'])
  assert.deepEqual(pathIssues('a/b/c/d/e', new Set(['a', 'a/b', 'a/b/c', 'a/b/c/d'])), ['E_TREE_OWNER_DEPTH']); assert.deepEqual(pathIssues('a/b', new Set(['a'])), [])
})
t('demo vault: no flat journal path remains; BODIES/tree/seed agree on the sharded paths; old flat link still resolves', () => {
  for (const lang of ['zh', 'en']) {
    const paths = Object.keys(BODIES[lang]).filter((p) => p.startsWith('journal/') && !p.endsWith('AGENTS.md'))
    assert.ok(paths.length >= 2 && paths.every((p) => parseShardPath(p)?.ok), paths.join())
    const tree = flatDocs(buildMock(lang).docs).map((d) => d.path)
    for (const p of paths) assert.ok(tree.includes(p), p)
    assert.ok(BODIES[lang]['projects/paper-a'].includes('[[journal/2026/11/2026-11-17|'))
    assert.ok(BODIES[lang][redirectPath('journal/2026-11-17')])
  }
})

console.log(`\n${n} checks passed${process.exitCode ? ' — with failures' : ''}`)
