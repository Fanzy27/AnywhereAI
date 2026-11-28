// The navigation config as a Markdown document (path `system/nav`, frontmatter `type: nav`). Spec: platform/docs/custom-modules.md §2.
// Pure functions, no React. Errors are structured like pages/docs/validate.ts: { code, line, params, expected, fix } (expected / fix are
// English prose for agents; the docs page localizes by code: docs.err.<CODE>.{msg,expect,fix}).
//
//   ---
//   type: nav
//   created: 2026-11-20
//   ---
//   # 导航
//
//   ## core                # core directories: always in the nav; only label / icon / order / area may change
//   - inbox {order: 10}
//
//   ## mounted             # every other top-level directory appears in the nav only when it is listed here
//   - books {label: 读书, label_en: Books, icon: book-open, order: 120, area: knowledge}
//
// Lines the parser cannot make sense of are reported AND written back verbatim (`serializeNav` never drops text).
import type { DocNode, Lang } from './types.ts'

export const NAV_PATH = 'system/nav'

/** §1.3: the core directories that `## core` must list. `system` is always shown but is reserved (never listed). */
export const CORE_DIRS = ['inbox', 'journal', 'calendar', 'projects', 'people'] as const
export const SYSTEM_DIR = 'system'
export const CORE_ORDER: Record<string, number> = { inbox: 10, journal: 20, calendar: 30, projects: 40, people: 60, system: 90 }
/** Directories the app itself manages; they are always in the nav (user notes created in the Docs page). */
export const APP_DIRS = ['my-notes'] as const

/** Must stay in sync with the static lucide imports in pages/docs/navIcons.ts. */
export const NAV_ICONS = ['folder', 'book-open', 'dumbbell', 'flask-conical', 'code', 'graduation-cap', 'notebook', 'heart', 'briefcase', 'lightbulb', 'wallet', 'plane', 'users', 'star'] as const
export const NAV_AREAS = ['projects', 'knowledge', 'life', 'journal', 'inbox'] as const
export const NAV_LIMITS = { mounted: 30, docChars: 8000, labelChars: 20, orderMax: 999 } as const
const SETTING_KEYS = ['label', 'label_en', 'icon', 'order', 'area'] as const

export type NavIssueCode =
  | 'E_FM_MISSING' | 'E_FM_UNCLOSED' | 'E_NAV_TYPE' | 'E_NAV_SECTION_UNKNOWN' | 'E_NAV_ITEM_FORMAT' | 'E_NAV_DIR_MISSING'
  | 'E_NAV_DUP' | 'E_NAV_CORE_REMOVED' | 'E_NAV_CORE_PATH' | 'E_NAV_SETTING_KEY' | 'E_NAV_SETTING_VALUE' | 'E_NAV_ICON'
  | 'E_NAV_RESERVED' | 'E_NAV_LIMIT'
export interface NavIssue { code: NavIssueCode; line: number; params: Record<string, string | number>; expected: string; fix: string }

export interface NavEntry { dir: string; label?: string; label_en?: string; icon?: string; order?: number; area?: string; line: number }
/** One line of a section: a parsed entry, or text that is kept verbatim (blank lines, comments, quotes, lines with errors). */
export type NavItem = { kind: 'entry'; entry: NavEntry } | { kind: 'raw'; text: string }
export interface ParsedNav { head: string[]; core: NavItem[]; mounted: NavItem[]; errors: NavIssue[]; hasCore: boolean; hasMounted: boolean; tail: string[] }

