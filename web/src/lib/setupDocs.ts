/** First-run document initialization. Own work: reuses starter packs and the single HTTP commit pipeline. */
import { packAllFolders, packDocs, packById, type PackId, type ResetPlan } from './presets'
import { MEMORY_PATH, renderMemorySeedDoc } from '../../../packages/docs/src/docSchemas.ts'
import { BOT_GUIDE_PATH, BOT_ORG_PATH, CHIEF_MEMORY_PATH } from '../../../packages/docs/src/botOrg.ts'
import { HubClient, ApiError, errorFromResponse } from './api/client'
import { getHub } from './api/hub'
import { UI_SESSION, createHttpBackend, type RemoteDoc, type PathIssues } from './api/docBackend'

const BOT_RUNTIME_DOC_RE = /^bots\/[^/]+\/(memory|profile)$/

/**
 * True for runtime metadata documents that `bootCore` (`MemoryAtlasMaintainer` & `BotOrgService`)
 * auto-creates under `session === 'system'` whenever `AA_VAULT` is configured, before the user
 * chooses a starter pack or adds any documents of their own.
 *
 * If a human or agent edits any of these files (`session !== 'system'`), it is treated as an
 * existing workspace document and preserved.
 */
export function isSystemBootstrapDoc(doc: { path: string; session?: string }): boolean {
  if (doc.session !== 'system') return false
  return (
    doc.path === MEMORY_PATH
    || doc.path === BOT_GUIDE_PATH
    || doc.path === BOT_ORG_PATH
    || doc.path === CHIEF_MEMORY_PATH
    || BOT_RUNTIME_DOC_RE.test(doc.path)
  )
}

export interface SetupDocsResult { created: number; preserved: number; documents: RemoteDoc[] }
export class SetupDocsError extends ApiError {
  readonly issues: PathIssues[]
  constructor(code: string, issues: PathIssues[] = []) {
    super(code, 'Document initialization failed'); this.issues = issues
  }
}

