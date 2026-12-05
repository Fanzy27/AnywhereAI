import test from 'node:test'
import assert from 'node:assert/strict'
import * as root from '@anywhereai/docs'
import {
  DEFAULT_PACK, PACKS, PACK_IDS, RESET_SCOPES,
  packById, packDocs, diffAgainstPack, lineDelta, resetPlan, mergeMissingNav, needsConfirm, applyResetPlan, packList, normalizePackId, ensurePackNodes,
} from '@anywhereai/docs/presets'
import { validate, parseWorkbench, parseNav, WIDGET_IDS, HOME_LIMITS } from '@anywhereai/docs'

const fresh = (packId: string, lang: 'zh' | 'en' = 'zh') =>
  Object.fromEntries(packDocs(packId, lang).map((d) => [d.path, d.body]))

const USER_DOCS: Record<string, string> = {
  'projects/mine': '---\ntype: note\ncreated: 2026-11-01\n---\n# mine\n',
  'journal/2026-11-30': 'user diary',
}

test('root and ./presets exports agree', () => {
  assert.equal(root.PACKS, PACKS)
  assert.equal(root.packList, packList)
  assert.equal(root.diffAgainstPack, diffAgainstPack)
  assert.equal(root.resetPlan, resetPlan)
  assert.equal(PACKS.length, 4)
  assert.ok(PACK_IDS.includes(DEFAULT_PACK))
})

test('every pack (zh + en) passes workbench & document validation', () => {
  for (const pack of PACKS) {
    for (const lang of ['zh', 'en'] as const) {
      const wb = parseWorkbench(pack.home[lang])
      assert.deepEqual(wb.errors.map((e) => `${e.code}@${e.line}`), [], `${pack.id}/${lang} workbench`)
      assert.ok(wb.layout.main.length > 0)
      assert.ok(wb.layout.main.length + wb.layout.side.length <= HOME_LIMITS.cards, `${pack.id}/${lang} cards <= ${HOME_LIMITS.cards}`)
      const allWidgets = [...wb.layout.main, ...wb.layout.side].flatMap((c) => c.blocks).filter((b) => b.kind === 'widget').map((b) => b.id)
      assert.equal(allWidgets.includes('weekly_digest'), false, `${pack.id}/${lang} excludes weekly_digest`)
      assert.equal(allWidgets.includes('agents'), false, `${pack.id}/${lang} excludes agents`)
      for (const c of [...wb.layout.main, ...wb.layout.side]) {
        for (const b of c.blocks) {
          if (b.kind === 'widget') assert.ok((WIDGET_IDS as readonly string[]).includes(b.id), b.id)
        }
      }
      for (const d of packDocs(pack.id, lang)) {
        const issues = validate(d.body)
        assert.deepEqual(issues.map((i) => `${i.code}@${i.line}`), [], `${pack.id}/${lang}: ${d.path}`)
      }
    }
  }
})

test('diffAgainstPack & resetPlan scopes, starter preservation, applyResetPlan & undo', () => {
  const docs: Record<string, string | undefined> = { ...fresh('researcher'), ...USER_DOCS }
  assert.ok(diffAgainstPack('researcher', docs).every((e) => e.status === 'same'))

  docs['system/home'] = 'x'
  docs['knowledge/reading-list'] = 'my own reading list'
  delete docs['projects/first-paper/log']

  const diff = Object.fromEntries(diffAgainstPack('researcher', docs).map((e) => [e.path, e.status]))
  assert.equal(diff['system/home'], 'modified')
  assert.equal(diff['knowledge/reading-list'], 'modified')
  assert.equal(diff['projects/first-paper/log'], 'missing')
  assert.equal('projects/mine' in diff, false)

  const plan = resetPlan('researcher', 'all-pack-docs', docs)
  assert.deepEqual(plan.writes.map((w) => w.path).sort(), ['projects/first-paper/log', 'system/home'])
  assert.deepEqual(plan.keptStarter, ['knowledge/reading-list'])
  assert.equal(needsConfirm(plan), true)

  const overwrite = resetPlan('researcher', 'all-pack-docs', docs, 'zh', { overwriteStarter: true })
  assert.ok(overwrite.writes.some((w) => w.path === 'knowledge/reading-list'))

  for (const sc of RESET_SCOPES) {
    assert.equal(resetPlan('general', sc, { ...fresh('general'), ...USER_DOCS }).writes.length, 0)
  }

  const store: Record<string, string | undefined> = { ...USER_DOCS, 'system/home': 'old home' }
  const before: Record<string, string | undefined> = { ...store }
  const p2 = resetPlan('student', 'all-pack-docs', store)
  const undo = applyResetPlan(p2, store, (path, body) => {
    if (body === undefined) delete store[path]
    else store[path] = body
  })
  assert.ok(undo !== null)
  assert.equal(store['system/home'], packById('student')?.home.zh)
  assert.ok(diffAgainstPack('student', store).every((e) => e.status === 'same'))
  undo!()
  assert.deepEqual(store, before)
  assert.equal(applyResetPlan(resetPlan('student', 'home', fresh('student')), {}, () => undefined), null)
})

