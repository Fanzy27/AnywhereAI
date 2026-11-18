// Self-check for lib/workbenchDoc.ts + lib/guides.ts + lib/skills parsing (round trip, block parsing, validator codes, guide chain).
// Run: node scripts/workbench-doc.mjs. Bundles the TS in memory with esbuild (ships with vite); nothing is written to disk.
import { build } from 'esbuild'
import assert from 'node:assert/strict'

const load = async (rel) => {
  const out = await build({ entryPoints: [new URL(rel, import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent' })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const { parseWorkbench, serializeWorkbench, defaultWorkbenchText, validateWorkbench, extractSection } = await load('../src/lib/workbenchDoc.ts')
const { WIDGET_SPECS } = await load('../src/lib/workbench.ts')
const G = await load('../src/lib/guides.ts')

let n = 0
const ok = (name, fn) => { fn(); n++; console.log('✓', name) }
const F = '```'

for (const lang of ['zh', 'en']) {
  ok(`default doc (${lang}) is valid and round-trips byte-for-byte`, () => {
    const t = defaultWorkbenchText(lang)
    const p = parseWorkbench(t)
    assert.deepEqual(p.errors, [])
    assert.equal(serializeWorkbench(p.layout, t, lang), t)
    assert.ok(p.layout.main.length && p.layout.side.length)
  })
}

ok('WIDGET_SPECS is core + every widget of the default doc is known', () => {
  assert.ok(WIDGET_SPECS.every((w) => w.core === true))
  const p = parseWorkbench(defaultWorkbenchText('en'))
  const ids = [...p.layout.main, ...p.layout.side].flatMap((c) => c.blocks.map((b) => b.id))
  assert.ok(ids.every((id) => WIDGET_SPECS.some((w) => w.id === id)))
})

const doc = (body) => `---\ntype: workbench\ncreated: 2026-11-01\ndensity: compact\n---\n# T\n\n${body}\n`

ok('block doc: widget + query + markdown + embed + legacy bullet parse and round-trip', () => {
  const t = doc([
    '## main', '', '### Mine', '', `${F}widget`, 'schedule {days: 3}', F, '', `${F}query`, 'tasks project=X due=week', F, '', 'Plain *text*.', '', '![[projects/paper-a#Goal]]', '',
    '## side', '', '- inbox',
  ].join('\n'))
  const p = parseWorkbench(t)
  assert.deepEqual(p.errors, [])
  assert.deepEqual(p.layout.main[0].blocks.map((b) => b.kind), ['widget', 'query', 'md', 'embed'])
  assert.equal(p.layout.main[0].blocks[0].settings.days, 3)
  assert.equal(p.layout.main[0].blocks[3].section, 'Goal')
  assert.equal(p.layout.side[0].blocks[0].id, 'inbox')
  const t2 = serializeWorkbench(p.layout, t)
  assert.deepEqual(parseWorkbench(t2).layout.main.map((c) => c.blocks.length), [4])
  assert.equal(serializeWorkbench(parseWorkbench(t2).layout, t2), t2)
})

const err = (name, body, code, extra = {}) => ok(`error ${code}: ${name}`, () => {
  const p = parseWorkbench(body)
  const e = p.errors.find((x) => x.code === code)
  assert.ok(e, `expected ${code}, got ${JSON.stringify(p.errors)}`)
  assert.ok(e.line >= 1 && e.expected && e.fix, 'structured: line/expected/fix')
  for (const [k, v] of Object.entries(extra)) assert.equal(e.params[k], v)
})
const card = (inner) => doc(`## main\n\n### C\n\n${inner}`)
const w = (line) => `${F}widget\n${line}\n${F}`
const base = defaultWorkbenchText('en')
err('bad density', base.replace('density: normal', 'density: huge'), 'E_WB_FM_VALUE', { key: 'density' })
err('wrong type', base.replace('type: workbench', 'type: note'), 'E_WB_TYPE')
err('unknown widget', card(w('inboxx')), 'E_WB_WIDGET_UNKNOWN', { id: 'inboxx' })
err('duplicate widget', card(w('todos') + '\n\n' + w('todos')), 'E_WB_WIDGET_DUP', { id: 'todos' })
err('unknown section', doc('## extra\n- todos'), 'E_WB_SECTION_UNKNOWN')
err('two lines in a widget block', card(`${F}widget\ntodos\ninbox\n${F}`), 'E_WB_ITEM_FORMAT')
err('malformed setting', card(w('todos {limit 8}')), 'E_WB_SETTING_FORMAT')
err('unknown setting key', card(w('todos {days: 2}')), 'E_WB_SETTING_KEY', { id: 'todos', key: 'days' })
err('setting out of range', card(w('schedule {days: 9}')), 'E_WB_SETTING_VALUE', { key: 'days' })
err('setting not an integer', card(w('schedule {days: abc}')), 'E_WB_SETTING_VALUE', { key: 'days' })
err('html in text', card('hello <script>alert(1)</script>'), 'E_WB_HTML')
err('broken embed', card('![[oops'), 'E_WB_EMBED_FORMAT')
err('too many cards', doc('## main\n\n' + Array.from({ length: 13 }, (_, i) => `### c${i}\n\ntext ${i}\n`).join('\n')), 'E_WB_LIMIT', { what: 'cards' })
err('text block too long', card('x'.repeat(2100)), 'E_WB_LIMIT', { what: 'text' })
err('document too long', doc('## main\n\n### C\n\n' + ('word '.repeat(5000))), 'E_WB_LIMIT', { what: 'chars' })
err('missing frontmatter', base.replace(/^---[\s\S]*?---\n/, ''), 'E_FM_MISSING')

ok('html inside a code fence is allowed; inline code too', () => {
  const p = parseWorkbench(card('Use `<b>` like:\n\n' + F + 'html\n<b>x</b>\n' + F))
  assert.deepEqual(p.errors, [])
})
ok('error blocks and unknown sections are preserved verbatim on write', () => {
  const t = doc('## main\n\n### C\n\n' + w('inboxx') + '\n\nkept text\n\n## extra\nunknown stuff\n')
  const p = parseWorkbench(t)
  assert.equal(p.layout.main[0].blocks[0].kind, 'error')
  const out = serializeWorkbench(p.layout, t)
  assert.ok(out.includes('inboxx') && out.includes('kept text') && out.includes('unknown stuff'))
})
ok('a broken block does not hide the other cards', () => {
  const p = parseWorkbench(doc('## main\n\n### A\n\n' + w('nope') + '\n\n### B\n\n' + w('todos')))
  assert.equal(p.layout.main.length, 2)
  assert.equal(p.layout.main[1].blocks[0].kind, 'widget')
})
ok('validateWorkbench hides generic frontmatter codes', () => {
  assert.deepEqual(validateWorkbench('no frontmatter\n## main\n- todos\n'), [])
})
ok('extractSection: by heading, until same-or-higher level; null when missing', () => {
  const b = '---\ntype: note\n---\n# T\n## Goal\nline1\n### sub\nline2\n## Next\nx\n'
  assert.equal(extractSection(b, 'goal').text, 'line1\n### sub\nline2')
  assert.equal(extractSection(b, 'nope'), null)
})

// ---- guides ----------------------------------------------------------------
ok('requiredGuides: root → nearest, nearest last', () => {
  assert.deepEqual(G.requiredGuides('system/home'), ['AGENTS.md', 'system/AGENTS.md'])
  assert.deepEqual(G.requiredGuides('calendar/2026-11'), ['AGENTS.md', 'calendar/AGENTS.md'])
  assert.deepEqual(G.requiredGuides('a/b/c'), ['AGENTS.md', 'a/AGENTS.md', 'a/b/AGENTS.md'])
  assert.deepEqual(G.requiredGuides('top'), ['AGENTS.md'])
})
ok('attachGuides + E_GUIDE_UNREAD: agent writes need receipts of the current guide versions', () => {
  const bodies = { 'AGENTS.md': 'root', 'system/AGENTS.md': 'sys' }
  const get = (p) => bodies[p]
  const bundle = G.attachGuides('system/home', get, 1)
  assert.deepEqual(bundle.guides.map((g) => g.path), ['AGENTS.md', 'system/AGENTS.md'])
  assert.equal(G.guideIssue('system/home', 'agent', [], get).code, 'E_GUIDE_UNREAD')
  assert.ok(G.guideIssue('system/home', 'agent', [], get).expected && G.guideIssue('system/home', 'agent', [], get).fix.startsWith('read '))
  assert.equal(G.guideIssue('system/home', 'human', [], get), null)
  assert.equal(G.guideIssue('system/home', 'agent', bundle.receipts, get), null)
  assert.equal(G.guideIssue('system/home', 'agent', bundle.receipts.slice(0, 1), get).params.paths, 'system/AGENTS.md')
  assert.equal(G.guideIssue('system/home', 'agent', bundle.receipts, (p) => (p === 'AGENTS.md' ? 'changed' : get(p))).params.paths, 'AGENTS.md')
  let put = 0
  assert.equal(G.docWrite({ path: 'system/home', body: 'x', source: 'agent', receipts: [], getBody: get, put: () => put++ }).ok, false)
  assert.equal(put, 0)
  assert.equal(G.docWrite({ path: 'system/home', body: 'x', source: 'agent', receipts: bundle.receipts, getBody: get, put: () => put++ }).ok, true)
  assert.equal(put, 1)
})

console.log(`\n${n} checks passed`)
