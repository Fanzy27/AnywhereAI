/**
 * X step of the commit chain: `_module.md` field declarations (custom-modules.md §4.2). Own work; pure functions + one DB helper.
 * No module parser exists in @anywhereai/docs yet (its approval.ts only has a heuristic), so the minimal validating tier lives here.
 *
 * Implemented: parse `_module.md` (frontmatter + `## fields` / `## rules`), classify tier (hint | validating), and for the VALIDATING tier check
 * a document under that directory against: required `!`, enum `values`, number `min` / `max` / `int` (and "is a number"), `unique`.
 * Not implemented (documented): `## rules` evaluation (the tier is validating when a rules section exists, but no rule is executed), `immutable`,
 * `of` / `to` checks, `W_FIELD_*` warnings of the hint tier (informational only), `extends: core` lock (E_MODULE_CORE_LOCKED).
 * Scope: documents of the module directory and its descendants (nearest `_module.md` wins); `AGENTS.md` / `_module.md` themselves are exempt; when the
 * module declares `doc_type`, only documents of that `type` are checked. Enforced for human + agent writes, skipped for `sync` (spec §3.7: warn only).
 */
import { parseFrontmatter } from '@anywhereai/docs'
import type { CommitIssue, DocQ } from './types.ts'

export const MODULE_FILE = '_module.md'
export const MODULE_MAX_BYTES = 8 * 1024
export const MODULE_MAX_FIELDS = 30
export const MODULE_MAX_VALUES = 30
const RESERVED = new Set(['type', 'created', 'updated', 'id', 'title', 'path', 'by', 'order', 'source'])
const FIELD_TYPES = new Set(['string', 'number', 'bool', 'date', 'enum', 'link', 'list'])
const KEY_RE = /^[a-z][a-z0-9_]{0,31}$/
const OPTION_KEYS = new Set(['default', 'zh', 'en', 'hint', 'values', 'min', 'max', 'int', 'of', 'to', 'unique', 'immutable'])

export interface FieldDef {
  key: string; type: string; required: boolean; unique: boolean
  values?: string[]; min?: number; max?: number; int?: boolean
  line: number
}
export interface ModuleDef {
  path: string; dir: string
  docType?: string; shard?: string
  fields: FieldDef[]
  /** number of `## rules` lines (parsed as present, not evaluated) */
  rules: number
  tier: 'hint' | 'validating'
}
export interface ModuleParse { def?: ModuleDef; errors: CommitIssue[] }

const issue = (code: string, line: number, params: Record<string, string | number>, expected: string, fix: string): CommitIssue => ({ code, line, params, expected, fix })
export const isModulePath = (path: string): boolean => path === MODULE_FILE || path.endsWith('/' + MODULE_FILE)
export const moduleDirOf = (path: string): string => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''

