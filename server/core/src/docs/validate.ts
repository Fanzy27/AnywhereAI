/** M step of the commit chain: Markdown parse + per-type validation. Wraps @anywhereai/docs `validate` (frontmatter, workbench, nav, todos, events, fixed sections) and adds the generic checks. Own work. */
import { validate, parseFrontmatter, fenceOpen, fenceClose, MAX_SEGMENTS, isHtmlDocPath, type Issue } from '@anywhereai/docs'
import { isCorePath } from './paths.ts'
import type { CommitIssue } from './types.ts'

export interface ValidateOpts { source: 'human' | 'agent' | 'sync'; hasDir?: (dir: string) => boolean }
export const MAX_FRONTMATTER_BYTES = 32 * 1024

const fill = (i: Issue): CommitIssue => ({
  code: i.code, line: i.line, params: i.params,
  expected: i.expected ?? `the document satisfies rule ${i.code}`,
  fix: i.fix ?? `correct line ${String(i.line)} (${i.code}) and write again`,
})

const DANGEROUS_TAG = /<\s*\/?\s*(script|iframe|object|embed|style|link|meta|base|form|svg|math|frame|frameset)\b/i
const EVENT_ATTR = /<[a-z][^>]*[\s/]on[a-z]+\s*=/i
const SCRIPT_URL = /(?:\]\(|href\s*=\s*["']?|src\s*=\s*["']?)\s*(?:(?:javascript|vbscript)\s*:|data\s*:\s*text\/html\b)/i

/** Raw HTML that could run script when a client renders the document. Skips frontmatter, fenced code, inline code and single-line `<!-- ... -->` comments. */
export function findHtmlInjection(body: string): CommitIssue[] {
  const out: CommitIssue[] = []
  const lines = body.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  let i = 0
  if ((lines[0] ?? '').replace(/^\uFEFF/, '').trim() === '---') { const end = lines.findIndex((l, k) => k > 0 && l.trim() === '---'); i = end < 0 ? 0 : end + 1 }
  let fence: { len: number; char: '`' | '~' } | null = null
  let comment = false
  for (; i < lines.length; i++) {
    const raw = lines[i] ?? ''
    if (fence !== null) { if (fenceClose(raw, fence.len, fence.char)) fence = null; continue }
    const fo = fenceOpen(raw)
    if (fo) { fence = { len: fo.len, char: fo.char }; continue }
    let t = raw.replace(/`[^`]*`/g, '')
    if (comment) { const e = t.indexOf('-->'); if (e < 0) continue; t = t.slice(e + 3); comment = false }
    t = t.replace(/<!--.*?-->/g, '')
    const open = t.indexOf('<!--')
    if (open >= 0) { t = t.slice(0, open); comment = true }
    const m = DANGEROUS_TAG.exec(t)
    const hit = m ? `<${m[1]?.toLowerCase() ?? ''}>` : EVENT_ATTR.test(t) ? 'on*= attribute' : SCRIPT_URL.test(t) ? 'script URL' : undefined
    if (hit) out.push({ code: 'E_HTML_INJECTION', line: i + 1, params: { found: hit }, expected: 'plain Markdown without raw script-capable HTML', fix: `remove the ${hit} from line ${String(i + 1)} (use Markdown syntax instead)` })
  }
  return out
}

/** All issues of one document body, sorted by line. Unknown `type` values are fine outside the core directories (custom-modules §1.4). */
export function validateDocBody(path: string, body: string, o: ValidateOpts): CommitIssue[] {
  const out: CommitIssue[] = []
  if (body.includes('\u0000')) return [{ code: 'E_BODY_INVALID', line: 1, params: { reason: 'NUL' }, expected: 'text without NUL characters', fix: 'remove the NUL characters' }]
  const segs = path.split('/').length
  if (segs > MAX_SEGMENTS) out.push({ code: 'E_TREE_DEPTH', line: 1, params: { segments: segs, max: MAX_SEGMENTS }, expected: `at most ${String(MAX_SEGMENTS)} path segments`, fix: 'flatten the path' })

  const core = isCorePath(path)
  if (isHtmlDocPath(path)) {
    const lower = path.toLowerCase()
    if (lower === 'system' || lower.startsWith('system/')) {
      out.push({
        code: 'E_CORE_LOCKED',
        line: 1,
        params: { path, root: 'system', lock: 'system' },
        expected: 'HTML documents cannot be placed inside system/',
        fix: 'save the HTML document outside system/ (for example under notes/ or projects/)',
      })
    }
    return out
  }
  const fm = parseFrontmatter(body)
  if (fm && !('unclosed' in fm)) {
    if ((fm.byteLength ?? 0) > MAX_FRONTMATTER_BYTES) {
      out.push({
        code: 'E_FM_LIMIT',
        line: 1,
        params: { bytes: fm.byteLength ?? 0, max: MAX_FRONTMATTER_BYTES },
        expected: `frontmatter block at most ${String(MAX_FRONTMATTER_BYTES)} bytes`,
        fix: 'move large text out of YAML frontmatter into the Markdown body',
      })
    }
    for (const s of fm.syntaxErrors ?? []) {
      out.push({
        code: 'E_FM_SYNTAX',
        line: s.line,
        params: { detail: s.detail },
        expected: 'valid YAML frontmatter key: value lines between --- delimiters',
        fix: `fix or remove the malformed YAML frontmatter line ${String(s.line)}`,
      })
    }
    for (const d of fm.duplicates ?? []) {
      out.push({
        code: 'E_FM_DUP',
        line: d.line,
        params: { key: d.key, first: d.first },
        expected: `frontmatter key "${d.key}" appears only once`,
        fix: `remove the duplicate "${d.key}" key on line ${String(d.line)} (first defined on line ${String(d.first)})`,
      })
    }
  }
  const base = validate(body, o.hasDir ? { path, source: o.source, receipts: [], getBody: () => undefined, hasDir: o.hasDir } : undefined)
  for (const i of base) {
    if (i.code === 'E_GUIDE_UNREAD') continue                                   // G step owns this
    if (i.code === 'E_FM_TYPE' && !(core && o.source === 'agent')) continue     // unknown types: accepted (note-like) except agent writes in core dirs
    out.push(fill(i))
  }
  const html = findHtmlInjection(body)
  const wbHtml = base.some((i) => i.code === 'E_WB_HTML')
  if (!wbHtml) out.push(...html)

  const seen = new Set<string>()
  return out.filter((i) => { const k = `${i.code}:${String(i.line)}:${JSON.stringify(i.params)}`; if (seen.has(k)) return false; seen.add(k); return true }).sort((a, b) => a.line - b.line)
}