const ITEM_RE = /^\s*[-*]\s+([^\s{]+)\s*(\{[^}]*\})?\s*$/
const FENCE_ANY = /^\s*(`{3,})/

const parseValue = (raw: string): string | number => { const v = raw.trim(); return /^-?\d+$/.test(v) ? Number(v) : v.replace(/^(['"])(.*)\1$/, '$2') }
const fmtVal = (v: string | number) => (typeof v === 'string' && !/^[\w.-]+$/.test(v) ? JSON.stringify(v) : String(v))
const entryLine = (e: NavEntry) => {
  const kv = SETTING_KEYS.filter((k) => e[k] !== undefined).map((k) => `${k}: ${fmtVal(e[k] as string | number)}`)
  return `- ${e.dir}${kv.length ? ` {${kv.join(', ')}}` : ''}`
}

export function parseNav(md: string): ParsedNav {
  const errors: NavIssue[] = []
  const err = (code: NavIssueCode, line: number, params: NavIssue['params'], expected: string, fix: string) => errors.push({ code, line, params, expected, fix })
  const over = md.length > NAV_LIMITS.docChars
  if (over) err('E_NAV_LIMIT', 1, { what: 'chars', max: NAV_LIMITS.docChars }, `the document is at most ${NAV_LIMITS.docChars} characters`, 'Shorten it')
  const lines = (over ? md.slice(0, NAV_LIMITS.docChars) : md).replace(/\r\n?/g, '\n').split('\n')
  const out: ParsedNav = { head: [], core: [], mounted: [], errors, hasCore: false, hasMounted: false, tail: [] }

  let i = 0
  if (lines[0]?.trim() !== '---') err('E_FM_MISSING', 1, {}, 'the document starts with a --- frontmatter block', 'Add "---\\ntype: nav\\ncreated: YYYY-MM-DD\\n---" at the top')
  else {
    let closed = false
    for (i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') { closed = true; i++; break }
      const m = lines[i].match(/^type\s*:\s*([^#]*?)\s*(?:#.*)?$/)
      if (m && m[1] !== 'nav') err('E_NAV_TYPE', i + 1, { value: m[1] }, 'type: nav', 'Change the line to "type: nav"')
    }
    if (!closed) { err('E_FM_UNCLOSED', 1, {}, 'the frontmatter ends with a --- line', 'Add a closing ---'); i = lines.length }
  }

  let section: 'core' | 'mounted' | 'unknown' | null = null
  let fence = 0, headEnd = false
  const seen = new Map<string, number>()
  const headLines: string[] = lines.slice(0, i)
  const checkEntry = (sec: 'core' | 'mounted', dir: string, rawSettings: string | undefined, ln: number): NavEntry | null => {
    const bad = (code: NavIssueCode, params: NavIssue['params'], expected: string, fix: string) => { err(code, ln, params, expected, fix); return null }
    if (dir.includes('/')) return bad('E_NAV_ITEM_FORMAT', { found: dir.slice(0, 30) }, 'a single top-level directory name (sub-directories appear under their parent automatically)', 'Write the top-level directory only, e.g. "- books"')
    if (dir === SYSTEM_DIR || dir.startsWith('.') || dir.startsWith('_')) return bad('E_NAV_RESERVED', { dir }, 'a visible top-level directory that is not "system" and does not start with "." or "_"', 'Remove this line')
    const isCore = (CORE_DIRS as readonly string[]).includes(dir)
    if (sec === 'core' && !isCore) return bad('E_NAV_CORE_PATH', { dir, section: 'core' }, `"## core" lists only: ${CORE_DIRS.join(', ')}`, 'Move this line to "## mounted"')
    if (sec === 'mounted' && isCore) return bad('E_NAV_CORE_PATH', { dir, section: 'mounted' }, 'core directories are listed under "## core", never under "## mounted"', 'Move this line to "## core"')
    if (seen.has(dir)) return bad('E_NAV_DUP', { dir, first: seen.get(dir)! }, 'each directory appears once', `Remove this line or the one on line ${seen.get(dir)}`)
    seen.set(dir, ln)
    const e: NavEntry = { dir, line: ln }
    let ok = true
    const inner = rawSettings ? rawSettings.slice(1, -1).trim() : ''
    for (const pair of inner ? inner.split(',') : []) {
      const kv = pair.match(/^\s*([A-Za-z_]\w*)\s*:\s*(\S.*?)\s*$/)
      if (!kv) { err('E_NAV_ITEM_FORMAT', ln, { found: pair.trim() || '∅' }, 'inside {…}: comma separated "key: value"', 'Write {label: 读书, order: 120}'); ok = false; continue }
      const key = kv[1], val = parseValue(kv[2])
      if (!(SETTING_KEYS as readonly string[]).includes(key)) { err('E_NAV_SETTING_KEY', ln, { dir, key, list: SETTING_KEYS.join(', ') }, `settings: ${SETTING_KEYS.join(', ')}`, 'Use a listed key or drop the setting'); ok = false; continue }
      if (key === 'icon') {
        if (typeof val !== 'string' || !(NAV_ICONS as readonly string[]).includes(val)) { err('E_NAV_ICON', ln, { dir, value: String(val), list: NAV_ICONS.join(', ') }, `icon is one of: ${NAV_ICONS.join(', ')}`, 'Use an icon from the list (default folder)'); ok = false } else e.icon = val
      } else if (key === 'order') {
        if (typeof val !== 'number' || val < 0 || val > NAV_LIMITS.orderMax) { err('E_NAV_SETTING_VALUE', ln, { dir, key, value: String(val), expect: `an integer 0–${NAV_LIMITS.orderMax}` }, `order is an integer 0–${NAV_LIMITS.orderMax} (default 100)`, 'Set order to an integer in range'); ok = false } else e.order = val
      } else if (key === 'area') {
        if (typeof val !== 'string' || !(NAV_AREAS as readonly string[]).includes(val)) { err('E_NAV_SETTING_VALUE', ln, { dir, key, value: String(val), expect: NAV_AREAS.join(' | ') }, `area is one of ${NAV_AREAS.join(' | ')} (default knowledge)`, 'Set area to a listed value'); ok = false } else e.area = val
      } else {
        const s = String(val)
        if (!s || s.length > NAV_LIMITS.labelChars) { err('E_NAV_SETTING_VALUE', ln, { dir, key, value: s.slice(0, 24) || '∅', expect: `1–${NAV_LIMITS.labelChars} characters` }, `${key} is 1–${NAV_LIMITS.labelChars} characters`, `Shorten ${key}`); ok = false } else e[key as 'label' | 'label_en'] = s
      }
    }
    if (sec === 'mounted' && ok && !e.label) { err('E_NAV_SETTING_VALUE', ln, { dir, key: 'label', value: '∅', expect: `1–${NAV_LIMITS.labelChars} characters` }, 'a mounted directory needs a label', `Write "- ${dir} {label: …}"`); ok = false }
    return ok ? e : null
  }

  for (; i < lines.length; i++) {
    const raw = lines[i], ln = i + 1
    if (fence) { if (/^\s*(`{3,})\s*$/.test(raw) && raw.trim().length >= fence) fence = 0; if (section === 'core' || section === 'mounted') out[section].push({ kind: 'raw', text: raw }); else (headEnd ? out.tail : headLines).push(raw); continue }
    const f = FENCE_ANY.exec(raw)
    if (f) { fence = f[1].length; if (section === 'core' || section === 'mounted') out[section].push({ kind: 'raw', text: raw }); else (headEnd ? out.tail : headLines).push(raw); continue }
    const h2 = raw.match(/^##\s+(.+?)\s*$/)
    if (h2) {
      headEnd = true
      const name = h2[1].toLowerCase()
      if (name === 'core' || name === 'mounted') {
        if ((name === 'core' && out.hasCore) || (name === 'mounted' && out.hasMounted)) { err('E_NAV_SECTION_UNKNOWN', ln, { name: h2[1] }, 'each of "## core" and "## mounted" appears at most once', 'Merge the duplicate section'); section = 'unknown' }
        else { section = name; if (name === 'core') out.hasCore = true; else out.hasMounted = true }
      } else { section = 'unknown'; err('E_NAV_SECTION_UNKNOWN', ln, { name: h2[1] }, 'only two level-2 headings: "## core" and "## mounted"', 'Rename the heading or delete the section') }
      if (section === 'unknown') out.tail.push(raw)
      continue
    }
    if (section === 'core' || section === 'mounted') {
      const item = out[section]
      if (!raw.trim() || /^\s*(>|<!--|#)/.test(raw)) { item.push({ kind: 'raw', text: raw }); continue }
      const m = ITEM_RE.exec(raw)
      if (!m) { err('E_NAV_ITEM_FORMAT', ln, { found: raw.trim().slice(0, 30) }, 'a line is "- <top-level directory> [{key: value, …}]"', 'Write e.g. "- books {label: 读书, order: 120}"'); item.push({ kind: 'raw', text: raw }); continue }
      const e = checkEntry(section, m[1], m[2], ln)
      if (e) item.push({ kind: 'entry', entry: e }); else item.push({ kind: 'raw', text: raw })
    } else if (!headEnd) headLines.push(raw)
    else out.tail.push(raw)
  }
  out.head = headLines
  if (out.hasMounted && out.mounted.filter((x) => x.kind === 'entry').length > NAV_LIMITS.mounted) err('E_NAV_LIMIT', 1, { what: 'mounted', max: NAV_LIMITS.mounted }, `at most ${NAV_LIMITS.mounted} mounted directories`, 'Remove some lines')
  const listed = new Set(out.core.filter((x): x is Extract<NavItem, { kind: 'entry' }> => x.kind === 'entry').map((x) => x.entry.dir))
  for (const c of CORE_DIRS) if (!listed.has(c) && !seen.has(c)) err('E_NAV_CORE_REMOVED', 1, { dir: c }, `"## core" lists all core directories: ${CORE_DIRS.join(', ')}`, `Add "- ${c}" under "## core"`)
  return out
}

export interface NavCtx {
  /** true when the directory exists in the vault with at least one document or sub-directory; omitted = the check is skipped */
  hasDir?: (dir: string) => boolean
}

/** Everything wrong with a nav document (pure). */
export function validateNav(md: string, ctx: NavCtx = {}): NavIssue[] {
  const p = parseNav(md)
  const errs = [...p.errors]
  if (ctx.hasDir) for (const it of p.mounted) if (it.kind === 'entry' && !ctx.hasDir(it.entry.dir))
    errs.push({ code: 'E_NAV_DIR_MISSING', line: it.entry.line, params: { dir: it.entry.dir }, expected: 'a top-level directory that exists in the vault', fix: `create \`${it.entry.dir}/\` with at least one document, or correct the name` })
  return errs.sort((a, b) => a.line - b.line)
}

const entries = (items: NavItem[]) => items.flatMap((x) => (x.kind === 'entry' ? [x.entry] : []))

/** Document -> Markdown. With `prev` the title / intro / extra frontmatter before the first `## ` is kept; every item (also unparsed ones) is written back. */
export function serializeNav(nav: ParsedNav, prev?: string, lang: Lang = 'zh'): string {
  const head = prev !== undefined ? nav.head.slice() : INTRO(lang)
  while (head.length && !head[head.length - 1].trim()) head.pop()
  const body = (name: string, items: NavItem[]) => [`## ${name}`, ...items.map((x) => (x.kind === 'entry' ? entryLine(x.entry) : x.text))]
  const trim = (a: string[]) => { while (a.length && !a[a.length - 1].trim()) a.pop(); return a }
  const sections = [trim(body('core', nav.core)), ...(nav.hasMounted || nav.mounted.length ? [trim(body('mounted', nav.mounted))] : [])]
  const tail = trim(nav.tail.slice())
  return [...head, '', ...sections.flatMap((s, k) => (k ? ['', ...s] : s)), ...(tail.length ? ['', ...tail] : []), ''].join('\n')
}

const INTRO = (lang: Lang) => [
  '---', 'type: nav', 'created: 2026-11-18', '---', '# ' + (lang === 'zh' ? '导航' : 'Navigation'), '',
  lang === 'zh' ? '> 核心目录始终存在，下面只调整显示；新目录必须在 `## mounted` 里列出才会出现在导航里。改这篇文档需要你确认。'
    : '> Core directories are always shown; the lines below only adjust how. A new directory appears in the navigation only when it is listed under `## mounted`. Changing this document needs your confirmation.',
]

/** The seeded `system/nav`: the core directories only, nothing mounted. */
export function defaultNavText(lang: Lang = 'zh', mounted: Array<Partial<NavEntry> & { dir: string }> = []): string {
  const core: NavItem[] = CORE_DIRS.map((dir) => ({ kind: 'entry', entry: { dir, order: CORE_ORDER[dir], line: 0 } }))
  const mnt: NavItem[] = mounted.map((m) => ({ kind: 'entry', entry: { line: 0, ...m } }))
  return serializeNav({ head: [], core, mounted: mnt, errors: [], hasCore: true, hasMounted: true, tail: [] }, undefined, lang)
}

/* ---------------------------------------------------------------- applying it to the tree */

export interface NavView {
  /** false = the document is broken or missing: the default (core only) is in effect */
  ok: boolean
  /** dir -> how it shows; core + system + app dirs + mounted */
  shown: Map<string, { label?: string; label_en?: string; icon?: string; order: number; area?: string; core: boolean }>
  errors: NavIssue[]
}

/** `nav` text (or undefined) -> what the navigation shows. A document with errors falls back to the default (spec §2.2). DIR_MISSING does not count. */
export function navView(md: string | undefined): NavView {
  const parsed = md === undefined ? null : parseNav(md)
  const errors = parsed?.errors ?? []
  const ok = !!parsed && errors.length === 0
  const shown: NavView['shown'] = new Map()
  const base = ok ? parsed : parseNav(defaultNavText('en'))
  for (const c of CORE_DIRS) shown.set(c, { order: CORE_ORDER[c], core: true })
  shown.set(SYSTEM_DIR, { order: CORE_ORDER.system, core: true })
  for (const d of APP_DIRS) shown.set(d, { order: 200, core: false })
  for (const e of entries(base.core)) shown.set(e.dir, { ...shown.get(e.dir), label: e.label, label_en: e.label_en, icon: e.icon, area: e.area, order: e.order ?? CORE_ORDER[e.dir] ?? 100, core: true })
  for (const e of entries(base.mounted)) shown.set(e.dir, { label: e.label, label_en: e.label_en, icon: e.icon, area: e.area, order: e.order ?? 100, core: false })
  return { ok: md === undefined ? true : ok, shown, errors }
}

export const topDir = (path: string) => path.split('/')[0]
export const isMounted = (view: NavView, path: string) => view.shown.has(topDir(path))

export interface ApplyNavOpts {
  /** When true, hide top-level folders not listed in `system/nav`. Default false so the sidebar mirrors all real vault directories 1:1. */
  onlyMounted?: boolean
}

/**
 * The navigation tree: orders and labels top-level folders according to `system/nav` (core, system, mounted).
 * By default every real top-level directory is kept visible (unlisted directories follow configured ones alphabetically),
 * so the sidebar always stays aligned with the physical vault directory tree. Pass `{ onlyMounted: true }` for legacy filtering.
 */
export function applyNav(docs: DocNode[], view: NavView, lang: Lang, opts: ApplyNavOpts = {}): DocNode[] {
  const rank = (n: DocNode) => {
    if (n.type !== 'folder') return 1000
    const entry = view.shown.get(n.path)
    if (entry) return entry.order
    return 500
  }
  const title = (n: DocNode) => { const s = view.shown.get(n.path); return (lang === 'en' ? s?.label_en ?? s?.label : s?.label) ?? n.title }
  return docs
    .filter((n) => !opts.onlyMounted || n.type !== 'folder' || view.shown.has(n.path))
    .map((n) => (n.type === 'folder' && view.shown.get(n.path)?.label ? { ...n, title: title(n) } : n))
    .map((n, i) => ({ n, i }))
    .sort((a, b) => rank(a.n) - rank(b.n) || (rank(a.n) === 1000 ? a.i - b.i : a.n.title.localeCompare(b.n.title)))
    .map((x) => x.n)
}