/** Split `a: 1, b: "x, y", c: p|q` on top-level commas (quotes protect commas). */
function splitOptions(s: string): string[] {
  const out: string[] = []; let cur = ''; let q: string | null = null
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue }
    if (ch === ',') { out.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim() !== '') out.push(cur.trim())
  return out
}
const unquote = (v: string): string => { const t = v.trim(); return t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'"))) ? t.slice(1, -1) : t }

/** Parse a `_module.md`. Syntax errors come back as structured issues; `def` is undefined when the file is too broken to use. */
export function parseModule(path: string, body: string): ModuleParse {
  const errors: CommitIssue[] = []
  if (Buffer.byteLength(body, 'utf8') > MODULE_MAX_BYTES) errors.push(issue('E_MODULE_LIMIT', 1, { limit: 'bytes', max: MODULE_MAX_BYTES }, `a _module.md of at most ${String(MODULE_MAX_BYTES)} bytes`, 'shorten the file'))
  const fm = parseFrontmatter(body)
  if (fm === null || 'unclosed' in fm) { errors.push(issue('E_MODULE_FM', 1, {}, 'frontmatter with type: module and created', 'start the file with --- type: module, created: YYYY-MM-DD ---')); return { errors } }
  const f = Object.fromEntries(Object.entries(fm.fields).map(([k, v]) => [k, unquote(v.replace(/\s+#.*$/, ''))]))
  if (f['type'] !== 'module') errors.push(issue('E_MODULE_FM', fm.lineOf['type'] ?? 1, { found: f['type'] ?? '' }, 'type: module', 'set `type: module` in the frontmatter'))
  const def: ModuleDef = { path, dir: moduleDirOf(path), fields: [], rules: 0, tier: 'hint' }
  if (f['doc_type']) def.docType = f['doc_type']
  if (f['shard']) def.shard = f['shard']

  const lines = body.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  let section: 'fields' | 'rules' | null = null
  let fence: string | null = null
  for (let i = fm.end + 1; i < lines.length; i++) {
    const raw = lines[i] ?? ''
    const ln = i + 1
    const fenceM = /^\s*(`{3,}|~{3,})/.exec(raw)
    if (fenceM) { fence = fence === null ? fenceM[1]!.charAt(0) : fence === fenceM[1]!.charAt(0) ? null : fence; continue }
    if (fence !== null) continue
    const h = /^(#{1,6})\s+(.*?)\s*$/.exec(raw)
    if (h) {
      if (h[1]!.length === 1) { section = null; continue }                // the title
      const name = h[2]!.toLowerCase()
      if (h[1]!.length === 2) {
        if (name === 'fields' || name === 'rules') section = name
        else { section = null; errors.push(issue('E_MODULE_SECTION_UNKNOWN', ln, { heading: h[2]! }, 'only "## fields" and "## rules" sections', 'rename or remove this heading')) }
      }
      continue
    }
    const item = /^\s*[-*]\s+(.*)$/.exec(raw)
    if (!item || section === null) continue
    if (section === 'rules') { def.rules++; continue }
    const m = /^([^:\s]+)\s*:\s*([A-Za-z]+)\s*(!)?\s*(?:\{(.*)\})?\s*$/.exec(item[1]!)
    if (!m) { errors.push(issue('E_MODULE_LINE_FORMAT', ln, { line: item[1]!.slice(0, 80) }, '- <key>: <type> [!] [{options}]', 'write the field as e.g. `- status: enum ! {values: a|b}`')); continue }
    const key = m[1]!, type = m[2]!
    if (!KEY_RE.test(key)) { errors.push(issue('E_MODULE_LINE_FORMAT', ln, { key }, 'a key matching ^[a-z][a-z0-9_]{0,31}$', 'rename the field key')); continue }
    if (RESERVED.has(key)) { errors.push(issue('E_FIELD_RESERVED', ln, { key }, 'a key that is not reserved', `rename "${key}" (reserved: ${[...RESERVED].join(' ')})`)); continue }
    if (def.fields.some((x) => x.key === key)) { errors.push(issue('E_FIELD_DUP', ln, { key }, 'each field declared once', `remove the duplicate "${key}"`)); continue }
    if (!FIELD_TYPES.has(type)) { errors.push(issue('E_FIELD_TYPE', ln, { key, type }, `a type of: ${[...FIELD_TYPES].join(' ')}`, 'use one of the listed types')); continue }
    const fd: FieldDef = { key, type, required: m[3] === '!', unique: false, line: ln }
    let bad = false
    for (const opt of splitOptions(m[4] ?? '')) {
      const o = /^([A-Za-z!_]+)\s*(?::\s*(.*))?$/.exec(opt)
      const name = o?.[1] ?? ''
      const val = unquote(o?.[2] ?? '')
      if (!o || (!OPTION_KEYS.has(name) && name !== '!')) { errors.push(issue('E_FIELD_OPT', ln, { key, option: opt.slice(0, 40) }, `options of: ${[...OPTION_KEYS].join(' ')}`, 'remove or fix the option')); bad = true; break }
      if (name === '!') fd.required = true
      else if (name === 'unique') fd.unique = o[2] === undefined || val === 'true'
      else if (name === 'int') fd.int = o[2] === undefined || val === 'true'
      else if (name === 'min' || name === 'max') {
        const n = Number(val)
        if (val === '' || !Number.isFinite(n)) { errors.push(issue('E_FIELD_OPT', ln, { key, option: name, value: val }, `${name} is a number`, `give ${name} a numeric value`)); bad = true; break }
        fd[name] = n
      } else if (name === 'values') {
        fd.values = val.split('|').map((v) => v.trim()).filter(Boolean)
        if (fd.values.length === 0 || fd.values.length > MODULE_MAX_VALUES) { errors.push(issue('E_MODULE_LIMIT', ln, { limit: 'values', max: MODULE_MAX_VALUES }, `1..${String(MODULE_MAX_VALUES)} enum values separated by |`, 'fix the values list')); bad = true; break }
      }
    }
    if (bad) continue
    if (fd.type === 'enum' && !fd.values) { errors.push(issue('E_FIELD_OPT', ln, { key, option: 'values' }, 'an enum field lists its values', 'add `{values: a|b|c}`')); continue }
    def.fields.push(fd)
  }
  if (def.fields.length > MODULE_MAX_FIELDS) errors.push(issue('E_MODULE_LIMIT', 1, { limit: 'fields', max: MODULE_MAX_FIELDS }, `at most ${String(MODULE_MAX_FIELDS)} fields`, 'remove fields'))
  def.tier = def.rules > 0 || def.fields.some((x) => x.required || x.unique || x.values !== undefined || x.min !== undefined || x.max !== undefined || x.int === true) ? 'validating' : 'hint'
  return { def, errors }
}

/** `_module.md` candidates of a document path, nearest first (the vault root has no module). */
export function moduleCandidates(docPath: string): string[] {
  const parts = docPath.split('/'); parts.pop()
  const out: string[] = []
  for (let n = parts.length; n >= 1; n--) out.push(`${parts.slice(0, n).join('/')}/${MODULE_FILE}`)
  return out
}

const stripValue = (raw: string): string => unquote(raw.replace(/\s+#.*$/, '')).trim()
/** Frontmatter value of `key` (undefined when absent / no frontmatter). */
export function fmValue(body: string, key: string): string | undefined {
  const fm = parseFrontmatter(body)
  return fm !== null && !('unclosed' in fm) && Object.hasOwn(fm.fields, key) ? stripValue(fm.fields[key]!) : undefined
}

/** Per-field problems of one document body against a validating module. Pure. `clash(key, value)` answers which other document already uses a `unique` value (see `uniqueClashes`). */
export function checkAgainstModule(def: ModuleDef, docPath: string, body: string, clash?: (key: string, value: string) => string | undefined): CommitIssue[] {
  if (def.tier !== 'validating') return []
  const base = docPath.split('/').pop() ?? ''
  if (base === 'AGENTS.md' || base === MODULE_FILE) return []
  const fm = parseFrontmatter(body)
  const fields = fm !== null && !('unclosed' in fm) ? fm.fields : {}
  const lineOf = fm !== null && !('unclosed' in fm) ? fm.lineOf : {}
  if (def.docType !== undefined && stripValue(fields['type'] ?? '') !== def.docType) return []
  const out: CommitIssue[] = []
  for (const f of def.fields) {
    const has = Object.hasOwn(fields, f.key)
    const raw = has ? stripValue(fields[f.key]!) : ''
    const line = lineOf[f.key] ?? 1
    if (!has || raw === '') {
      if (f.required) out.push(issue('E_FIELD_REQUIRED', 1, { path: docPath, field: f.key, module: def.path }, `frontmatter field "${f.key}" is required by ${def.path}`, `add \`${f.key}: <${f.type}>\` to the frontmatter`))
      continue
    }
    if (f.type === 'enum' && f.values && !f.values.includes(raw)) out.push(issue('E_FIELD_VALUE', line, { path: docPath, field: f.key, value: raw, allowed: f.values.join('|') }, `"${f.key}" is one of ${f.values.join(' | ')}`, `change ${f.key} to one of: ${f.values.join(', ')}`))
    else if (f.type === 'number' || f.min !== undefined || f.max !== undefined || f.int === true) {
      const n = Number(raw)
      if (!Number.isFinite(n)) out.push(issue('E_FIELD_VALUE', line, { path: docPath, field: f.key, value: raw }, `"${f.key}" is a number`, `write a number for ${f.key}`))
      else if (f.int === true && !Number.isInteger(n)) out.push(issue('E_FIELD_VALUE', line, { path: docPath, field: f.key, value: raw }, `"${f.key}" is an integer`, `use a whole number for ${f.key}`))
      else if (f.min !== undefined && n < f.min) out.push(issue('E_FIELD_VALUE', line, { path: docPath, field: f.key, value: raw, min: f.min }, `"${f.key}" >= ${String(f.min)}`, `raise ${f.key} to at least ${String(f.min)}`))
      else if (f.max !== undefined && n > f.max) out.push(issue('E_FIELD_VALUE', line, { path: docPath, field: f.key, value: raw, max: f.max }, `"${f.key}" <= ${String(f.max)}`, `lower ${f.key} to at most ${String(f.max)}`))
    }
    if (f.unique && clash) {
      const other = clash(f.key, raw)
      if (other !== undefined) out.push(issue('E_FIELD_VALUE', line, { path: docPath, field: f.key, value: raw, reason: 'unique', other }, `"${f.key}" is unique within ${def.dir}/ ("${other}" already uses "${raw}")`, `choose a different ${f.key}`))
    }
  }
  return out
}

/** Load the nearest `_module.md` for each path (DB, overridden by the pending writes/deletes of the same commit). */
export async function loadModules(q: DocQ, paths: string[], pending: { writes: Map<string, string>; deletes: Set<string> }): Promise<Map<string, ModuleDef | undefined>> {
  const cand = [...new Set(paths.flatMap(moduleCandidates))]
  const bodies = new Map<string, string>()
  if (cand.length > 0) for (const r of (await q.query<{ path: string; body: string }>('SELECT path, body FROM documents WHERE path = ANY($1::text[])', [cand])).rows) bodies.set(r.path, r.body)
  for (const [p, b] of pending.writes) if (isModulePath(p)) bodies.set(p, b)
  for (const p of pending.deletes) bodies.delete(p)
  const parsed = new Map<string, ModuleDef | undefined>()
  for (const [p, b] of bodies) parsed.set(p, parseModule(p, b).def)
  const out = new Map<string, ModuleDef | undefined>()
  for (const p of paths) {
    let found: ModuleDef | undefined
    for (const c of moduleCandidates(p)) if (bodies.has(c)) { found = parsed.get(c); break }       // nearest module file wins even if it is broken (then: no def, no checks)
    out.set(p, found)
  }
  return out
}

/** Existing documents under `dir/` (not in `exclude`) whose frontmatter `key` equals one of `values`; map value -> first path. Scans at most 5000 documents of the module. */
export async function uniqueClashes(q: DocQ, def: ModuleDef, key: string, values: string[], exclude: string[], opts: { excludeSealed?: boolean } = {}): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (values.length === 0) return out
  const like = def.dir.replace(/[\\%_]/g, (m) => '\\' + m) + '/%'
  const visClause = opts.excludeSealed ? ` AND agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'` : ''
  const r = await q.query<{ path: string; body: string }>(
    `SELECT path, body FROM documents WHERE path LIKE $1 ESCAPE '\\' AND NOT (path = ANY($2::text[]))${visClause} ORDER BY path COLLATE "C" LIMIT 5000`, [like, exclude])
  const want = new Set(values)
  for (const row of r.rows) {
    const base = row.path.split('/').pop() ?? ''
    if (base === 'AGENTS.md' || base === MODULE_FILE) continue
    const fm = parseFrontmatter(row.body)
    if (fm === null || 'unclosed' in fm || !Object.hasOwn(fm.fields, key)) continue
    const v = stripValue(fm.fields[key]!)
    if (want.has(v) && !out.has(v)) out.set(v, row.path)
  }
  return out
}
