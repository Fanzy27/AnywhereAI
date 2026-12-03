// Own small adapter contract helpers. No third-party extraction or tool execution.
const KINDS = new Set([
  'person',
  'group',
  'channel',
  'meeting',
  'mailbox',
  'feed',
])
const text = (v, max) =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max
const problem = (code) => {
  throw new Error(code)
}
export function validSubject(value) {
  if (
    !value ||
    !text(value.id, 300) ||
    !KINDS.has(value.kind) ||
    !text(value.label, 200)
  )
    problem('E_SUBJECT_REQUIRED')
  return { id: value.id, kind: value.kind, label: value.label.trim() }
}
export function validateMonitoring(value) {
  if (
    !value ||
    !['all', 'selected'].includes(value.mode) ||
    !Array.isArray(value.targets) ||
    value.targets.length > 2000
  )
    problem('E_SOURCE_CONFIG_INVALID')
  const ids = new Set()
  for (const target of value.targets) {
    validSubject(target)
    if (
      ids.has(target.id) ||
      typeof target.enabled !== 'boolean' ||
      typeof target.note !== 'string' ||
      target.note.length > 2000
    )
      problem('E_SOURCE_CONFIG_INVALID')
    ids.add(target.id)
  }
  if (value.mode === 'selected' && !value.targets.length)
    problem('E_SOURCE_CONFIG_INVALID')
  return value
}
export function chatlabSubject(data) {
  const meta = data?.meta
  if (
    !meta ||
    !text(meta.name, 200) ||
    !text(meta.platform, 100) ||
    !['private', 'group'].includes(meta.type)
  )
    problem('E_EXPORT_JSON')
  const convId =
    typeof meta.groupId === 'string' && meta.groupId.trim().length > 0
      ? meta.groupId.trim()
      : meta.name.trim()
  return validSubject({
    id: `${meta.platform.trim()}:${meta.type}:${convId}`,
    kind: meta.type === 'group' ? 'group' : 'person',
    label: meta.name.trim(),
  })
}
/** Return metadata for discovery plus only explicitly selected records for upload. */
export function prepareUpload(data, format, rawMonitoring) {
  const monitoring = validateMonitoring(rawMonitoring)
  const active = new Map(
    monitoring.targets.filter((t) => t.enabled).map((t) => [t.id, t.kind]),
  )
  const selected = (subject) =>
    monitoring.mode === 'all' || active.get(subject.id) === subject.kind
  if (format === 'chatlab') {
    const subject = chatlabSubject(data)
    if (
      !Array.isArray(data.messages) ||
      !data.messages.length ||
      data.messages.length > 500
    )
      problem('E_EXPORT_SIZE_LIMIT')
    return {
      subjects: [subject],
      body: selected(subject) ? { format, data } : null,
      filtered: selected(subject) ? 0 : data.messages.length,
    }
  }
  if (format !== 'normalized') problem('E_FORMAT_UNSUPPORTED')
  const events = Array.isArray(data) ? data : data?.events
  if (!Array.isArray(events) || !events.length || events.length > 500)
    problem('E_EXPORT_SIZE_LIMIT')
  const catalog = new Map(),
    accepted = []
  for (const event of events) {
    // Old unrestricted sources can receive old records; new selected sources cannot guess identity.
    if (!event || typeof event !== 'object') problem('E_EXPORT_JSON')
    if (!event.subject) {
      if (monitoring.mode !== 'all') problem('E_SUBJECT_REQUIRED')
      accepted.push(event)
      continue
    }
    const subject = validSubject(event.subject),
      prior = catalog.get(subject.id)
    if (prior && prior.kind !== subject.kind) problem('E_SUBJECT_CONFLICT')
    catalog.set(subject.id, subject)
    if (selected(subject)) accepted.push(event)
  }
  return {
    subjects: [...catalog.values()],
    body: accepted.length ? { format, events: accepted } : null,
    filtered: events.length - accepted.length,
  }
}
