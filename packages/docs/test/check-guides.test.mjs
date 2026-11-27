// Ported from web/scripts/check-guides.mjs: the resident guides (AGENTS.md) stay in step with the code, and every guide passes the validator.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { GUIDES, GUIDE_PATHS, JOURNAL_SHARDS, NAV_ERROR_CODES } from '../src/guideSeeds.ts'
import { WIDGET_SPECS } from '../src/workbench.ts'
import { TODO_STATES, TODO_META_KEYS } from '../src/mdTodos.ts'
import { EVENT_STATUSES, EVENT_BYS, EVENT_TAGS, EVENT_META_KEYS } from '../src/mdEvents.ts'
import { FIXED_SECTIONS, validate } from '../src/validate.ts'

// each former console line is one assertion; `bad` is checked once per language below
let bad = 0
const fails = []
const need = (lang, path, what, words) => {
  const text = GUIDES[lang][path]
  const miss = words.filter((w) => !text.includes('`' + w) && !text.includes(w))
  if (miss.length) { bad++; fails.push(`${lang} ${path}: ${what} missing: ${miss.join(', ')}`) }
}
const console = { log: (m) => { if (String(m).startsWith('✗')) { bad++; fails.push(String(m)) } } }

test('guides are in step with the code (widgets, settings, todo/event keys, structure rules, validator)', () => {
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
  need(lang, GUIDE_PATHS.root, 'structure rules', ['system/nav', 'E_GUIDE_UNREAD', 'doc_move', 'doc_create', 'E_SHARD_PATH', 'shard:', '/docs-structure', '/customize-docs', ...Object.values(JOURNAL_SHARDS)])
  need(lang, GUIDE_PATHS.root, 'approval + undo sections', [lang === 'zh' ? '哪些动作要用户批准' : 'What needs the user', lang === 'zh' ? '撤销' : 'Undo', lang === 'zh' ? '分片' : 'Sharding', lang === 'zh' ? '所有者规则' : 'owner rule'])
  need(lang, GUIDE_PATHS.journal, 'journal shard patterns', [...Object.values(JOURNAL_SHARDS), 'E_SHARD_PATH', 'doc_create', 'E_DOC_EXISTS', ...FIXED_SECTIONS.daily.map((v) => lang === 'zh' ? v[0] : v[1])])
  need(lang, GUIDE_PATHS.projects, 'projects owner rule + required sections', ['doc_move', 'E_MOVE_OWNER_SPLIT', 'projects/<', ...FIXED_SECTIONS.project.map((v) => lang === 'zh' ? v[0] : v[1])])
  // Every non-internal type in FIXED_SECTIONS must have every required heading documented in root AGENTS.md so guides never drift from validate.ts
  for (const [docType, reqSections] of Object.entries(FIXED_SECTIONS)) {
    if (docType === 'system') continue
    need(lang, GUIDE_PATHS.root, `required sections of ${docType}`, [docType, ...reqSections.map((v) => lang === 'zh' ? v[0] : v[1])])
  }
  need(lang, GUIDE_PATHS.root, 'memory doc and E_SECTION_MISSING', ['memory.md', 'E_SECTION_MISSING'])
  need(lang, GUIDE_PATHS.system, 'system/nav format + codes', ['system/nav', 'type: nav', '## mounted', '## core', 'order', 'area', ...NAV_ERROR_CODES])
  // lib/navDoc.ts is added by another agent: when it exists, every E_NAV_* code it defines must be in system/AGENTS.md
  const navSrc = new URL('../src/navDoc.ts', import.meta.url).pathname
  if (existsSync(navSrc)) need(lang, GUIDE_PATHS.system, 'E_NAV_* codes of lib/navDoc.ts', [...new Set(readFileSync(navSrc, 'utf8').match(/E_NAV_[A-Z_]+/g) ?? [])])
  else assert.fail('navDoc.ts missing')
  for (const [path, body] of Object.entries(GUIDES[lang])) {
    const issues = validate(body)
    if (issues.length) { bad++; console.log(`✗ ${lang} ${path} fails validation: ${JSON.stringify(issues.slice(0, 3))}`) } else console.log(`✓ ${lang} ${path} validates`)
  }
}
  assert.deepEqual(fails, [])
})
