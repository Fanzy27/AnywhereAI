/** Own browser-side scope filter: discovery sends metadata, never unselected text. */
import type { MonitorTarget, SourceSubject } from '../../lib/api/sources'
export function chatMetadata(data: unknown): {
  chatlab: unknown
  meta: unknown
} {
  const d = data as { chatlab?: unknown; meta?: unknown } | null
  return { chatlab: d?.chatlab, meta: d?.meta }
}
export function scopeImport(
  input: unknown,
  targets: MonitorTarget[],
): { input: unknown | null; filtered: number } {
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
    events?: Array<{ subject?: SourceSubject }>
  }
  const selected = (s: SourceSubject) =>
    targets.some((t) => t.enabled && t.id === s.id && t.kind === s.kind)
  if (d.format === 'chatlab') {
    const m = d.data?.meta
    if (!m?.platform || !m.type || !m.name) throw new Error('E_VALIDATION')
    const subject = {
      id: m.platform + ':' + m.type + ':' + (m.groupId ?? m.name),
      kind: m.type === 'group' ? 'group' : 'person',
      label: m.name,
    } as SourceSubject
    return selected(subject)
      ? { input, filtered: 0 }
      : { input: null, filtered: d.data?.messages?.length ?? 0 }
  }
  if (!Array.isArray(d.events)) throw new Error('E_VALIDATION')
  if (d.events.some((e) => !e.subject)) throw new Error('E_SUBJECT_REQUIRED')
  const events = d.events.filter((e) => selected(e.subject!))
  return {
    input: events.length ? { format: 'normalized', events } : null,
    filtered: d.events.length - events.length,
  }
}
