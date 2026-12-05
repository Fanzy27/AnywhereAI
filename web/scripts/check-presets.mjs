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
const { setupDocuments } = await load('../src/lib/setupDocs.ts')
const { GUIDES, GUIDE_PATHS } = await load('../src/pages/docs/guides.ts')
const { validate } = await load('../src/pages/docs/validate.ts')
const { parseWorkbench } = await load('../src/lib/workbenchDoc.ts')
const { WIDGET_IDS } = await load('../src/lib/workbench.ts')
const S = await load('../src/lib/skills.ts')
const { parseShardPath } = await load('../src/lib/shard.ts')
const { shapeTree } = await load('../src/lib/docTree.ts')
// the PackNode list nested by folders only (documents under a document stay siblings, as scanned files would)
const ownerTree = (pack) => {
  const nodes = pack.tree.map((t) => ({ id: t.path, title: t.title.zh, path: t.path, type: t.type, zone: t.zone ?? 'open' }))
  const by = new Map(nodes.map((n) => [n.path, n])), roots = []
  for (const n of nodes) { let parent = n.path, pn; while (parent.includes('/') && !pn) { parent = parent.slice(0, parent.lastIndexOf('/')); const c = by.get(parent); if (c?.type === 'folder') pn = c }   // nearest FOLDER ancestor only: owners must be derived by shapeTree, not pre-nested
    if (pn) (pn.children ??= []).push(n); else roots.push(n) }
  return roots
}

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
  ok(`${tag}: setupDocuments(DOC_TYPES) produces zero validation issues`, () => {
    const docs = setupDocuments(pack.id, lang, new Date('2026-11-28T12:00:00Z'), ['project', 'daily', 'note', 'tasks', 'paper', 'person'])
    assert.ok(docs.length >= 4)
    for (const reqPath of ['life/AGENTS.md', 'life/overview', 'life/health', 'life/routines']) {
      assert.ok(docs.some((d) => d.path === reqPath), `${tag} setupDocuments missing ${reqPath}`)
    }
    for (const d of docs) {
      const is = validate(d.body)
      assert.deepEqual(is.map((i) => `${i.code}@${i.line}`), [], `${tag} ${d.path}`)
    }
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
  for (const pack of P.PACKS) for (const t of pack.tree.filter((x) => x.type === 'folder' && !x.path.includes('/') && x.path !== 'research')) assert.ok(`${t.path}/AGENTS.md` in pack.docs || Object.values(GUIDE_PATHS).includes(`${t.path}/AGENTS.md`), `${pack.id}: ${t.path}/ lacks AGENTS.md`)
})
ok('guides mention what they should: root points at /restore-pack and the pack tool; pack dir guides name their folder rules', () => {
  for (const lang of ['zh', 'en']) {
    const root = GUIDES[lang][GUIDE_PATHS.root]
    for (const w of ['/restore-pack', 'pack']) assert.ok(root.includes(w), `${lang} root guide lacks ${w}`)
    for (const pack of P.PACKS) for (const [p, b] of Object.entries(pack.docs)) if (p.endsWith('/AGENTS.md')) assert.ok(b[lang].includes('AGENTS.md') && /根 `AGENTS.md`|root `AGENTS.md`/.test(b[lang]), `${pack.id} ${p} should tell to read the root guide first`)
  }
})
ok('the packs differ from each other in home layout', () => {
  const homes = P.PACKS.map((p) => p.home.zh); assert.equal(new Set(homes).size, homes.length)
})

