/** First-run document initialization. Own work: reuses starter packs and the single HTTP commit pipeline. */
import { packDocs, packById, type PackId } from './presets'
import { FIXED_SECTIONS } from '../../../packages/docs/src/validate.ts'
import { HubClient, ApiError, errorFromResponse } from './api/client'
import { getHub } from './api/hub'
import { UI_SESSION, createHttpBackend, type RemoteDoc, type PathIssues } from './api/docBackend'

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
  // Packs may omit a selected family; provide a valid empty starting document for it.
  const extras: Record<string, {path:string; title:string}> = {
    project: {path:'projects/start',title:lang==='zh'?'第一个项目':'First project'},
    daily: {path:'journal/'+day.slice(0,4)+'/'+day.slice(5,7)+'/'+day,title:day},
    note: {path:'inbox/start',title:lang==='zh'?'第一篇笔记':'First note'},
    tasks: {path:'inbox/tasks',title:lang==='zh'?'待办':'Tasks'},
    person: {path:'people/start',title:lang==='zh'?'人物记录':'People'},
    paper: {path:'papers/start',title:lang==='zh'?'论文笔记':'Paper notes'},
  }
  for (const type of selectedTypes ?? []) {
    const extra = extras[type]
    if (extra && !source.some(d => d.kind === 'starter' && d.body.includes('type: ' + type + '\n'))) {
      const headings = (FIXED_SECTIONS[type] ?? []).map(h => h[lang === 'zh' ? 0 : 1])
      source.push({path:extra.path,kind:'starter',body:['---','type: ' + type,'created: ' + day,'---','# ' + extra.title,'',...headings.flatMap(h=>['## ' + h,''])].join('\n')})
    }
  }
  return source.filter(d => {
    if (!selectedTypes || d.kind !== 'starter') return true
    const type = /^type:\s*([^\n]+)$/m.exec(d.body)?.[1]?.trim() ?? 'note'
    const family = type.startsWith('project') ? 'project' : type.startsWith('review-') ? 'daily' : type
    return selectedTypes.includes(family)
  }).map(d => {
    const journal = /^journal\/\d{4}\/\d{2}\/(\d{4}-\d{2}-\d{2})$/.exec(d.path)
    return { ...d, path: journal ? `journal/${day.slice(0, 4)}/${day.slice(5, 7)}/${day}` : d.path,
      body: (journal ? d.body.replaceAll(journal[1], day) : d.body).replace(/^created: \d{4}-\d{2}-\d{2}$/m, `created: ${day}`) }
  })
}

/** User confirms the displayed pack before calling. Missing documents are created atomically; existing content is preserved.
 * A lost response is never blindly retried. Re-entering this operation reads the server first, so an applied batch is recognized. */
export async function initializeSetupDocs(pack: PackId, lang: 'zh' | 'en', client = new HubClient({ hub: getHub }), now = new Date(), selectedTypes?: readonly string[]): Promise<SetupDocsResult> {
  const backend = createHttpBackend(client)
  const existing = await backend.list()
  const have = new Set(existing.map(d => d.path))
  const wanted = setupDocuments(pack, lang, now, selectedTypes)
  const missing = wanted.filter(d => !have.has(d.path))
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
  // Read the actual committed revisions and any preserved documents, rather than presenting the preview as saved.
  const documents: RemoteDoc[] = []
  for (const d of wanted) {
    const remote = await backend.get(d.path)
    if (!remote) throw new SetupDocsError('E_DOC_NOT_FOUND')
    documents.push(remote)
  }
  return { created, preserved: wanted.length - missing.length, documents }
}
