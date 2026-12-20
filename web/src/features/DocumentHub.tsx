import { BookOpen, Briefcase, Heart, type LucideIcon } from 'lucide-react'
import { CalendarDays, ChevronRight, FileText, Inbox } from '../ui/icons'
import type { DocNode } from '../data/types'
import type { PageProps } from '../App'
import { useStore } from '../lib/store'
import { useDemoMode } from '../lib/api/hub'
import { useT } from '../lib/i18n'
import { buildProjectTree, isClosedProjectStatus, orderFromBody } from '../lib/docTree'
import { parseFrontmatter } from '../kernel/docPrimitives'
import { BODIES } from '../kernel/demoDocs'
import { isTemplatePlaceholderText } from '../../../packages/docs/src/templates.ts'
import './document-hub.css'

export type DocumentArea = 'projects' | 'knowledge' | 'life' | 'journal' | 'inbox'
const AREAS: { id: DocumentArea; icon: LucideIcon }[] = [
  { id: 'projects', icon: Briefcase }, { id: 'knowledge', icon: BookOpen },
  { id: 'life', icon: Heart }, { id: 'journal', icon: CalendarDays }, { id: 'inbox', icon: Inbox },
]
const isSealedNode = (node: DocNode) =>
  node.zone === 'sealed' || /^sealed(\/|$)/i.test(node.path)
export const documentFiles = (nodes: DocNode[]): DocNode[] =>
  nodes
    .filter((node) => !isSealedNode(node))
    .flatMap((node) => (node.type === 'folder' ? documentFiles(node.children ?? []) : [node, ...documentFiles(node.children ?? [])]))
export const documentArea = (node: DocNode): DocumentArea | undefined => {
  if (node.path.startsWith('projects/') || node.type.startsWith('project')) return 'projects'
  if (node.path.startsWith('journal/') || node.type === 'daily') return 'journal'
  if (node.path.startsWith('inbox/') || node.type === 'tasks') return 'inbox'
  if (node.path.startsWith('life/') || node.path.startsWith('areas/') || node.path.startsWith('people/') || ['person', 'area', 'book', 'travel', 'wish', 'recipe', 'checklist'].includes(node.type)) return 'life'
  if (node.zone !== 'system' && node.path !== 'memory') return 'knowledge'
}

/** Extract a concise, user-authored next action from a project doc, skipping template hints, blockquotes, and headings. */
export function extractProjectNextAction(body: string): string {
  const fm = parseFrontmatter(body)
  if (fm && !('unclosed' in fm) && fm.fields.next_action) {
    const cleanFm = fm.fields.next_action.replace(/^["']|["']$/g, '').trim()
    if (cleanFm && !isTemplatePlaceholderText(cleanFm)) return cleanFm
  }
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const startLine = fm && !('unclosed' in fm) ? fm.end + 1 : 0
  let inNext = false
  let inFence = false
  for (let i = startLine; i < lines.length; i++) {
    const raw = lines[i] ?? ''
    if (/^\s*`{3,}/.test(raw)) { inFence = !inFence; continue }
    if (inFence) continue
    if (/^##\s+(?:下一步|Next action|Next steps)\s*$/i.test(raw.trim())) {
      inNext = true
      continue
    }
    if (!inNext) continue
    if (/^#{1,6}\s+/.test(raw.trim())) break
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('>') || trimmed.startsWith('<!--')) continue
    const cleaned = trimmed.replace(/^(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)、]\s+)/, '').trim()
    if (!cleaned || isTemplatePlaceholderText(cleaned)) continue
    return cleaned
  }
  return ''
}

/** The homepage joins today's actions to the documents they belong to, like the Obsidian workbench. */
export function DocumentHub({ go, navigationOnly = false, showNavigation = true }: { go: PageProps['go']; navigationOnly?: boolean; showNavigation?: boolean }) {
  const { docs, documentBodies, lang } = useStore(); const t = useT()
  const demo = useDemoMode()
  const files = documentFiles(docs)
  const recent = [...files].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, 4)
  const projectDocs = files.map((node) => {
    const body = documentBodies[node.path] ?? (demo ? BODIES[lang]?.[node.path] : undefined) ?? ''
    const fm = parseFrontmatter(body)
    const status = fm && 'fields' in fm ? fm.fields.status : undefined
    return { ...node, status, order: node.order ?? orderFromBody(body) }
  })
  const projects = buildProjectTree(projectDocs)
    .filter((entry) => !isClosedProjectStatus(entry.doc.status))
    .map((entry) => entry.doc)
    .slice(0, 3)
  const nextAction = (node: DocNode) => {
    const body = documentBodies[node.path] ?? (demo ? BODIES[lang][node.path] : undefined) ?? ''
    return extractProjectNextAction(body)
  }
  return <div className="document-hub">
    {showNavigation && <nav className="document-areas" aria-label={t('docs.hub.areas')}>
      {AREAS.map(({ id, icon: Icon }) => <button key={id} onClick={() => go('docs', '@' + id)}>
        <Icon size={18} aria-hidden /><span>{t('docs.hub.' + id)}</span><span className="document-area-count">{files.filter((node) => documentArea(node) === id).length}</span>
      </button>)}
    </nav>}
    {!navigationOnly && <>
      <section aria-label={t('docs.hub.projects')}>
        <div className="document-hub-heading"><h3>{t('docs.hub.continueProjects')}</h3><button onClick={() => go('docs', '@projects')} aria-label={t('docs.hub.projects')}><ChevronRight size={18} aria-hidden /></button></div>
        {projects.length ? projects.map((node) => <button className="document-hub-row" key={node.path} onClick={() => go('docs', node.path)}><Briefcase size={16} aria-hidden /><span><strong>{node.title}</strong>{nextAction(node) && <small>{nextAction(node)}</small>}</span></button>) : <p className="muted">{t('docs.hub.noProjects')}</p>}
      </section>
      <section aria-label={t('docs.hub.recent')}>
        <div className="document-hub-heading"><h3>{t('docs.hub.recent')}</h3><button onClick={() => go('docs')} aria-label={t('docs.hub.browse')}><ChevronRight size={18} aria-hidden /></button></div>
        {recent.map((node) => <button className="document-hub-row" key={node.path} onClick={() => go('docs', node.path)}><FileText size={16} aria-hidden /><span><strong>{node.title}</strong><small>{node.path}</small></span></button>)}
        {!recent.length && <p className="muted">{t('docs.hub.noDocuments')}</p>}
      </section>
    </>}
  </div>
}