/** Replace template timestamps with the actual installation day; preview packs themselves remain immutable. */
export function setupDocuments(pack: PackId, lang: 'zh' | 'en', now = new Date(), selectedTypes?: readonly string[]) {
  if (!packById(pack)) throw new SetupDocsError('E_VALIDATION')
  const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
  const source = packDocs(pack, lang)
  // Packs may omit a selected family; provide a valid cognitive starting document for it.
  const zh = lang === 'zh'
  const extraBodies: Record<string, { path: string; body: string }> = {
    project: {
      path: 'projects/start/index',
      body: ['---', 'type: project', `created: ${day}`, 'status: active', 'summary: ', '---', `# ${zh ? '第一个项目' : 'First project'}`, '',
        `## ${zh ? '目标' : 'Goal'}`, '',
        `## ${zh ? '关键思路与难点' : 'Key ideas & challenges'}`, '',
        `## ${zh ? '下一步' : 'Next steps'}`, '',
        `## ${zh ? '待办' : 'Open tasks'}`, '```query', 'tasks project=self', '```', '',
        `## ${zh ? '近期日志' : 'Recent log'}`, ''].join('\n'),
    },
    daily: {
      path: `journal/${day.slice(0, 4)}/${day.slice(5, 7)}/${day}`,
      body: ['---', 'type: daily', `created: ${day}`, '---', `# ${day}`, '',
        `## ${zh ? '今日重点' : 'Focus'}`, '',
        `## ${zh ? '记录' : 'Notes'}`, '',
        `## ${zh ? '收尾与明日' : 'Wrap-up & tomorrow'}`, ''].join('\n'),
    },
    note: {
      path: 'knowledge/start',
      body: ['---', 'type: note', `created: ${day}`, 'summary: ', '---', `# ${zh ? '第一篇笔记' : 'First note'}`, '',
        `## ${zh ? '核心结论' : 'Key takeaway'}`, '',
        `## ${zh ? '展开' : 'Details'}`, '',
        `## ${zh ? '关联' : 'Links'}`, ''].join('\n'),
    },
    tasks: {
      path: 'inbox/tasks',
      body: ['---', 'type: tasks', `created: ${day}`, 'summary: ', '---', `# ${zh ? '待办' : 'Tasks'}`, '',
        `## ${zh ? '待办' : 'Tasks'}`, '',
        `## ${zh ? '等待与搁置' : 'Waiting / someday'}`, ''].join('\n'),
    },
    person: {
      path: 'people/start',
      body: ['---', 'type: person', `created: ${day}`, 'summary: ', '---', `# ${zh ? '人物记录' : 'People'}`, '',
        `## ${zh ? '基本信息' : 'Basics'}`, '',
        `## ${zh ? '最近互动' : 'Recent contact'}`, '',
        `## ${zh ? '关注与协作' : 'Interests & collaboration'}`, '',
        `## ${zh ? '待跟进' : 'Follow-ups'}`, ''].join('\n'),
    },
    paper: {
      path: 'knowledge/papers/start',
      body: ['---', 'type: paper', `created: ${day}`, 'summary: ', '---', `# ${zh ? '论文笔记' : 'Paper notes'}`, '',
        `## ${zh ? '一句话摘要' : 'One-line summary'}`, '',
        `## ${zh ? '元数据' : 'Metadata'}`, '',
        `## ${zh ? '笔记' : 'Notes'}`, '',
        `## ${zh ? '与我相关' : 'Relevance to my work'}`, ''].join('\n'),
    },
  }
  for (const type of selectedTypes ?? []) {
    const extra = extraBodies[type]
    if (extra && !source.some(d => d.kind === 'starter' && d.body.includes('type: ' + type + '\n'))) {
      source.push({ path: extra.path, kind: 'starter', body: extra.body })
    }
  }
  const filtered = source.filter(d => {
    if (!selectedTypes || d.kind !== 'starter') return true
    const type = /^type:\s*([^\n]+)$/m.exec(d.body)?.[1]?.trim() ?? 'note'
    if (type === 'memory' || type === 'area' || d.path.startsWith('life/')) return true
    const family = type.startsWith('project') ? 'project' : type.startsWith('review-') ? 'daily' : type
    return selectedTypes.includes(family)
  }).map(d => {
    const journal = /^journal\/\d{4}\/\d{2}\/(\d{4}-\d{2}-\d{2})$/.exec(d.path)
    return { ...d, path: journal ? `journal/${day.slice(0, 4)}/${day.slice(5, 7)}/${day}` : d.path,
      body: (journal ? d.body.replaceAll(journal[1], day) : d.body).replace(/^created: \d{4}-\d{2}-\d{2}$/m, `created: ${day}`) }
  })
  if (!filtered.some(d => d.path === MEMORY_PATH)) {
    filtered.push({ path: MEMORY_PATH, kind: 'starter', body: renderMemorySeedDoc(lang, day) })
  }
  return filtered
}

/** User confirms the displayed pack before calling. Missing documents are created atomically; existing content is preserved.
 * A lost response is never blindly retried. Re-entering this operation reads the server first, so an applied batch is recognized. */
