/** Own browser-side scope filter & plain-text/Markdown chunking helpers for generic source imports. */
import type { MonitorTarget, SourceKind, SourceSubject } from '../../lib/api/sources'

export function chatMetadata(data: unknown): {
  chatlab: unknown
  meta: unknown
} {
  const d = data as { chatlab?: unknown; meta?: unknown } | null
  return { chatlab: d?.chatlab, meta: d?.meta }
}

export function extractDocumentTitle(raw: string, fallbackName = 'Document'): string {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const fm = /^---\n([\s\S]*?)\n---/.exec(normalized)
  if (fm?.[1]) {
    for (const line of fm[1].split('\n')) {
      const m = /^title\s*:\s*(.+)$/i.exec(line.trim())
      if (m?.[1]) {
        const cleaned = m[1].trim().replace(/^["']|["']$/g, '').trim()
        if (cleaned) return cleaned.slice(0, 200)
      }
    }
  }
  const body = fm ? normalized.slice(fm[0].length) : normalized
  for (const line of body.split('\n').slice(0, 30)) {
    const h1 = /^#\s+(.+?)\s*#*\s*$/.exec(line.trim())
    if (h1?.[1]?.trim()) return h1[1].trim().slice(0, 200)
  }
  return fallbackName.replace(/\.[^.]+$/, '').trim().slice(0, 200) || 'Document'
}

export function chunkTextForImport(raw: string, maxChars = 6_000): string[] {
  const limit = Number.isFinite(maxChars) && maxChars >= 1 ? Math.floor(maxChars) : 6_000
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!text) return []
  if (text.length <= limit) return [text]
  const sections: string[] = []
  let cur: string[] = []
  for (const line of text.split('\n')) {
    if (/^#{1,3}\s+/.test(line) && cur.length > 0) {
      sections.push(cur.join('\n').trim())
      cur = [line]
    } else {
      cur.push(line)
    }
  }
  if (cur.length > 0) sections.push(cur.join('\n').trim())
  const out: string[] = []
  let buf = ''
  const flush = () => {
    if (buf.trim()) out.push(buf.trim())
    buf = ''
  }
  for (const sec of sections) {
    if (!sec) continue
    if (sec.length <= limit) {
      if (!buf) buf = sec
      else if (buf.length + 2 + sec.length <= limit) buf += '\n\n' + sec
      else { flush(); buf = sec }
      continue
    }
    flush()
    for (const para of sec.split(/\n{2,}/)) {
      const p = para.trim()
      if (!p) continue
      if (p.length <= limit) {
        if (!buf) buf = p
        else if (buf.length + 2 + p.length <= limit) buf += '\n\n' + p
        else { flush(); buf = p }
      } else {
        flush()
        for (let i = 0; i < p.length; i += limit) {
          out.push(p.slice(i, i + limit).trim())
        }
      }
    }
    flush()
  }
  flush()
  return out.filter(Boolean)
}

export function subjectForTextDocument(
  sourceKind: SourceKind,
  title: string,
  fileName?: string,
): SourceSubject {
  const skind: SourceSubject['kind'] =
    sourceKind === 'meeting'
      ? 'meeting'
      : sourceKind === 'email' || sourceKind === 'outlook'
        ? 'mailbox'
        : 'feed'
  const slugBase = (fileName ? fileName.replace(/\.[^.]+$/, '') : title)
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 140)
  return {
    id: `${skind}:${slugBase || 'document'}`,
    kind: skind,
    label: (title || slugBase || 'Document').slice(0, 200),
  }
}

export function buildTextImportPayload(opts: {
  raw: string
  sourceKind: SourceKind
  subject: SourceSubject
  title?: string
  batchId?: string
}): { format: 'normalized'; events: Array<Record<string, unknown>> } {
  const title = (opts.title || extractDocumentTitle(opts.raw, opts.subject.label)).slice(0, 200)
  const chunks = chunkTextForImport(opts.raw, 6_000)
  const batchId = opts.batchId || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()))
  const occurredAt = new Date().toISOString()
  const eventKind =
    opts.sourceKind === 'email' || opts.sourceKind === 'outlook'
      ? 'email'
      : opts.sourceKind === 'meeting'
        ? 'meeting'
        : 'note'
  return {
    format: 'normalized',
    events: chunks.map((chunk, idx) => ({
      externalId: chunks.length > 1 ? `manual-${batchId}-p${idx + 1}` : `manual-${batchId}`,
      occurredAt,
      kind: eventKind,
      conversation: opts.subject.label,
      title: chunks.length > 1 ? `${title} (${idx + 1}/${chunks.length})` : title,
      text: chunk,
      subject: {
        id: opts.subject.id,
        kind: opts.subject.kind,
        label: opts.subject.label,
      },
    })),
  }
}

export function extractNormalizedSubjects(raw: unknown): SourceSubject[] {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray((raw as { events?: unknown }).events)
        ? (raw as { events: unknown[] }).events
        : [])
  const map = new Map<string, SourceSubject>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const subj = (item as { subject?: Partial<SourceSubject> }).subject
    if (subj?.id && subj.kind && subj.label) {
      map.set(subj.id, { id: subj.id, kind: subj.kind, label: subj.label })
    }
  }
  return [...map.values()]
}

export function scopeImport(
  input: unknown,
  targets: MonitorTarget[],
  mode: 'all' | 'selected' = 'selected',
): { input: unknown | null; filtered: number } {
  if (!input || typeof input !== 'object') throw new Error('E_VALIDATION')
  const d = input as {
    format?: string
    data?: {
      meta?: {
        platform?: string
        type?: string
        groupId?: string
        name?: string
      }
      messages?: unknown[]
    }
    events?: Array<unknown>
  }
  const selected = (s: SourceSubject) =>
    mode === 'all' || targets.some((t) => t.enabled && t.id === s.id && t.kind === s.kind)
  if (d.format === 'chatlab') {
    const m = d.data?.meta
    if (!m?.platform || !m.type || !m.name) throw new Error('E_VALIDATION')
    const groupKey = typeof m.groupId === 'string' && m.groupId.trim() !== '' ? m.groupId : m.name
    const subject = {
      id: m.platform + ':' + m.type + ':' + groupKey,
      kind: m.type === 'group' ? 'group' : 'person',
      label: m.name,
    } as SourceSubject
    return selected(subject)
      ? { input, filtered: 0 }
      : { input: null, filtered: Array.isArray(d.data?.messages) ? d.data.messages.length : 0 }
  }
  if (!Array.isArray(d.events)) throw new Error('E_VALIDATION')
  if (d.events.some((e) => !e || typeof e !== 'object')) throw new Error('E_VALIDATION')
  const rows = d.events as Array<{ subject?: Partial<SourceSubject> }>
  const validSubject = (s: Partial<SourceSubject> | undefined): s is SourceSubject =>
    Boolean(s && typeof s.id === 'string' && s.id.trim() !== '' && typeof s.kind === 'string' && s.kind.trim() !== '')
  if (mode !== 'all' && rows.some((e) => !validSubject(e.subject))) throw new Error('E_SUBJECT_REQUIRED')
  const events = mode === 'all' ? rows : rows.filter((e) => validSubject(e.subject) && selected(e.subject))
  return {
    input: events.length ? { format: 'normalized', events } : null,
    filtered: rows.length - events.length,
  }
}
