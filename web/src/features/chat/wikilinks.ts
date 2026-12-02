/**
 * Pure presentation helpers for Super Agent chat readability:
 * 1. Turn `[[path|label]]` / `[[path]]` vault document references into clickable `#/docs/...` links
 *    without touching fenced or inline code blocks.
 * 2. Map internal runtime notice codes and hub event names to human-friendly i18n keys.
 */

import { splitTextUrls } from './urlLinks.ts'

const SAFE_DOC_PATH = /^[A-Za-z0-9_\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af][A-Za-z0-9_\-./ ()@+,&\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]{0,240}$/
const SAFE_WORKER_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{3,120}$/
const WIKILINK_RE = /\[\[([^\]|\uFF5C\n]+?)(?:\\?[|\uFF5C]([^\]\n]+?))?\]\]/g

function isSafeWorkerSessionId(id: string): boolean {
  return SAFE_WORKER_SESSION_ID.test(id) && !id.includes('..')
}

export function normalizeDocTarget(raw: string): string | undefined {
  const hashIdx = raw.indexOf('#')
  const withoutFrag = hashIdx > 0 ? raw.slice(0, hashIdx) : raw
  const trimmed = withoutFrag
    .trim()
    .replace(/\\+$/, '')
    .trim()
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
  if (
    !trimmed
    || trimmed.includes('..')
    || trimmed.includes('://')
    || trimmed.includes('\\')
    || !SAFE_DOC_PATH.test(trimmed)
  ) {
    return undefined
  }
  if (trimmed === 'AGENTS.md' || trimmed.endsWith('/AGENTS.md')) return trimmed
  return trimmed.endsWith('.md') ? trimmed.slice(0, -3) : trimmed
}

export function normalizeWorkerTarget(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\\+$/, '').trim()
  const match = /^worker[:：](.*)$/.exec(trimmed)
  if (!match) return undefined
  const id = match[1]!.trim()
  return isSafeWorkerSessionId(id) ? id : undefined
}

function defaultDocLabel(path: string): string {
  const seg = path.split('/').filter(Boolean).pop() ?? path
  return seg.replace(/\.md$/i, '')
}

function encodeDocHash(path: string): string {
  return '#/docs/' + path.split('/').map((s) => encodeURIComponent(s)).join('/')
}

export function encodeDocHref(path: string): string {
  return 'aa-doc:' + path.split('/').map((s) => encodeURIComponent(s)).join('/')
}

function encodeWorkerHash(sessionId: string): string {
  return '#/worker-session/' + encodeURIComponent(sessionId)
}

export function encodeWorkerHref(sessionId: string): string {
  return 'aa-worker:' + encodeURIComponent(sessionId)
}