export async function initializeSetupDocs(pack: PackId, lang: 'zh' | 'en', client = new HubClient({ hub: getHub }), now = new Date(), selectedTypes?: readonly string[]): Promise<SetupDocsResult> {
  const backend = createHttpBackend(client)
  const existing = await backend.list()
  const existingByPath = new Map(existing.map(d => [d.path, d]))
  const wanted = setupDocuments(pack, lang, now, selectedTypes)
  const missing = wanted.filter(d => !existingByPath.has(d.path))
  let created = 0
  if (missing.length) {
    const input = { session: UI_SESSION, lang, description: 'User confirmed first-run starter pack', writes: missing.map(d => ({ path: d.path, body: d.body, base_revision: 0 })) }
    let result = await client.raw('POST', '/api/v1/docs/commit', { body: input })
    let body = result.json as { ok?: boolean; code?: string; issues?: PathIssues[]; approvalPaths?: string[]; revisions?: {path: string}[] } | null
    if (body?.ok === false && body.code === 'E_APPROVAL_REQUIRED') {
      const paths = new Set(body.approvalPaths ?? [])
      const items = missing.filter(d => paths.has(d.path)).map(d => ({ path: d.path, body: d.body }))
      if (!items.length) throw new SetupDocsError('E_APPROVAL_REQUIRED', body.issues)
      const approval = await backend.approve(items)
      result = await client.raw('POST', '/api/v1/docs/commit', { body: { ...input, approvalToken: approval.token } })
      body = result.json as typeof body
    }
    if (body?.ok !== true) {
      if (body?.code) throw new SetupDocsError(body.code, body.issues)
      throw errorFromResponse(result.status, result.json)
    }
    created = body.revisions?.length ?? 0
  }
  // Best-effort: materialize organized starter pack subdirectories (e.g. projects/<id>/tasks, knowledge/papers, inbox/task-details)
  const packDef = packById(pack)
  const wantedFolders = new Set<string>(packDef ? packAllFolders(packDef) : [])
  wantedFolders.add('inbox/task-details')
  if (wanted.some((d) => d.path === 'projects/start/index')) {
    wantedFolders.add('projects/start/docs')
    wantedFolders.add('projects/start/tasks')
  }
  for (const folderPath of [...wantedFolders].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))) {
    await backend.createFolder(folderPath).catch(() => undefined)
  }
  // Read the actual committed revisions and any preserved documents, rather than presenting the preview as saved.
  const documents: RemoteDoc[] = []
  for (const d of wanted) {
    const remote = await backend.get(d.path)
    if (!remote) throw new SetupDocsError('E_DOC_NOT_FOUND')
    documents.push(remote)
  }
  const preserved = wanted.filter(d => {
    const cur = existingByPath.get(d.path)
    return cur !== undefined && !isSystemBootstrapDoc(cur)
  }).length
  return { created, preserved, documents }
}

export interface LivePackApplyResult {
  written: number
  changesetId?: string
  documents: RemoteDoc[]
}

/**
 * Commit a confirmed `ResetPlan` (including `scope: 'missing'`) to the Hub in a single atomic transaction,
 * minting one approval token when protected docs (`system/home`, `system/nav`) are part of the plan.
 */
export async function applyLiveResetPlan(
  plan: ResetPlan,
  lang: 'zh' | 'en',
  client = new HubClient({ hub: getHub }),
  now = new Date(),
): Promise<LivePackApplyResult> {
  if (!plan.writes.length) return { written: 0, documents: [] }
  const backend = createHttpBackend(client)
  const existing = await backend.list()
  const revOf = new Map(existing.map((d) => [d.path, d.revision]))
  const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
  const writes = plan.writes.map((w) => {
    const body = w.status === 'missing'
      ? w.body.replace(/^created: \d{4}-\d{2}-\d{2}$/m, `created: ${day}`)
      : w.body
    return { path: w.path, body, base_revision: revOf.get(w.path) ?? 0 }
  })
  const input = {
    session: UI_SESSION,
    lang,
    description: `User confirmed starter pack (${plan.packId} / ${plan.scope})`,
    writes,
  }
  let result = await client.raw('POST', '/api/v1/docs/commit', { body: input })
  let body = result.json as { ok?: boolean; code?: string; issues?: PathIssues[]; approvalPaths?: string[]; revisions?: { path: string }[]; changeset_id?: string } | null
  if (body?.ok === false && body.code === 'E_APPROVAL_REQUIRED') {
    const paths = new Set(body.approvalPaths ?? [])
    const items = writes.filter((w) => paths.has(w.path)).map((w) => ({ path: w.path, body: w.body }))
    if (!items.length) throw new SetupDocsError('E_APPROVAL_REQUIRED', body.issues)
    const approval = await backend.approve(items)
    result = await client.raw('POST', '/api/v1/docs/commit', { body: { ...input, approvalToken: approval.token } })
    body = result.json as typeof body
  }
  if (body?.ok !== true) {
    if (body?.code) throw new SetupDocsError(body.code, body.issues)
    throw errorFromResponse(result.status, result.json)
  }
  const documents: RemoteDoc[] = []
  for (const w of writes) {
    const remote = await backend.get(w.path)
    if (remote) documents.push(remote)
  }
  return {
    written: body.revisions?.length ?? writes.length,
    ...(body.changeset_id ? { changesetId: body.changeset_id } : {}),
    documents,
  }
}