ok('hierarchy: every pack seeds a sharded journal note for today; shard paths valid; journal/projects rules ship as resident guides', () => {
  for (const pack of P.PACKS) for (const lang of ['zh', 'en']) {
    const j = Object.keys(pack.docs).filter((p) => p.startsWith('journal/') && !p.endsWith('AGENTS.md'))
    assert.deepEqual(j, ['journal/2026/11/2026-11-18'], `${pack.id}: journal seed`)
    assert.ok(parseShardPath(j[0])?.ok); assert.ok(!Object.keys(pack.docs).some((p) => /^journal\/\d{4}-\d{2}-\d{2}$/.test(p)), 'flat journal path')
    assert.match(pack.docs[j[0]][lang], /^---\ntype: daily\ncreated: 2026-11-18\n---\n# 2026-11-18 /)
    const jBody = pack.docs[j[0]][lang]
    const notesIdx = jBody.indexOf(lang === 'zh' ? '## 记录' : '## Notes')
    const wrapIdx = jBody.indexOf(lang === 'zh' ? '## 收尾与明日' : '## Wrap-up & tomorrow')
    assert.ok(notesIdx > 0 && wrapIdx > notesIdx, `${pack.id}/${lang}: journal has Notes before Wrap-up`)
    assert.ok(jBody.slice(notesIdx, wrapIdx).includes('journal/AGENTS.md'), `${pack.id}/${lang}: journal starter note sits inside Notes, not Wrap-up`)
    assert.ok(pack.docs.memory?.[lang]?.includes('type: memory'), `${pack.id}/${lang}: ships memory.md`)
    assert.ok(pack.docs.memory?.[lang]?.includes('<!-- vault-atlas:start -->'), `${pack.id}/${lang}: memory.md has vault-atlas markers`)
    assert.ok(pack.tree.some((t) => t.path === 'journal/2026' && t.type === 'folder') && pack.tree.some((t) => t.path === 'journal/2026/11' && t.type === 'folder'))
    const guides = P.packDocs(pack.id, lang).filter((d) => d.kind === 'guide').map((d) => d.path)
    for (const g of ['journal/AGENTS.md', 'projects/AGENTS.md']) assert.ok(guides.includes(g), g)
    assert.ok(GUIDES[lang]['journal/AGENTS.md'].includes('journal/YYYY/MM/YYYY-MM-DD'))
  }
})
ok('hierarchy: a pack project is a folder projects/<id>/ with index.md, log, decisions, docs/, and tasks/ (researcher, developer); no pack doc is flat under journal/', () => {
  for (const id of ['researcher', 'developer']) {
    const pack = P.PACKS.find((p) => p.id === id)
    const projDocs = pack.tree.filter((t) => t.type === 'project'); assert.equal(projDocs.length, 1, id)
    const indexPath = projDocs[0].path
    assert.match(indexPath, /^projects\/[a-z0-9-]+\/index$/)
    const projDir = indexPath.slice(0, -'/index'.length)
    assert.ok(pack.tree.some((t) => t.path === projDir && t.type === 'folder'), `${id}: missing project folder ${projDir}`)
    assert.ok(pack.tree.some((t) => t.path === `${projDir}/docs` && t.type === 'folder'), `${id}: missing ${projDir}/docs folder`)
    assert.ok(pack.tree.some((t) => t.path === `${projDir}/tasks` && t.type === 'folder'), `${id}: missing ${projDir}/tasks folder`)
    const kids = Object.keys(pack.docs).filter((p) => p.startsWith(projDir + '/'))
    assert.deepEqual(kids.sort(), [`${projDir}/decisions`, `${projDir}/index`, `${projDir}/log`])
    assert.ok(pack.docs[indexPath].zh.includes('type: project')); assert.ok(pack.docs[indexPath].zh.includes(`[[${projDir}/log]]`))
    const shaped = shapeTree(ownerTree(pack), 'zh')
    const projFolder = shaped.find((n) => n.path === 'projects').children.find((n) => n.path === projDir)
    assert.ok(projFolder && projFolder.type === 'folder')
    const childPaths = projFolder.children.map((c) => c.path)
    for (const req of [`${projDir}/index`, `${projDir}/log`, `${projDir}/decisions`, `${projDir}/docs`, `${projDir}/tasks`]) {
      assert.ok(childPaths.includes(req), `${id}: shaped folder missing ${req}`)
    }
  }
})
ok('hierarchy: shaped pack tree groups the journal as year → month', () => {
  const pack = P.PACKS[0], tree = shapeTree(ownerTree(pack), 'en')
  const jr = tree.find((n) => n.path === 'journal'); assert.deepEqual(jr.children.map((c) => c.path), ['journal/2026']); assert.equal(jr.children[0].virtual, true)
  assert.deepEqual(jr.children[0].children.map((c) => c.path), ['journal/2026/11']); assert.deepEqual(jr.children[0].children[0].children.map((c) => c.path), ['journal/2026/11/2026-11-18'])
})

/* ------------------------------------------------------------------ reset logic */
const clone = (o) => JSON.parse(JSON.stringify(o))
const fresh = (packId, lang = 'zh') => Object.fromEntries(P.packDocs(packId, lang).map((d) => [d.path, d.body]))
const USER = { 'projects/mine': '---\ntype: note\ncreated: 2026-11-01\n---\n# mine\n', 'journal/2026-11-30': 'user diary' }

ok('diff: a pristine copy is all "same"; edits show as modified, deletions as missing; user docs are not listed', () => {
  const docs = { ...fresh('researcher'), ...USER }
  assert.ok(P.diffAgainstPack('researcher', docs).every((e) => e.status === 'same'))
  docs['system/home'] += '\nbroken'; delete docs['knowledge/reading-list']
  const d = Object.fromEntries(P.diffAgainstPack('researcher', docs).map((e) => [e.path, e.status]))
  assert.equal(d['system/home'], 'modified'); assert.equal(d['knowledge/reading-list'], 'missing')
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
  docs['knowledge/reading-list'] = 'my own reading list'; docs['system/home'] = 'x'; delete docs['projects/first-paper/log']
  const p = P.resetPlan('researcher', 'all-pack-docs', docs)
  assert.deepEqual(p.writes.map((w) => w.path).sort(), ['projects/first-paper/log', 'system/home'])
  assert.deepEqual(p.keptStarter, ['knowledge/reading-list'])
  assert.ok(P.needsConfirm(p))
  assert.ok(P.resetPlan('researcher', 'all-pack-docs', docs, 'zh', { overwriteStarter: true }).writes.some((w) => w.path === 'knowledge/reading-list'))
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
  const tree = [{ id: 'd_knowledge', title: 'Knowledge', path: 'knowledge', type: 'folder', zone: 'open', children: [] }, { id: 'x', title: 'AGENTS.md', path: 'AGENTS.md', type: 'guide', zone: 'system' }]
  assert.equal(P.ensurePackNodes(tree, ['projects/mine'], 'en'), tree)
  const out = P.ensurePackNodes(tree, ['knowledge/AGENTS.md', 'knowledge/reading-list', 'knowledge/runbook'], 'en')
  const flatN = (ns) => ns.flatMap((x) => [x, ...(x.children ? flatN(x.children) : [])])
  const flat = (ns) => flatN(ns).map((x) => x.path)
  assert.deepEqual(flat(out).sort(), ['AGENTS.md', 'knowledge', 'knowledge/AGENTS.md', 'knowledge/reading-list', 'knowledge/runbook'].sort())
  assert.equal(out.filter((x) => x.path === 'knowledge').length, 1)
  assert.deepEqual(flat(P.ensurePackNodes(out, ['knowledge/reading-list', 'knowledge/runbook'], 'en')).sort(), flat(out).sort())
})
ok('packList lists every pack and flags the current one', () => {
  const l = P.packList('zh', 'student'); assert.equal(l.length, 4); assert.deepEqual(l.filter((x) => x.current).map((x) => x.id), ['student'])
})

/* ------------------------------------------------------------------ skill + docs */
ok('restore-pack skill is registered with the pack tool, steps and checklist in both languages', () => {
  const sk = S.skillById('restore-pack'); assert.ok(sk)
  assert.ok(sk.tools.includes('pack'), 'pack')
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
