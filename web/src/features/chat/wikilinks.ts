/**
 * Pure presentation helpers for Super Agent chat readability:
 * 1. Turn `[[path|label]]` / `[[path]]` vault document references into clickable `#/docs/...` links
 *    without touching fenced or inline code blocks.
 * 2. Map internal runtime notice codes and hub event names to human-friendly i18n keys.
 */

const SAFE_DOC_PATH = /^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_\-./\u4e00-\u9fff]{0,160}$/

function normalizeDocTarget(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^\/+/, '')
  if (!trimmed || trimmed.includes('..') || trimmed.includes('://') || !SAFE_DOC_PATH.test(trimmed)) return undefined
  if (trimmed === 'AGENTS.md' || trimmed.endsWith('/AGENTS.md')) return trimmed
  return trimmed.endsWith('.md') ? trimmed.slice(0, -3) : trimmed
}

function defaultDocLabel(path: string): string {
  const seg = path.split('/').filter(Boolean).pop() ?? path
  return seg.replace(/\.md$/i, '')
}

function encodeDocHash(path: string): string {
  return '#/docs/' + path.split('/').map((s) => encodeURIComponent(s)).join('/')
}

/** Replace `[[path|title]]` and `[[path]]` outside code fences and inline code spans with Markdown links. */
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
          return seg.replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (full, rawTarget: string, rawLabel?: string) => {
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

/** Extract a clean doc path from an internal `#/docs/...` href, or undefined for ordinary links. */
export function docPathFromHref(href: string | null): string | undefined {
  if (!href) return undefined
  const idx = href.indexOf('#/docs/')
  if (idx < 0) return undefined
  const raw = href.slice(idx + '#/docs/'.length)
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
  'daily_digest',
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
  if (typeof text === 'string' && text.startsWith('Vault 同步失败')) return 'cx.notice.vaultSync'
  return undefined
}
