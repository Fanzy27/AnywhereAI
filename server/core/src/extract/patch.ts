/**
 * Markdown patch application for approved candidates (design §4). Own work.
 * Only line/section level edits: never a whole-document rewrite. The result is still validated by docs.commit(),
 * so a malformed patch can never reach the document store.
 */
import { appendTodo, findSection, serializeTodo, type TodoItem } from '@anywhereai/docs'
import type { PatchOpSchema, DocTargetSchema } from '@anywhereai/protocol'
import type { z } from 'zod'

export type PatchOp = z.infer<typeof PatchOpSchema>
export type DocTarget = z.infer<typeof DocTargetSchema>

export interface PatchIssue { code: string; message: string; hint: string }
export type PatchResult = { ok: true; body: string } | { ok: false; issue: PatchIssue }

const fail = (code: string, message: string, hint: string): PatchResult => ({ ok: false, issue: { code, message, hint } })

/** Heading text → the variants `findSection` expects (no leading #s, no trailing comment). */
const headingVariants = (section: string): string[] =>
  section.split('|').map((s) => s.replace(/^\s*#+\s*/, '').replace(/\s*<!--.*$/, '').trim()).filter((s) => s !== '')

/** Insert text at the end of a section (before the next heading of the same or higher level). */
function appendToSection(md: string, section: string, text: string): PatchResult {
  const variants = headingVariants(section)
  const sec = findSection(md, variants)
  if (sec === null) return fail('E_SECTION_NOT_FOUND', `文档里找不到章节「${section}」`, '改选一个已存在的章节，或改成为该文档创建新章节的候选')
  const lines = md.split('\n')
  // walk back from the section end to the last non-blank line
  let at = sec.end
  while (at > sec.head + 1 && (lines[at - 1] ?? '').trim() === '') at--
  const block = text.replace(/\s+$/, '').split('\n')
  if (at <= sec.head + 1) block.unshift('')
  lines.splice(at, 0, ...block)
  return { ok: true, body: lines.join('\n') }
}

/** Append text to the end of the document (always at least one blank line before it). */
function appendToDocument(md: string, text: string): PatchResult {
  const body = md.replace(/\s+$/, '')
  return { ok: true, body: body === '' ? text.trim() + '\n' : body + '\n\n' + text.trim() + '\n' }
}

/** Set (or add) a frontmatter field. */
function setFrontmatterField(md: string, key: string, value: string): PatchResult {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) || /[\r\n]/.test(value)) {
    return fail('E_FIELD_INVALID', 'set_field 的字段名或值不合法（不允许换行）', '使用合法的单行 frontmatter 键值对，例如 "status: done"')
  }
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
  if (m === null) return fail('E_FIELD_INVALID', '文档没有 frontmatter，无法设置字段', '该候选应改为在正文里追加，或由用户手动添加 frontmatter')
  const block = m[1] ?? ''
  const line = `${key}: ${value}`
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:.*$`, 'm')
  const next = re.test(block) ? block.replace(re, () => line) : block + '\n' + line
  return { ok: true, body: md.slice(0, m.index) + '---\n' + next + '\n---' + md.slice(m.index + m[0].length) }
}

/** Apply one structured patch to a document body. */
export function applyPatch(current: string, target: Pick<DocTarget, 'section'>, patch: PatchOp): PatchResult {
  if (patch.op === 'append') return target.section !== undefined && target.section !== '' ? appendToSection(current, target.section, patch.text) : appendToDocument(current, patch.text)
  if (patch.op === 'set_field') {
    const idx = patch.text.indexOf(':')
    if (idx <= 0) return fail('E_FIELD_INVALID', 'set_field 需要 "key: value" 形式', '把 patch.text 写成 "status: done" 这样的形式')
    return setFrontmatterField(current, patch.text.slice(0, idx).trim(), patch.text.slice(idx + 1).trim())
  }
  // replace_text
  const find = patch.find ?? ''
  if (find === '') return fail('E_FIND_NOT_FOUND', 'replace_text 缺少 find 原文', '重新生成候选并带上要替换的原文')
  const first = current.indexOf(find)
  if (first < 0) return fail('E_FIND_NOT_FOUND', '文档里找不到要替换的原文', '文档可能已被修改；重新读取后再生成候选')
  if (current.indexOf(find, first + find.length) >= 0) return fail('E_FIND_AMBIGUOUS', '要替换的原文出现多次', '让候选带上更长的原文，使匹配唯一')
  return { ok: true, body: current.slice(0, first) + patch.text + current.slice(first + find.length) }
}

export interface TodoLineInput {
  text: string
  due?: string | undefined
  prio?: 'high' | 'medium' | 'low' | undefined
  project?: string | undefined
  source?: string | undefined
  detailDoc?: string | undefined
  notes?: string | undefined
  acceptance?: string[] | undefined
  links?: string[] | undefined
}

/** Append a canonical `- [ ]` todo line under the target document's section. */
export function appendTodoLine(current: string, section: string, line: TodoLineInput, path: string): PatchResult {
  const id = 'td_' + Math.abs(hash36(line.text + '\u0000' + path)).toString(36)
  const todo: TodoItem = {
    id, text: line.text, done: false, by: 'agent',
    ...(line.due !== undefined ? { due: line.due } : {}),
    ...(line.prio !== undefined ? { priority: line.prio } : {}),
    ...(line.project !== undefined ? { project: line.project } : {}),
    ...(line.detailDoc !== undefined ? { detailDoc: line.detailDoc } : {}),
    ...(line.notes !== undefined ? { notes: line.notes } : {}),
    ...(line.acceptance?.length ? { acceptance: line.acceptance } : {}),
    ...(line.links?.length ? { links: line.links } : {}),
    state: 'open',
  }
  const body = appendTodo(current, todo, { section: headingVariants(section) })
  return { ok: true, body }
}

/** Stable 32-bit hash for deterministic todo ids (no crypto needed here). */
function hash36(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return h | 0
}

/** Render the user-visible diff of a patch attempt (used by the API for the approval card). */
export function renderDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const a = before.split('\n'), b = after.split('\n')
  const added: string[] = [], removed: string[] = []
  const setB = new Map<string, number>()
  for (const l of b) setB.set(l, (setB.get(l) ?? 0) + 1)
  for (const l of a) { const n = setB.get(l) ?? 0; if (n > 0) setB.set(l, n - 1); else removed.push(l) }
  for (const l of b) { const n = setB.get(l) ?? 0; if (n > 0) { added.push(l); setB.set(l, n - 1) } }
  return { added: added.slice(0, 200), removed: removed.slice(0, 200) }
}

export { serializeTodo }
