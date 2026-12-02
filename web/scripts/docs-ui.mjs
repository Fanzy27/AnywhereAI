// Self-check for the docs UI pure parts (frontend-only round): templates, local-doc tree merge, board cards/grouping.
// Run: node scripts/docs-ui.mjs. Bundles TS in memory with esbuild; touches no storage (localStorage shim provided).
import { build } from 'esbuild'
import assert from 'node:assert/strict'

// `userDocs.ts` reads localStorage only in load/save; the pure helpers never touch it.
globalThis.localStorage ??= { getItem: () => null, setItem: () => undefined, removeItem: () => undefined }

const load = async (rel) => {
  const out = await build({ entryPoints: [new URL(rel, import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent', define: { 'import.meta.env': '{}' } })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const TPL = await load('../src/pages/docs/templates.ts')
const DAILY = await load('../src/lib/dailyDoc.ts')
const SETUP = await load('../src/lib/setupDocs.ts')
const PRESETS = await load('../src/lib/presets.ts')
const UD = await load('../src/pages/docs/userDocs.ts')
const BM = await load('../src/pages/docs/boardModel.ts')
const V = await load('../../packages/docs/src/validate.ts')
const MT = await load('../../packages/docs/src/mdTodos.ts')
const ME = await load('../../packages/docs/src/mdEvents.ts')
const MI = await load('../../packages/docs/src/mdIndex.ts')

let n = 0
const ok = async (name, fn) => { await fn(); n++; console.log('✓ ' + name) }

await ok('templates: every template writes valid frontmatter + a type, passes validate(), and instantiates 0 placeholder todos/events', () => {
  const ids = new Set()
  for (const tpl of TPL.DOC_TEMPLATES) {
    assert.ok(!ids.has(tpl.id), 'duplicate template id ' + tpl.id); ids.add(tpl.id)
    const body = tpl.body('测试文档', '2026-11-23')
    if (tpl.type === 'html') {
      assert.ok(body.includes('<!DOCTYPE html>') && body.includes('测试文档'), 'html template renders document')
      continue
    }
    const fm = V.parseFrontmatter(body)
    assert.ok(fm && !('unclosed' in fm), tpl.id + ' has frontmatter')
    assert.equal(fm.fields.type, tpl.type, tpl.id + ' frontmatter type')
    assert.equal(fm.fields.created, '2026-11-23')
    const h1 = body.split('\n').find((line) => line.startsWith('# '))
    assert.ok(h1 !== undefined && h1.includes('测试文档'), tpl.id + ' uses the title in the H1: ' + h1)
    const issues = V.validate(body).filter((i) => i.code !== 'E_FM_GUIDE_UNREAD')
    if (issues.length) console.log('TPL ISSUES', tpl.id, JSON.stringify(issues))
    assert.deepEqual(issues, [], tpl.id + ' template should be structurally valid: ' + JSON.stringify(issues))
    assert.deepEqual(MT.parseTodos(`test/${tpl.id}`, body), [], tpl.id + ' template must not create placeholder todos')
    assert.deepEqual(ME.parseEvents(`test/${tpl.id}`, body), [], tpl.id + ' template must not create placeholder events')
    assert.equal(BM.openTodoCount(body), 0, tpl.id + ' template openTodoCount must be 0')
    assert.ok(!body.includes('第一项具体任务'), tpl.id + ' must not include 第一项具体任务')
    assert.ok(!body.includes('下次沟通要跟进的事'), tpl.id + ' must not include 下次沟通要跟进的事')
    assert.ok(!body.includes('[[]]'), tpl.id + ' must not include empty wikilink [[]]')
    assert.ok(!body.includes('[[projects/]]'), tpl.id + ' must not include broken link [[projects/]]')
  }
  assert.equal(TPL.templateById('project').type, 'project')
  assert.ok(TPL.templateById('project').body('A', '2026-11-23').includes('## 目标'))
  assert.ok(TPL.templateById('paper').body('P', '2026-11-23').includes('## 一句话摘要'))
})

await ok('daily & setup simulation: 7 consecutive days + all starter packs produce 0 placeholder todos/events', () => {
  const bodies = {}
  const docInfos = []
  for (let i = 0; i < 7; i++) {
    const d = new Date(2026, 11, 2 + i)
    const path = DAILY.dailyDocPath(d)
    const body = DAILY.dailyDocBody(d, i % 2 === 0 ? 'zh' : 'en')
    assert.deepEqual(V.validate(body), [], path + ' validates')
    assert.deepEqual(MT.parseTodos(path, body), [], path + ' has 0 todos')
    assert.ok(!body.includes('今天最重要的一件事') && !body.includes('今天最核心的一件事') && !body.includes('Highest-leverage outcome today'))
    bodies[path] = body
    docInfos.push({ path, type: 'daily', title: path })
  }
  for (const pack of PRESETS.PACKS) {
    for (const lang of ['zh', 'en']) {
      for (const doc of SETUP.setupDocuments(pack.id, lang, new Date('2026-12-02T08:00:00Z'), ['project', 'daily', 'note', 'tasks', 'paper', 'person'])) {
        assert.deepEqual(MT.parseTodos(doc.path, doc.body), [], `${pack.id}/${lang} ${doc.path} must have 0 todos`)
        assert.deepEqual(ME.parseEvents(doc.path, doc.body), [], `${pack.id}/${lang} ${doc.path} must have 0 events`)
      }
    }
  }
  const idx = MI.buildIndex(docInfos, (p) => bodies[p])
  assert.deepEqual(idx.todos, [])
  assert.deepEqual(idx.events, [])
})

await ok('local docs: path segments are ASCII, collisions get a suffix, tree merge nests folders', () => {
  assert.equal(UD.pathSegment('Weekly Review'), 'weekly-review')
  assert.equal(UD.pathSegment('每周复盘'), UD.pathSegment('每周复盘')) // stable fallback for CJK
  assert.ok(!UD.pathSegment('每周复盘').includes('每周'))
  const taken = new Set(['notes', 'notes/weekly-review'])
  assert.equal(UD.newDocPath('notes', 'Weekly Review', taken), 'notes/weekly-review-2')
  assert.equal(UD.newDocPath(undefined, 'Inbox', new Set()), 'inbox')
  const nodes = [{ id: 'notes', title: 'Notes', path: 'notes', type: 'folder', zone: 'open', children: [] }]
  const merged = UD.mergeLocalDocs(nodes, [
    { path: 'notes/plan', title: 'Plan', type: 'folder', body: '', createdAt: '2026-11-23T00:00:00Z', parent: 'notes' },
    { path: 'notes/plan/log', title: 'Log', type: 'project', body: '---\ntype: project\n---\n# Log', createdAt: '2026-11-23T00:00:00Z', parent: 'notes/plan' },
    { path: 'journal/2026-11-23', title: 'Today', type: 'daily', body: 'daily body', createdAt: '2026-11-23T00:00:00Z', parent: 'journal' },
  ])
  assert.equal(nodes[0].children.length, 0, 'the input tree is not mutated')
  const notes = merged.nodes.find((n) => n.path === 'notes')
  assert.ok(notes && notes.children.some((c) => c.path === 'notes/plan'))
  const plan = notes.children.find((c) => c.path === 'notes/plan')
  assert.equal(plan.type, 'folder')
  assert.ok(plan.children.some((c) => c.path === 'notes/plan/log'), 'a local folder parent gets its child nested')
  assert.equal(plan.children.find((c) => c.path === 'notes/plan/log').type, 'project')
  const journal = merged.nodes.find((n) => n.path === 'journal')
  assert.ok(journal, 'a missing parent folder is created')
  assert.ok(journal.children.some((c) => c.path === 'journal/2026-11-23'))
  assert.equal(merged.bodies['notes/plan/log'], '---\ntype: project\n---\n# Log')
  assert.equal(merged.bodies['notes/plan'], undefined, 'a folder has no body')
  assert.equal(merged.bodies.folder, undefined)
})

await ok('board: snippets strip markup/frontmatter, open todos are counted, filters and grouping work', () => {
  assert.equal(BM.cardSnippet('---\ntype: note\n---\n# T\n\nHello **world** [[people/alex|Alex]]\n'), 'Hello world Alex')
  assert.equal(BM.openTodoCount('---\ntype: x\n---\n- [ ] a\n- [x] b\n- [ ] c'), 2)
  const fm = (by) => ({ node: { id: by, path: by, title: by, type: by === 'a' ? 'project' : 'note', zone: 'open' }, trail: [{ title: by === 'a' ? 'Projects' : 'Notes' }] })
  const files = [fm('a'), fm('b')]
  const bodies = { a: '---\ntype: project\nstatus: active\n---\n- [ ] task one', b: '---\ntype: note\n---\nplain' }
  const metas = { a: { by: 'agent', ago: 10, agent: 'Anywhere' }, b: { by: 'human', ago: 5000 } }
  const cards = BM.buildBoardCards(files, (f) => bodies[f.node.path] ?? '', (f) => metas[f.node.path])
  assert.equal(cards.length, 2)
  // sealed/system zones are excluded from board cards even when present in files
  const withSealed = [...files, { node: { id: 's', path: 'sealed/secret', title: 'Secret', type: 'note', zone: 'sealed' }, trail: [] }]
  assert.equal(BM.buildBoardCards(withSealed, () => '# Secret', () => ({ by: 'human', ago: 1 })).length, 2)
  assert.equal(cards.find((c) => c.path === 'a').status, 'active')
  assert.equal(cards.find((c) => c.path === 'a').openTodos, 1)
  assert.equal(cards.find((c) => c.path === 'a').folder, 'Projects')
  assert.deepEqual(BM.filterBoardCards(cards, { ...BM.DEFAULT_BOARD_FILTERS, owner: 'agent' }).map((c) => c.path), ['a'])
  assert.deepEqual(BM.filterBoardCards(cards, { ...BM.DEFAULT_BOARD_FILTERS, changedWithinMin: 100 }).map((c) => c.path), ['a'])
  const grouped = BM.groupBoardCards(cards, 'folder')
  assert.deepEqual(grouped.map((g) => g.title), ['Notes', 'Projects'])
  assert.equal(BM.groupBoardCards(cards, 'none')[0].cards.length, 2)
})

console.log(`\n${n} checks passed`)
