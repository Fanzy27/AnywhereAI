// Self-check for lib/navDoc.ts + lib/approval.ts + lib/allFiles.ts (round trip, every E_NAV_* code, nav application, approval rule, external files).
// Run: node scripts/nav-doc.mjs. Bundles the TS in memory with esbuild; nothing is written to disk.
import { build } from 'esbuild'
import assert from 'node:assert/strict'

const load = async (rel) => {
  const out = await build({ entryPoints: [new URL(rel, import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent' })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const N = await load('../src/lib/navDoc.ts')
const A = await load('../src/lib/approval.ts')
const F = await load('../src/lib/allFiles.ts')
const V = await load('../src/pages/docs/validate.ts')
const { PACKS } = await load('../src/presets/index.ts')

let n = 0
const ok = (name, fn) => { fn(); n++; console.log('✓', name) }
const codes = (t, ctx) => N.validateNav(t, ctx).map((e) => e.code)
const FM = '---\ntype: nav\ncreated: 2026-11-20\n---\n# T\n\n'
const CORE = N.CORE_DIRS.map((d) => `- ${d}`).join('\n')
const doc = (mounted = '') => `${FM}## core\n${CORE}\n\n## mounted\n${mounted}\n`

for (const lang of ['zh', 'en']) ok(`default doc (${lang}) is valid and round-trips byte-for-byte`, () => {
  const t = N.defaultNavText(lang)
  const p = N.parseNav(t)
  assert.deepEqual(p.errors, [])
  assert.equal(N.serializeNav(p, t, lang), t)
  assert.deepEqual(V.validate(t), [])
})

ok('mounted entries with all settings parse and round-trip (quoted label kept)', () => {
  const t = doc('- books {label: 读书, label_en: Books, icon: book-open, order: 120, area: knowledge}\n- fitness {label: "Fit ness", order: 130}')
  const p = N.parseNav(t)
  assert.deepEqual(p.errors, [])
  const again = N.serializeNav(p, t)
  assert.deepEqual(N.parseNav(again).mounted.filter((x) => x.kind === 'entry').map((x) => x.entry.dir), ['books', 'fitness'])
  assert.equal(N.serializeNav(N.parseNav(again), again), again)
})

ok('unparsed lines / comments / unknown sections are written back verbatim', () => {
  const t = doc('> note\n- bad line here\n- books {label: B}') + '\n## extra\nkeep me\n'
  const out = N.serializeNav(N.parseNav(t), t)
  for (const s of ['> note', '- bad line here', '## extra', 'keep me']) assert.ok(out.includes(s), s)
})

const bad = (name, code, t, ctx) => ok(`${code}: ${name}`, () => assert.ok(codes(t, ctx).includes(code), codes(t, ctx).join(',')))
bad('no frontmatter', 'E_FM_MISSING', '## core\n' + CORE)
bad('unclosed frontmatter', 'E_FM_UNCLOSED', '---\ntype: nav\n## core')
bad('wrong type', 'E_NAV_TYPE', doc().replace('type: nav', 'type: workbench'))
bad('unknown section', 'E_NAV_SECTION_UNKNOWN', doc() + '\n## other\n')
bad('duplicate section', 'E_NAV_SECTION_UNKNOWN', doc() + '\n## mounted\n')
bad('multi-segment path', 'E_NAV_ITEM_FORMAT', doc('- books/x {label: B}'))
bad('not a list line', 'E_NAV_ITEM_FORMAT', doc('books {label: B}'))
bad('missing directory', 'E_NAV_DIR_MISSING', doc('- boks {label: B}'), { hasDir: (d) => d !== 'boks' })
bad('duplicate', 'E_NAV_DUP', doc('- books {label: B}\n- books {label: C}'))
bad('core removed', 'E_NAV_CORE_REMOVED', doc().replace('- people\n', ''))
bad('core in mounted', 'E_NAV_CORE_PATH', doc('- inbox {label: X}'))
bad('non-core in core', 'E_NAV_CORE_PATH', doc().replace('## core\n', '## core\n- books\n'))
bad('unknown setting key', 'E_NAV_SETTING_KEY', doc('- books {label: B, color: red}'))
bad('bad order', 'E_NAV_SETTING_VALUE', doc('- books {label: B, order: 5000}'))
bad('bad area', 'E_NAV_SETTING_VALUE', doc('- books {label: B, area: nowhere}'))
bad('mounted without label', 'E_NAV_SETTING_VALUE', doc('- books {order: 5}'))
bad('label too long', 'E_NAV_SETTING_VALUE', doc('- books {label: ' + 'x'.repeat(21) + '}'))
bad('icon not whitelisted', 'E_NAV_ICON', doc('- books {label: B, icon: rocket}'))
bad('system is reserved', 'E_NAV_RESERVED', doc('- system {label: S}'))
bad('hidden dir is reserved', 'E_NAV_RESERVED', doc('- _tmp {label: S}'))
bad('too many mounted', 'E_NAV_LIMIT', doc(Array.from({ length: 31 }, (_, i) => `- d${i} {label: D}`).join('\n')))
bad('too long', 'E_NAV_LIMIT', doc() + 'x'.repeat(8100))
ok('errors carry code/line/params/expected/fix', () => {
  const e = N.validateNav(doc('- boks {label: B}'), { hasDir: () => false })[0]
  assert.equal(e.code, 'E_NAV_DIR_MISSING'); assert.ok(e.line > 0 && e.params.dir === 'boks' && e.expected && e.fix)
})
ok('validate() of a nav doc reports E_NAV_* and `nav` is a known type', () => {
  assert.ok(V.KNOWN_TYPES.includes('nav'))
  assert.ok(V.validate(doc('- books {label: B, icon: rocket}')).some((i) => i.code === 'E_NAV_ICON'))
})

// ---- applying the nav ------------------------------------------------------------------
const f = (path, children) => ({ id: path, title: path, path, type: 'folder', zone: 'open', children })
const tree = [f('inbox'), f('journal'), f('projects'), f('books'), f('fitness'), f('system'), f('secret')]
ok('applyNav keeps all real top-level directories by default; onlyMounted filters unlisted dirs', () => {
  const v = N.navView(N.defaultNavText('en'))
  assert.deepEqual(N.applyNav(tree, v, 'en').map((x) => x.path), ['inbox', 'journal', 'projects', 'system', 'books', 'fitness', 'secret'])
  assert.deepEqual(N.applyNav(tree, v, 'en', { onlyMounted: true }).map((x) => x.path), ['inbox', 'journal', 'projects', 'system'])
})
ok('mounted directories appear with label/order, by lang', () => {
  const t = doc('- fitness {label: 健身, label_en: Fitness, icon: dumbbell, order: 15}\n- books {label: 读书, order: 120}')
  const v = N.navView(t)
  assert.ok(v.ok)
  const zh = N.applyNav(tree, v, 'zh'), en = N.applyNav(tree, v, 'en')
  assert.deepEqual(zh.map((x) => x.path), ['inbox', 'fitness', 'journal', 'projects', 'system', 'books', 'secret'])
  assert.deepEqual(N.applyNav(tree, v, 'zh', { onlyMounted: true }).map((x) => x.path), ['inbox', 'fitness', 'journal', 'projects', 'system', 'books'])
  assert.equal(zh.find((x) => x.path === 'fitness').title, '健身'); assert.equal(en.find((x) => x.path === 'fitness').title, 'Fitness')
  assert.equal(en.find((x) => x.path === 'books').title, '读书')                 // no label_en -> label
})
ok('a broken nav document falls back to the default order and says so', () => {
  const v = N.navView(doc('- books {label: B, icon: rocket}'))
  assert.equal(v.ok, false)
  assert.deepEqual(N.applyNav(tree, v, 'en', { onlyMounted: true }).map((x) => x.path), ['inbox', 'journal', 'projects', 'system'])
  assert.equal(N.navView(undefined).ok, true)
})
ok('every pack nav doc is valid, mounts its starter dirs and nothing core', () => {
  for (const p of PACKS) for (const lang of ['zh', 'en']) {
    assert.ok(p.nav, p.id)
    assert.deepEqual(N.validateNav(p.nav[lang]), [], p.id)
    const mounted = N.parseNav(p.nav[lang]).mounted.filter((x) => x.kind === 'entry').map((x) => x.entry.dir)
    const top = p.tree.filter((x) => x.type === 'folder' && !x.path.includes('/') && !N.CORE_DIRS.includes(x.path) && x.path !== 'system').map((x) => x.path)
    assert.deepEqual([...mounted].sort(), [...top].sort(), p.id)
  }
})

// ---- approval --------------------------------------------------------------------------
ok('needsApproval: system/nav and system/home always; ordinary docs never; validating _module.md only', () => {
  assert.deepEqual(A.needsApproval('system/nav', { before: 'a', after: 'b' }), { needed: true, kind: 'nav' })
  assert.deepEqual(A.needsApproval('system/home', { before: 'a', after: 'b' }), { needed: true, kind: 'home' })
  assert.equal(A.needsApproval('system/nav', { before: 'a\n', after: 'a' }).needed, false)
  assert.equal(A.needsApproval('books/dune', { after: 'x' }).needed, false)
  assert.equal(A.needsApproval('books/_module.md', { after: '## fields\n- status: select {values: a|b}' }).needed, true)
  assert.equal(A.needsApproval('books/_module.md', { after: '## fields\n- author: text' }).needed, false)
})

// ---- all files / external files --------------------------------------------------------
ok('normalizeExternalPath ignores hidden/temp/non-md and strips .md', () => {
  assert.equal(F.normalizeExternalPath('books2/a.md'), 'books2/a')
  assert.equal(F.normalizeExternalPath('./README.md'), 'README')
  for (const p of ['.git/x.md', 'a/.DS_Store', 'a/b.tmp', 'a/~$b.md', 'a/img.png', 'node_modules/x.md']) assert.equal(F.normalizeExternalPath(p), null, p)
})
ok('bodies without tree nodes get nodes; All files lists unmounted dirs and applyNav shows all real dirs', () => {
  const base = [f('projects', [{ id: 'p1', title: 'P', path: 'projects/p1', type: 'project', zone: 'open' }]), f('system')]
  const bodies = { 'projects/p1': '# P', 'books2/a': '---\ntype: note\n---\n# Dune notes', 'books2/deep/b': 'x' }
  const docs = F.withBodyNodes(base, Object.keys(bodies), (p) => bodies[p], 'en')
  const v = N.navView(N.defaultNavText('en'))
  assert.deepEqual(N.applyNav(docs, v, 'en').map((x) => x.path), ['projects', 'system', 'books2'])
  assert.deepEqual(N.applyNav(docs, v, 'en', { onlyMounted: true }).map((x) => x.path), ['projects', 'system'])
  const rows = F.allFileRows(docs, v)
  assert.ok(['books2', 'books2/a', 'books2/deep', 'books2/deep/b'].every((p) => rows.some((r) => r.path === p)))
  assert.equal(rows.find((r) => r.path === 'books2/a').title, 'Dune notes')
  assert.deepEqual(F.unmountedTopDirs(rows), ['books2'])
  assert.equal(F.withBodyNodes(docs, Object.keys(bodies), (p) => bodies[p], 'en'), docs)    // idempotent
})
console.log(`\n${n} checks passed`)