/** Replace `[[path|title]]`, `[[path]]`, and `[[worker:<sessionId>|label]]` outside code fences/spans with Markdown links. */
export function linkifyDocRefs(text: string): string {
  if (!text.includes('[[')) return text
  // Split on fenced code blocks first (``` ... ```), preserving them verbatim.
  const fenceParts = text.split(/(```[\s\S]*?```)/g)
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      // Split on inline code spans (`...`), preserving them verbatim.
      const inlineParts = part.split(/(`[^`\n]+`)/g)
      return inlineParts
        .map((seg, i) => {
          if (i % 2 === 1 || !seg.includes('[[')) return seg
          return seg.replace(WIKILINK_RE, (full, rawTarget: string, rawLabel?: string) => {
            const workerId = normalizeWorkerTarget(rawTarget)
            if (workerId !== undefined) {
              const label = (rawLabel?.trim() || '查看工作过程').replace(/[[\]]/g, '')
              return `[${label}](${encodeWorkerHash(workerId)})`
            }
            const path = normalizeDocTarget(rawTarget)
            if (path === undefined) return full
            const label = (rawLabel?.trim() || defaultDocLabel(path)).replace(/[[\]]/g, '')
            return `[${label}](${encodeDocHash(path)})`
          })
        })
        .join('')
    })
    .join('')
}

export type PlainTextToken =
  | { kind: 'text'; value: string }
  | { kind: 'url'; href: string; label: string }
  | { kind: 'doc'; path: string; href: string; label: string }
  | { kind: 'worker'; sessionId: string; href: string; label: string }

function pushTextWithUrls(out: PlainTextToken[], text: string): void {
  if (!text) return
  for (const seg of splitTextUrls(text)) {
    if (seg.kind === 'url') {
      out.push(seg)
    } else if (seg.value) {
      const prev = out[out.length - 1]
      if (prev && prev.kind === 'text') prev.value += seg.value
      else out.push({ kind: 'text', value: seg.value })
    }
  }
}

/**
 * Split plain text (user bubbles, automated hub events, acceptance user replies) into literal text runs,
 * clickable HTTP(S) URLs, `[[doc|label]]` vault links, and `[[worker:id|label]]` trace links while preserving
 * fenced and inline code spans verbatim.
 */
export function splitPlainTextTokens(text: string): PlainTextToken[] {
  if (!text) return [{ kind: 'text', value: '' }]
  const hasWiki = text.includes('[[')
  const hasUrl = /https?:\/\//i.test(text)
  if (!hasWiki && !hasUrl) return [{ kind: 'text', value: text }]

  const out: PlainTextToken[] = []
  const fenceParts = text.split(/(```[\s\S]*?```)/g)
  for (let fi = 0; fi < fenceParts.length; fi++) {
    const fpart = fenceParts[fi]!
    if (!fpart) continue
    if (fi % 2 === 1) {
      const prev = out[out.length - 1]
      if (prev && prev.kind === 'text') prev.value += fpart
      else out.push({ kind: 'text', value: fpart })
      continue
    }
    const inlineParts = fpart.split(/(`[^`\n]+`)/g)
    for (let ii = 0; ii < inlineParts.length; ii++) {
      const seg = inlineParts[ii]!
      if (!seg) continue
      if (ii % 2 === 1) {
        const prev = out[out.length - 1]
        if (prev && prev.kind === 'text') prev.value += seg
        else out.push({ kind: 'text', value: seg })
        continue
      }
      if (!seg.includes('[[')) {
        pushTextWithUrls(out, seg)
        continue
      }
      let last = 0
      WIKILINK_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = WIKILINK_RE.exec(seg)) !== null) {
        const start = m.index
        const full = m[0]
        const rawTarget = m[1]!
        const rawLabel = m[2]
        const workerId = normalizeWorkerTarget(rawTarget)
        if (workerId !== undefined) {
          if (start > last) pushTextWithUrls(out, seg.slice(last, start))
          const label = (rawLabel?.trim() || '查看工作过程').replace(/[[\]]/g, '')
          out.push({ kind: 'worker', sessionId: workerId, href: encodeWorkerHref(workerId), label })
          last = start + full.length
          continue
        }
        const docPath = normalizeDocTarget(rawTarget)
        if (docPath !== undefined) {
          if (start > last) pushTextWithUrls(out, seg.slice(last, start))
          const label = (rawLabel?.trim() || defaultDocLabel(docPath)).replace(/[[\]]/g, '')
          out.push({ kind: 'doc', path: docPath, href: encodeDocHref(docPath), label })
          last = start + full.length
        }
      }
      if (last < seg.length) pushTextWithUrls(out, seg.slice(last))
    }
  }
  return out.length > 0 ? out : [{ kind: 'text', value: text }]
}

/** Replace `[[path|label]]`, `[[path]]`, and `[[worker:id|label]]` with clean human labels for single-line previews. */
export function stripWikilinksForPreview(text: string): string {
  if (!text.includes('[[')) return text
  return text.replace(WIKILINK_RE, (full, rawTarget: string, rawLabel?: string) => {
    const workerId = normalizeWorkerTarget(rawTarget)
    if (workerId !== undefined) return rawLabel?.trim() || '查看工作过程'
    const docPath = normalizeDocTarget(rawTarget)
    if (docPath !== undefined) return rawLabel?.trim() || defaultDocLabel(docPath)
    return full
  })
}

/**
 * Rewrite internal `#/docs/...` and `#/worker-session/...` Markdown link destinations outside code blocks
 * to explicit `aa-doc:` / `aa-worker:` URIs so `MarkdownText`'s `new URL()` sanitizer preserves them as
 * clickable same-window `<a>` elements instead of stripping hash-relative links to plain text.
 */
