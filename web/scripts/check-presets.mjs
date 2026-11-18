// Validates the starter packs (src/presets) and the reset logic (src/lib/presets.ts). Run: node scripts/check-presets.mjs
//  - every pack, zh + en: home doc passes the workbench validator and uses only known widgets; every document passes the document validator;
//    tree <-> docs consistent; dir guides are type guide; shared guides + pack variants validate; the root guide points at /restore-pack
//  - reset logic: diff / plan / apply / undo; scopes; never touches user docs, never deletes; starter docs are not clobbered by default
//  - restore-pack skill registered with the pack tools; platform/docs/starter-packs.md documents ids, tools, scopes
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const load = async (rel) => {
  const out = await build({ entryPoints: [new URL(rel, import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent', loader: { '.md': 'text' } })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const P = await load('../src/lib/presets.ts')
const { GUIDES, GUIDE_PATHS } = await load('../src/pages/docs/guides.ts')
const { validate } = await load('../src/pages/docs/validate.ts')
const { parseWorkbench } = await load('../src/lib/workbenchDoc.ts')
const { WIDGET_IDS } = await load('../src/lib/workbench.ts')
const S = await load('../src/lib/skills.ts')

let bad = 0, n = 0
const ok = (name, fn) => { try { fn(); n++; console.log('✓', name) } catch (e) { bad++; console.log('✗', name, '\n   ', e.message.slice(0, 700)) } }

ok('4 packs with unique ids incl. general', () => {
  assert.equal(P.PACKS.length, 4); assert.equal(new Set(P.PACK_IDS).size, 4); assert.ok(P.PACK_IDS.includes(P.DEFAULT_PACK))
})
const owned = new Set()
for (const pack of P.PACKS) for (const lang of ['zh', 'en']) {
  const tag = `${pack.id}/${lang}`
  ok(`${tag}: metadata present`, () => { for (const k of ['name', 'description', 'persona', 'home']) assert.ok(pack[k][lang]?.trim(), k + ' empty') })
  ok(`${tag}: home doc is a valid workbench (no errors, known widgets, has cards)`, () => {
    const r = parseWorkbench(pack.home[lang])
    assert.deepEqual(r.errors.map((e) => `${e.code}@${e.line}`), [])
    assert.ok(r.layout.main.length > 0)
    for (const c of [...r.layout.main, ...r.layout.side]) for (const b of c.blocks) if (b.kind === 'widget') assert.ok(WIDGET_IDS.includes(b.id), b.id)
    assert.deepEqual(validate(pack.home[lang]).map((i) => i.code), [])
  })
  ok(`${tag}: every pack document passes the validator`, () => {
    for (const d of P.packDocs(pack.id, lang)) { const is = validate(d.body); assert.deepEqual(is.map((i) => `${i.code}@${i.line}`), [], d.path) }
  })
  ok(`${tag}: embeds in home point at pack documents that have that section`, () => {
    const docs = Object.fromEntries(P.packDocs(pack.id, lang).map((d) => [d.path, d.body]))
    for (const m of pack.home[lang].matchAll(/^!\[\[([^\]#]+)#([^\]]+)\]\]$/gm)) {
      assert.ok(docs[m[1]], 'missing doc ' + m[1])
      assert.ok(new RegExp('^#{1,6}\\s+' + m[2].trim() + '\\s*$', 'm').test(docs[m[1]]), `no section "${m[2]}" in ${m[1]}`)
    }
  })
}
ok('tree and docs agree; dir guides are type guide; paths unique and inside the vault', () => {
  for (const pack of P.PACKS) {
    const paths = pack.tree.map((t) => t.path); assert.equal(new Set(paths).size, paths.length, pack.id + ' dup tree path')
    for (const t of pack.tree) {
      assert.ok(t.title.zh && t.title.en, t.path)
      if (t.type === 'folder') { assert.ok(!(t.path in pack.docs), t.path); continue }
      assert.ok(t.path in pack.docs, `${pack.id}: tree node ${t.path} has no body`)
      if (t.path.endsWith('/AGENTS.md')) assert.equal(t.type, 'guide')
      const parent = t.path.includes('/') ? t.path.slice(0, t.path.lastIndexOf('/')) : ''
      if (parent) assert.ok(paths.includes(parent) || ['research'].includes(parent), `${pack.id}: no folder node for ${t.path}`)
    }
    for (const p of Object.keys(pack.docs)) { assert.ok(paths.includes(p), `${pack.id}: doc ${p} not in tree`); assert.ok(!p.startsWith('/') && !p.includes('..'), p); owned.add(p) }
    for (const p of Object.keys(pack.docs)) assert.ok(!['system/home', ...Object.values(GUIDE_PATHS)].includes(p), 'starter doc shadows a core path: ' + p)
    for (const p of Object.keys(pack.guides ?? {})) assert.ok(Object.values(GUIDE_PATHS).includes(p), 'guide variant for unknown path ' + p)
  }
})
ok('every directory a pack adds has an AGENTS.md', () => {
  for (const pack of P.PACKS) for (const t of pack.tree.filter((x) => x.type === 'folder' && !x.path.includes('/') && x.path !== 'research')) assert.ok(`${t.path}/AGENTS.md` in pack.docs, `${pack.id}: ${t.path}/ lacks AGENTS.md`)
})
ok('guides mention what they should: root points at /restore-pack and the pack tools; pack dir guides name their folder rules', () => {
  for (const lang of ['zh', 'en']) {
    const root = GUIDES[lang][GUIDE_PATHS.root]
    for (const w of ['/restore-pack', 'pack_list', 'pack_diff', 'pack_reset']) assert.ok(root.includes(w), `${lang} root guide lacks ${w}`)
    for (const pack of P.PACKS) for (const [p, b] of Object.entries(pack.docs)) if (p.endsWith('/AGENTS.md')) assert.ok(b[lang].includes('AGENTS.md') && /根 `AGENTS.md`|root `AGENTS.md`/.test(b[lang]), `${pack.id} ${p} should tell to read the root guide first`)
  }
})
ok('the packs differ from each other in home layout', () => {
  const homes = P.PACKS.map((p) => p.home.zh); assert.equal(new Set(homes).size, homes.length)
})

/* ------------------------------------------------------------------ reset logic */
const clone = (o) => JSON.parse(JSON.stringify(o))
const fresh = (packId, lang = 'zh') => Object.fromEntries(P.packDocs(packId, lang).map((d) => [d.path, d.body]))
const USER = { 'projects/mine': '---\ntype: note\ncreated: 2026-11-01\n---\n# mine\n', 'journal/2026-11-30': 'user diary' }

ok('diff: a pristine copy is all "same"; edits show as modified, deletions as missing; user docs are not listed', () => {
  const docs = { ...fresh('researcher'), ...USER }
  assert.ok(P.diffAgainstPack('researcher', docs).every((e) => e.status === 'same'))
  docs['system/home'] += '\nbroken'; delete docs['research/reading-list']
  const d = Object.fromEntries(P.diffAgainstPack('researcher', docs).map((e) => [e.path, e.status]))
  assert.equal(d['system/home'], 'modified'); assert.equal(d['research/reading-list'], 'missing')
  assert.ok(!Object.keys(d).some((p) => p in USER))
})
ok('diff ignores trailing whitespace / CRLF', () => {
  const docs = fresh('student'); docs['system/home'] = docs['system/home'].replace(/\n/g, '\r\n') + '\n\n'
  assert.equal(P.diffAgainstPack('student', docs).find((e) => e.path === 'system/home').status, 'same')
})
ok('resetPlan scopes: home -> only system/home; guides -> only AGENTS.md; all -> both', () => {
  const docs = { ...USER }
  const home = P.resetPlan('developer', 'home', docs), guides = P.resetPlan('developer', 'guides', docs), all = P.resetPlan('developer', 'all-pack-docs', docs)
  assert.deepEqual(home.writes.map((w) => w.path), ['system/home'])
  assert.ok(guides.writes.length >= 4 && guides.writes.every((w) => w.path.endsWith('AGENTS.md')))
  assert.equal(all.writes.length, P.packDocs('developer', 'zh').length)
  for (const pl of [home, guides, all]) for (const w of pl.writes) assert.ok(!(w.path in USER))
})
ok('resetPlan is empty on a pristine vault and never lists a non-pack path', () => {
  const docs = { ...fresh('general'), ...USER }
  for (const sc of P.RESET_SCOPES) assert.equal(P.resetPlan('general', sc, docs).writes.length, 0)
  const messy = { ...docs, 'system/home': 'garbage' }
  const allowed = new Set(P.packDocs('general', 'zh').map((d) => d.path))
  for (const sc of P.RESET_SCOPES) for (const w of P.resetPlan('general', sc, messy).writes) assert.ok(allowed.has(w.path))
})
ok('starter docs the user edited are kept unless overwriteStarter; missing ones are restored; home/guides are restored', () => {
  const docs = { ...fresh('researcher'), ...USER }
  docs['research/reading-list'] = 'my own reading list'; docs['system/home'] = 'x'; delete docs['experiments/log']
  const p = P.resetPlan('researcher', 'all-pack-docs', docs)
  assert.deepEqual(p.writes.map((w) => w.path).sort(), ['experiments/log', 'system/home'])
  assert.deepEqual(p.keptStarter, ['research/reading-list'])
  assert.ok(P.needsConfirm(p))
  assert.ok(P.resetPlan('researcher', 'all-pack-docs', docs, 'zh', { overwriteStarter: true }).writes.some((w) => w.path === 'research/reading-list'))
})
ok('applyResetPlan: one put per write, then ONE undo restores the exact previous overrides', () => {
  const store = { ...USER, 'system/home': 'old home' }                  // overrides only (seeds are not in it)
  const before = clone(store)
  const plan = P.resetPlan('student', 'all-pack-docs', store)
  const puts = []
  const put = (p, b) => { puts.push(p); if (b === undefined) delete store[p]; else store[p] = b }
  const undo = P.applyResetPlan(plan, store, put)
  assert.equal(puts.length, plan.writes.length); assert.equal(store['system/home'], P.PACKS.find((p) => p.id === 'student').home.zh)
  for (const [k, v] of Object.entries(USER)) assert.equal(store[k], v)
  assert.ok(P.diffAgainstPack('student', store).every((e) => e.status === 'same'))
  undo(); assert.deepEqual(store, before)
  assert.equal(P.applyResetPlan(P.resetPlan('student', 'home', fresh('student')), {}, put), null)
})
ok('en plan uses English documents; unknown pack yields no writes and unknown id normalises to general', () => {
  assert.equal(P.resetPlan('student', 'home', {}, 'en').writes[0].body, P.PACKS.find((p) => p.id === 'student').home.en)
  assert.equal(P.resetPlan('nope', 'all-pack-docs', {}).writes.length, 0)
  assert.equal(P.normalizePackId('minimal'), 'general'); assert.equal(P.normalizePackId('developer'), 'developer')
})
ok('ensurePackNodes inserts folders + nodes once, keeps existing folders, is a no-op otherwise', () => {
  const tree = [{ id: 'd_research', title: 'Research', path: 'research', type: 'folder', zone: 'open', children: [] }, { id: 'x', title: 'AGENTS.md', path: 'AGENTS.md', type: 'guide', zone: 'system' }]
  assert.equal(P.ensurePackNodes(tree, ['projects/mine'], 'en'), tree)
  const out = P.ensurePackNodes(tree, ['research/AGENTS.md', 'research/reading-list', 'dev/runbook'], 'en')
  const flatN = (ns) => ns.flatMap((x) => [x, ...(x.children ? flatN(x.children) : [])])
  const flat = (ns) => flatN(ns).map((x) => x.path)
  assert.deepEqual(flat(out).sort(), ['AGENTS.md', 'dev', 'dev/runbook', 'research', 'research/AGENTS.md', 'research/reading-list'].sort())
  assert.equal(out.filter((x) => x.path === 'research').length, 1)
  assert.deepEqual(flat(P.ensurePackNodes(out, ['research/reading-list', 'dev/runbook'], 'en')).sort(), flat(out).sort())
})
ok('packList lists every pack and flags the current one', () => {
  const l = P.packList('zh', 'student'); assert.equal(l.length, 4); assert.deepEqual(l.filter((x) => x.current).map((x) => x.id), ['student'])
})

/* ------------------------------------------------------------------ skill + docs */
ok('restore-pack skill is registered with the pack tools, steps and checklist in both languages', () => {
  const sk = S.skillById('restore-pack'); assert.ok(sk)
  for (const t of ['pack_list', 'pack_diff', 'pack_reset']) assert.ok(sk.tools.includes(t), t)
  assert.deepEqual(sk.guides, ['AGENTS.md', 'system/AGENTS.md'])
  for (const l of ['zh', 'en']) { assert.ok(sk.steps[l].length >= 5, l + ' steps'); assert.ok(sk.checklist[l].length >= 4, l + ' checklist'); assert.ok(sk.label[l] && sk.when[l]) }
  assert.equal(S.matchSkill('/restore-pack 首页坏了')?.skill.id, 'restore-pack')
})
ok('platform/docs/starter-packs.md documents every pack id, tool, scope and the safety rules', () => {
  const doc = readFileSync(new URL('../../docs/starter-packs.md', import.meta.url), 'utf8')
  for (const w of [...P.PACK_IDS, 'pack_list', 'pack_diff', 'pack_reset', ...P.RESET_SCOPES, 'overwriteStarter', '/restore-pack', 'src/presets', 'confirm']) assert.ok(doc.includes(w), 'doc lacks ' + w)
})
console.log(`\n${n} passed, ${bad} failed`)
process.exit(bad ? 1 : 0)
