// Keeps the resident guides (AGENTS.md) in step with the code. Run: node scripts/check-guides.mjs
//  - system/AGENTS.md mentions every widget id and every setting key of WIDGET_SPECS (lib/workbench.ts)
//  - root AGENTS.md mentions every todo state and machine key (lib/mdTodos.ts)
//  - calendar/AGENTS.md mentions every event status / by / tag / machine key (lib/mdEvents.ts)
//  - every guide passes the document validator
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const load = async (rel) => {
  const out = await build({ entryPoints: [new URL(rel, import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent' })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const { GUIDES, GUIDE_PATHS, JOURNAL_SHARDS, NAV_ERROR_CODES } = await load('../src/pages/docs/guides.ts')
const { WIDGET_SPECS } = await load('../src/lib/workbench.ts')
const { TODO_STATES, TODO_META_KEYS } = await load('../src/lib/mdTodos.ts')
const { EVENT_STATUSES, EVENT_BYS, EVENT_TAGS, EVENT_META_KEYS } = await load('../src/lib/mdEvents.ts')
const { FIXED_SECTIONS, validate } = await load('../src/pages/docs/validate.ts')

let bad = 0
const need = (lang, path, what, words) => {
  const text = GUIDES[lang][path]
  const miss = words.filter((w) => !text.includes('`' + w) && !text.includes(w))
  if (miss.length) { bad++; console.log(`✗ ${lang} ${path}: ${what} missing: ${miss.join(', ')}`) } else console.log(`✓ ${lang} ${path}: ${what} (${words.length})`)
}
for (const lang of ['zh', 'en']) {
  need(lang, GUIDE_PATHS.system, 'widget ids', WIDGET_SPECS.map((w) => w.id))
  need(lang, GUIDE_PATHS.system, 'setting keys', [...new Set(WIDGET_SPECS.flatMap((w) => Object.keys(w.settings)))])
  for (const w of WIDGET_SPECS) for (const [k, s] of Object.entries(w.settings)) {
    const row = GUIDES[lang][GUIDE_PATHS.system].split('\n').find((l) => l.startsWith(`| \`${w.id}\``)) ?? ''
    const range = s.type === 'int' ? `${s.min}–${s.max}` : s.type === 'enum' ? s.values.join(' | ') : 'true'
    if (!row.includes('`' + k + '`') || !row.includes(range) || !row.includes(String(s.default))) { bad++; console.log(`✗ ${lang} ${w.id}.${k}: row lacks key / range ${range} / default ${s.default}`) }
  }
  need(lang, GUIDE_PATHS.root, 'todo states', TODO_STATES)
  need(lang, GUIDE_PATHS.root, 'todo machine keys', TODO_META_KEYS)
  need(lang, GUIDE_PATHS.calendar, 'event statuses', EVENT_STATUSES)
  need(lang, GUIDE_PATHS.calendar, 'event by values', EVENT_BYS)
  need(lang, GUIDE_PATHS.calendar, 'event tags', EVENT_TAGS.map((t) => '@' + t))
  need(lang, GUIDE_PATHS.calendar, 'event machine keys', EVENT_META_KEYS)
  need(lang, GUIDE_PATHS.root, 'structure rules', ['system/nav', 'E_GUIDE_UNREAD', 'E_MOVE_OWNER_SPLIT', 'E_SHARD_PATH', 'shard:', '/docs-structure', '/customize-docs', ...Object.values(JOURNAL_SHARDS)])
  need(lang, GUIDE_PATHS.root, 'approval + undo sections', [lang === 'zh' ? '哪些动作要用户批准' : 'What needs the user', lang === 'zh' ? '撤销' : 'Undo', lang === 'zh' ? '分片' : 'Sharding', lang === 'zh' ? '所有者规则' : 'owner rule'])
  need(lang, GUIDE_PATHS.journal, 'journal shard patterns', [...Object.values(JOURNAL_SHARDS), 'E_SHARD_PATH', 'E_DOC_EXISTS', ...FIXED_SECTIONS.daily.map((v) => lang === 'zh' ? v[0] : v[1])])
  need(lang, GUIDE_PATHS.projects, 'projects owner rule + required sections', ['E_MOVE_OWNER_SPLIT', 'projects/<', ...FIXED_SECTIONS.project.map((v) => lang === 'zh' ? v[0] : v[1])])
  for (const [docType, reqSections] of Object.entries(FIXED_SECTIONS)) {
    if (docType === 'system') continue
    need(lang, GUIDE_PATHS.root, `required sections of ${docType}`, [docType, ...reqSections.map((v) => lang === 'zh' ? v[0] : v[1])])
  }
  need(lang, GUIDE_PATHS.root, 'memory doc and E_SECTION_MISSING', ['memory.md', 'E_SECTION_MISSING'])
  need(lang, GUIDE_PATHS.system, 'system/nav format + codes', ['system/nav', 'type: nav', '## mounted', '## core', 'order', 'area', ...NAV_ERROR_CODES])
  // lib/navDoc.ts is added by another agent: when it exists, every E_NAV_* code it defines must be in system/AGENTS.md
  const navSrc = new URL('../../packages/docs/src/navDoc.ts', import.meta.url).pathname
  if (existsSync(navSrc)) need(lang, GUIDE_PATHS.system, 'E_NAV_* codes of lib/navDoc.ts', [...new Set(readFileSync(navSrc, 'utf8').match(/E_NAV_[A-Z_]+/g) ?? [])])
  else console.log('- lib/navDoc.ts not present yet: skipped code cross-check')
  for (const [path, body] of Object.entries(GUIDES[lang])) {
    const issues = validate(body)
    if (issues.length) { bad++; console.log(`✗ ${lang} ${path} fails validation: ${JSON.stringify(issues.slice(0, 3))}`) } else console.log(`✓ ${lang} ${path} validates`)
  }
}
process.exit(bad ? 1 : 0)