export function encodeInternalMarkdownLinks(text: string): string {
  if (!text.includes('#/docs/') && !text.includes('#/worker-session/') && !text.includes('](worker:')) return text
  const fenceParts = text.split(/(```[\s\S]*?```)/g)
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      const inlineParts = part.split(/(`[^`\n]+`)/g)
      return inlineParts
        .map((seg, i) => {
          if (i % 2 === 1 || (!seg.includes('#/docs/') && !seg.includes('#/worker-session/') && !seg.includes('](worker:'))) return seg
          return seg.replace(
            /\]\((#\/(?:docs|worker-session)\/[^)\s]+|worker:[^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?)\)/g,
            (full, dest: string, titlePart: string) => {
              if (dest.startsWith('#/docs/')) return `](aa-doc:${dest.slice('#/docs/'.length)}${titlePart})`
              if (dest.startsWith('#/worker-session/')) return `](aa-worker:${dest.slice('#/worker-session/'.length)}${titlePart})`
              const wid = normalizeWorkerTarget(dest)
              return wid !== undefined ? `](aa-worker:${encodeURIComponent(wid)}${titlePart})` : full
            },
          )
        })
        .join('')
    })
    .join('')
}

/** Extract a worker session id from an internal `#/worker-session/<id>` or `aa-worker:<id>` href, or undefined for other links. */
export function workerSessionFromHref(href: string | null): string | undefined {
  if (!href) return undefined
  let raw: string | undefined
  if (href.startsWith('aa-worker:')) {
    raw = href.slice('aa-worker:'.length).replace(/^\/+/, '')
  } else {
    const idx = href.indexOf('#/worker-session/')
    if (idx >= 0) raw = href.slice(idx + '#/worker-session/'.length)
  }
  if (!raw) return undefined
  try {
    const decoded = decodeURIComponent(raw).trim()
    return isSafeWorkerSessionId(decoded) ? decoded : undefined
  } catch {
    return undefined
  }
}

/** Extract a clean doc path from an internal `#/docs/...` or `aa-doc:...` href, or undefined for ordinary links. */
export function docPathFromHref(href: string | null): string | undefined {
  if (!href) return undefined
  let raw: string | undefined
  if (href.startsWith('aa-doc:')) {
    raw = href.slice('aa-doc:'.length).replace(/^\/+/, '')
  } else {
    const idx = href.indexOf('#/docs/')
    if (idx >= 0) raw = href.slice(idx + '#/docs/'.length)
  }
  if (!raw) return undefined
  try {
    const decoded = raw.split('/').map((s) => decodeURIComponent(s)).join('/')
    return normalizeDocTarget(decoded)
  } catch {
    return undefined
  }
}

const HUB_EVENT_TYPES = new Set([
  'turn_done',
  'task_done',
  'task_review',
  'acceptance_decided',
  'task_failed',
  'task_candidate',
  'task_stall',
  'approval_waiting',
  'agent_stuck',
  'todo_due',
  'calendar_soon',
  'reminder_due',
  'morning_brief',
  'evening_brief',
  'weekly_review',
  'monthly_review',
  'daily_digest',
  'report_handoff',
  'custom_rule',
])

/** i18n key for a known hub event type, or undefined to fall back to the raw type name. */
export function hubEventLabelKey(type: string): string | undefined {
  return HUB_EVENT_TYPES.has(type) ? `cx.hub.type.${type}` : undefined
}

/** Map noisy runtime notice codes to friendly user-facing i18n keys. */
export function friendlyNoticeKey(code?: string, text?: string): string | undefined {
  if (code === 'E_DSH_DOC_VALIDATION') return 'cx.notice.docValidation'
  if (code === 'E_DSH_VAULT_SYNC') return 'cx.notice.vaultSync'
  if (code === 'E_DSH_PENDING_SYNC') return 'cx.notice.pendingSync'
  if (code === 'E_RUNTIME_RESTARTED') return 'cx.notice.restarted'
  if (code === 'E_RUNTIME_EXITED') return 'cx.notice.runtimeExited'
  if (code === 'E_SESSION_RECONCILED') return 'cx.notice.reconciled'
  if (code === 'E_DEVICE_OFFLINE') return 'cx.notice.deviceOffline'
  if (typeof text === 'string' && text.startsWith('Vault 同步失败')) return 'cx.notice.vaultSync'
  return undefined
}