test('lineDelta, packList, normalizePackId, ensurePackNodes', () => {
  const delta = lineDelta('a\nb', 'a\nc\nd')
  assert.deepEqual(delta, { added: 2, removed: 1 })
  const list = packList('zh', 'developer')
  assert.equal(list.length, 4)
  assert.deepEqual(list.filter((x) => x.current).map((x) => x.id), ['developer'])
  assert.equal(normalizePackId('unknown'), 'general')
  assert.equal(normalizePackId('researcher'), 'researcher')

  const tree = [{ id: 'd_k', title: 'Knowledge', path: 'knowledge', type: 'folder', zone: 'open' as const, children: [] }]
  assert.equal(ensurePackNodes(tree, ['projects/mine'], 'en'), tree)
  const out = ensurePackNodes(tree, ['knowledge/AGENTS.md', 'knowledge/reading-list'], 'en')
  assert.equal(out.find((n) => n.path === 'knowledge')?.children?.length, 2)
})

test('every pack includes life/ category and scope="missing" non-destructively backfills existing vaults', () => {
  for (const pack of PACKS) {
    for (const lang of ['zh', 'en'] as const) {
      const docs = packDocs(pack.id, lang)
      for (const reqPath of ['life/AGENTS.md', 'life/overview', 'life/health', 'life/routines']) {
        const hit = docs.find((d) => d.path === reqPath)
        assert.ok(hit, `${pack.id}/${lang} should include ${reqPath}`)
        assert.equal(/^\s*- \[[ xX]\]/m.test(hit!.body), false, `${pack.id}/${lang} ${reqPath} must not contain real todo lines`)
      }
      const nav = parseNav(pack.nav![lang])
      assert.ok(nav.mounted.some((m) => m.kind === 'entry' && m.entry.dir === 'life'), `${pack.id}/${lang} mounts life`)
    }
  }

  // Simulate an existing library created before `life/` was added, with custom home/nav/guides and real journal + projects.
  const existing: Record<string, string | undefined> = { ...fresh('researcher', 'zh'), ...USER_DOCS }
  delete existing['life/AGENTS.md']
  delete existing['life/overview']
  delete existing['life/health']
  delete existing['life/routines']
  delete existing['journal/2026/11/2026-11-18']
  delete existing['projects/first-paper']
  delete existing['projects/first-paper/index']
  delete existing['projects/first-paper/log']
  delete existing['projects/first-paper/decisions']
  existing['journal/2026/11/2026-11-29'] = '---\ntype: daily\ncreated: 2026-11-29\n---\n# 2026-11-29\n\n## 今日重点\n- real\n\n## 记录\nreal\n'
  existing['system/home'] = `${existing['system/home']}\n<!-- user customized -->`
  existing['AGENTS.md'] = `${existing['AGENTS.md']}\n<!-- user rule -->`
  existing['system/nav'] = [
    '---', 'type: nav', 'created: 2026-11-18', '---', '# 导航', '',
    '## core',
    '- inbox {order: 10}',
    '- journal {order: 20}',
    '- calendar {order: 30}',
    '- projects {order: 40}',
    '- people {order: 60}', '',
    '## mounted',
    '- knowledge {label: 知识库, label_en: Knowledge, icon: book-open, order: 50, area: knowledge}',
    '- books {label: 读书, icon: book-open, order: 120, area: knowledge}',
  ].join('\n')

  const plan = resetPlan('researcher', 'missing', existing, 'zh')
  assert.deepEqual(
    plan.writes.map((w) => w.path).sort(),
    ['life/AGENTS.md', 'life/health', 'life/overview', 'life/routines', 'system/nav'],
  )
  // Does not overwrite customized home, AGENTS.md, user docs, or inject stale sample journal/projects.
  assert.ok(!plan.writes.some((w) => w.path === 'system/home' || w.path === 'AGENTS.md' || w.path.startsWith('journal/') || w.path.startsWith('projects/')))
  const navWrite = plan.writes.find((w) => w.path === 'system/nav')!
  assert.ok(navWrite.body.includes('- books {label: "读书", icon: book-open, order: 120, area: knowledge}') || navWrite.body.includes('- books {label: 读书'))
  assert.ok(navWrite.body.includes('- life {'))
  assert.deepEqual(parseNav(navWrite.body).errors, [])
  // Idempotent after merging nav
  assert.equal(mergeMissingNav(navWrite.body, packById('researcher')!.nav!.zh, 'zh'), null)
})
