import test from 'node:test'
import assert from 'node:assert/strict'
import * as root from '@anywhereai/docs'
import {
  DEFAULT_PACK, PACKS, PACK_IDS, RESET_SCOPES,
  packById, packDocs, diffAgainstPack, lineDelta, resetPlan, needsConfirm, applyResetPlan, packList, normalizePackId, ensurePackNodes,
} from '@anywhereai/docs/presets'
import { validate, parseWorkbench, WIDGET_IDS, HOME_LIMITS } from '@anywhereai/docs'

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
  assert.ok(WIDGET_IDS.includes('weekly_digest'))
  for (const pack of PACKS) {
    for (const lang of ['zh', 'en'] as const) {
      const wb = parseWorkbench(pack.home[lang])
      assert.deepEqual(wb.errors.map((e) => `${e.code}@${e.line}`), [], `${pack.id}/${lang} workbench`)
      assert.ok(wb.layout.main.length > 0)
      assert.ok(wb.layout.main.length + wb.layout.side.length <= HOME_LIMITS.cards, `${pack.id}/${lang} cards <= ${HOME_LIMITS.cards}`)
      const sideWidgets = wb.layout.side.flatMap((c) => c.blocks).filter((b) => b.kind === 'widget').map((b) => b.id)
      assert.ok(sideWidgets.includes('weekly_digest'), `${pack.id}/${lang} side includes weekly_digest`)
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
