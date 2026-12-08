/**
 * Read-only detail view for items in the Inbox "已完成" (Completed) archive.
 *
 * Strictly retains only:
 *  - Delivery acceptances & agent-initiated blocker cards (`acceptance`)
 *  - Agent-initiated task proposals (`proposal`)
 *  - Agent-initiated session stop/archive confirmations (`confirmation`)
 *
 * Reuses the exact Alabaster Atelier / Obsidian frameless detail primitives from `ExtractionCards.tsx`
 * so deliverables, images, links, docs, and reply history remain inspectable without any extra chrome.
 */
import { useMemo } from 'react'
import { CheckSquare, ExternalLink, FileCode2, FileText, Folder, Globe, MessageSquare } from 'lucide-react'
import { useLang, useT, type TFn } from '../../lib/i18n'
import { openExternal } from '../../lib/native'
import { Button, Card, cx } from '../../ui'
import {
  proposalTargetView,
  shortId,
  type AcceptanceDocLink,
  type AcceptanceFileLink,
  type AcceptanceImage,
  type CompletedInboxItem,
} from '../../lib/api/extraction'
import { FileTypeIcon } from '../inspector/fileIcons'
import { baseName } from '../inspector/model'
import { openFileKey } from '../inspector/useInspector'
import { useLiveAgents, useLiveDevices, useLiveProjects, useLiveSessions } from '../live/useLive'
import { formatBytes } from '../live/errors'
import { PlainTextWithLinks } from '../chat/PlainTextWithLinks'
import { isHtmlDocPath } from '../../pages/docs/docMedia'
import { AcceptanceImageThumb, AcceptanceMarkdown, linkDisplayLabel, safeExternalHref, safeRelTime } from './ExtractionCards'

export interface CompletedOutcomeMeta {
  label: string
  tone: 'ok' | 'rej' | 'muted'
}

export function completedOutcomeMeta(item: CompletedInboxItem, t: TFn): CompletedOutcomeMeta {
  if (item.kind === 'acceptance') {
    const a = item.acceptance
    if (a.cardKind === 'blocker') {
      return a.status === 'accepted'
        ? { label: t('inbox.completed.outcome.resolved'), tone: 'ok' }
        : { label: t('inbox.completed.outcome.cancelled'), tone: 'rej' }
    }
    return a.status === 'accepted'
      ? { label: t('inbox.completed.outcome.accepted'), tone: 'ok' }
      : { label: t('inbox.completed.outcome.rejectedAcceptance'), tone: 'rej' }
  }
  if (item.kind === 'proposal') {
    const st = item.proposal.status
    if (st === 'rejected') return { label: t('inbox.completed.outcome.rejected'), tone: 'rej' }
    if (st === 'failed') return { label: t('inbox.completed.outcome.failed'), tone: 'rej' }
    if (st === 'deferred') return { label: t('inbox.completed.outcome.cancelled'), tone: 'muted' }
    if (st === 'done') return { label: t('inbox.completed.outcome.done'), tone: 'ok' }
    if (st === 'approved') return { label: t('inbox.completed.outcome.approved'), tone: 'ok' }
    return { label: t('inbox.completed.outcome.running'), tone: 'ok' }
  }
  if (item.confirmation.status === 'approved') return { label: t('inbox.completed.outcome.approved'), tone: 'ok' }
  if (item.confirmation.status === 'expired') return { label: t('inbox.completed.outcome.cancelled'), tone: 'muted' }
  return { label: t('inbox.completed.outcome.rejected'), tone: 'rej' }
}

export interface CompletedInboxDetailProps {
  item: CompletedInboxItem
  onOpenProject?: (projectId: string) => void
  onOpenSession?: (sessionId: string) => void
  onOpenDoc?: (docPath: string) => void
  onPreviewDoc?: (doc: AcceptanceDocLink) => void
  onOpenFile?: (file: AcceptanceFileLink) => void
  onOpenLink?: (url: string) => void
  onPreviewImage?: (image: AcceptanceImage, resolvedSrc?: string) => void
  activeFileKey?: string | null
}

export function CompletedInboxDetail({
  item,
  onOpenProject,
  onOpenSession,
  onOpenDoc,
  onPreviewDoc,
  onOpenFile,
  onOpenLink,
  onPreviewImage,
  activeFileKey,
}: CompletedInboxDetailProps) {
  const t = useT()
  const lang = useLang()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const liveDevices = useLiveDevices()
  const liveSessions = useLiveSessions()
  const liveAgents = useLiveAgents()

  const deviceById = useMemo(() => new Map(liveDevices.data.map((d) => [d.id, d])), [liveDevices.data])
  const outcome = completedOutcomeMeta(item, t)
  const decidedRel = safeRelTime(item.decidedAt, lang)

  if (item.kind === 'acceptance') {
    const a = item.acceptance
    const isBlocker = a.cardKind === 'blocker'
    const linkedProject = a.projectId ? liveProjects.data.find((p) => p.id === a.projectId) : undefined
    const projectName = a.projectName ?? linkedProject?.name
    const ownerLabel = a.ownerName ?? 'Anywhere'
    const cardTitle = a.title?.trim()
      || (isBlocker
        ? (a.actionNeeded?.trim() || t('inbox.extract.group.blockers'))
        : (a.proposalId ? t('inbox.extract.acceptance.proposal', { id: shortId(a.proposalId) }) : t('inbox.extract.group.acceptances')))
    const docs = a.docs ?? []
    const htmlDocs = docs.filter((d) => isHtmlDocPath(d.path))
    const files = a.files ?? []
    const links = (a.links ?? []).flatMap((l) => {
      const href = safeExternalHref(l.url)
      return href ? [{ ...l, url: href }] : []
    })
    const images = a.images ?? []
    const criteria = a.criteria ?? []
    const replies = a.replies ?? []
    const linkedTodos = a.todos ?? []
    const docLinks = (() => {
      const list = [...docs]
      const fallbackDoc = a.projectDocPath ?? linkedProject?.docPath ?? undefined
      if (list.length === 0 && fallbackDoc) {
        list.push({ path: fallbackDoc, ...(projectName ? { title: projectName } : {}) })
      }
      return list
    })()
    const noteText = a.decisionNote?.trim() || a.reason?.trim() || ''
    const decidedByLabel = a.decidedBy === 'system'
      ? t('inbox.completed.decidedBySystem')
      : t('inbox.completed.decidedByUser')

    return (
      <Card as="article" className="ext-card ext-acc is-completed" aria-label={cardTitle} data-testid={`completed-acceptance-${a.id}`}>
        <header className="ext-acc-header">
          <div className="ext-acc-meta">
            <div className="ext-acc-meta-main">
              <span className={cx('inbox-done-pill', outcome.tone === 'ok' ? 'is-ok' : outcome.tone === 'rej' ? 'is-rej' : 'is-muted')}>
                {outcome.label}
              </span>
              <span className="ext-acc-owner">{ownerLabel}</span>
              {decidedRel && (
                <>
                  <span className="ext-acc-dot" aria-hidden>·</span>
                  <span className="ext-acc-rel">{decidedRel}</span>
                </>
              )}
              <span className="ext-acc-dot" aria-hidden>·</span>
              <span className="ext-acc-rel">{decidedByLabel}</span>
              {isBlocker && (
                <span className="ext-low">{t(`inbox.extract.blocker.kind.${a.blockerKind ?? 'input'}`)}</span>
              )}
              {!isBlocker && a.proposalId && (
                <span className="ext-acc-proposal">{t('inbox.extract.acceptance.proposal', { id: shortId(a.proposalId) })}</span>
              )}
            </div>
          </div>
          <h3 className="ext-title">{cardTitle}</h3>
        </header>

        {noteText && (
          <div className="inbox-done-note-box">
            <div className="ext-acc-sec-h">{a.status === 'rejected' ? t('inbox.completed.rejectReason') : t('inbox.completed.note')}</div>
            <p className="inbox-done-note-text">{noteText}</p>
          </div>
        )}

        {isBlocker ? (
          <>
            {a.actionNeeded?.trim() && (
              <AcceptanceMarkdown
                text={a.actionNeeded.trim()}
                className="ext-blocker-need"
                onOpenDoc={onOpenDoc}
                onPreviewDoc={onPreviewDoc}
                onOpenLink={onOpenLink}
              />
            )}
            {a.context?.trim() && (
              <div className="ext-acc-sec">
                <div className="ext-acc-sec-h">{t('inbox.extract.blocker.stuckAt')}</div>
                <AcceptanceMarkdown text={a.context.trim()} onOpenDoc={onOpenDoc} onPreviewDoc={onPreviewDoc} onOpenLink={onOpenLink} />
              </div>
            )}
          </>
        ) : (
          <>
            {a.summary?.trim() && (
              <div className="ext-acc-sec">
                <AcceptanceMarkdown text={a.summary.trim()} onOpenDoc={onOpenDoc} onPreviewDoc={onPreviewDoc} onOpenLink={onOpenLink} />
              </div>
            )}
            {a.context?.trim() && (
              <div className="ext-acc-sec">
                {a.summary?.trim() && <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.context')}</div>}
                <AcceptanceMarkdown text={a.context.trim()} onOpenDoc={onOpenDoc} onPreviewDoc={onPreviewDoc} onOpenLink={onOpenLink} />
              </div>
            )}
            {criteria.length > 0 && (
              <div className="ext-acc-sec">
                <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.criteria')}</div>
                <ul className="ext-acc-criteria">
                  {criteria.map((c, i) => (
                    <li key={i}>
                      <AcceptanceMarkdown text={c} compact onOpenDoc={onOpenDoc} onPreviewDoc={onPreviewDoc} onOpenLink={onOpenLink} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

        {(files.length > 0 || htmlDocs.length > 0) && (
          <div className="ext-acc-sec">
            <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.filesCount', { n: files.length + htmlDocs.length })}</div>
            <div className="ext-acc-att-strip">
              {htmlDocs.map((doc) => {
                const label = doc.title?.trim() || baseName(doc.path)
                return (
                  <button
                    key={`doc:${doc.path}`}
                    type="button"
                    title={doc.path}
                    className="ext-acc-att-chip"
                    onClick={() => (onPreviewDoc ? onPreviewDoc(doc) : onOpenDoc?.(doc.path))}
                  >
                    <FileCode2 size={14} aria-hidden />
                    <span className="ext-acc-att-label">{label}</span>
                  </button>
                )
              })}
              {files.map((f) => {
                const dev = f.deviceId ? deviceById.get(f.deviceId) : undefined
                const devName = f.deviceId ? (f.deviceName ?? dev?.name ?? f.deviceId) : t('wb.preview.hubHosted')
                const hasHubCopy = Boolean(f.attachmentId)
                const devOnline = hasHubCopy || (dev ? dev.state !== 'offline' : true)
                const displayPath = f.path || f.name || f.attachmentId || 'file'
                const fileKey = openFileKey({ path: displayPath, deviceId: f.deviceId, attachmentId: f.attachmentId })
                const isOpen = activeFileKey === fileKey
                const label = f.title?.trim() || f.name?.trim() || baseName(displayPath)
                const sizeLabel = f.size !== undefined && f.size > 0 ? formatBytes(f.size) : undefined
                return (
                  <button
                    key={fileKey}
                    type="button"
                    aria-current={isOpen ? 'true' : undefined}
                    className={cx('ext-acc-att-chip', isOpen && 'is-active', !devOnline && 'is-offline')}
                    onClick={() => onOpenFile?.({ ...f, ...(f.deviceId ? { deviceName: devName } : {}) })}
                  >
                    <FileTypeIcon name={baseName(displayPath)} size={14} />
                    <span className="ext-acc-att-label">{label}</span>
                    {sizeLabel && <span className="ext-acc-att-size">{sizeLabel}</span>}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {links.length > 0 && (
          <div className="ext-acc-sec">
            <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.linksCount', { n: links.length })}</div>
            <div className="ext-acc-att-strip">
              {links.map((l) => {
                const label = linkDisplayLabel(l.url, l.title)
                return (
                  <span key={l.url} className="ext-acc-url-chip-wrap">
                    <a
                      href={l.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ext-acc-att-chip"
                      onClick={(e) => {
                        if (onOpenLink) {
                          e.preventDefault()
                          onOpenLink(l.url)
                        }
                      }}
                    >
                      <Globe size={13} aria-hidden />
                      <span className="ext-acc-att-label">{label}</span>
                      <ExternalLink size={11} className="ext-acc-att-ext" aria-hidden />
                    </a>
                    {onOpenLink && (
                      <button
                        type="button"
                        className="ext-acc-url-ext"
                        aria-label={t('inbox.extract.acceptance.openExternalLink')}
                        onClick={() => openExternal(l.url)}
                      >
                        <ExternalLink size={12} aria-hidden />
                      </button>
                    )}
                  </span>
                )
              })}
            </div>
          </div>
        )}

        {images.length > 0 && (
          <div className="ext-acc-sec">
            <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.images')}</div>
            <div className="ext-img-grid">
              {images.map((img, idx) => {
                const dev = img.deviceId ? deviceById.get(img.deviceId) : undefined
                const devOnline = dev ? dev.state !== 'offline' : true
                const devName = img.deviceName ?? dev?.name
                const key = img.deviceId && img.path
                  ? `dev:${img.deviceId}:${img.path}`
                  : img.attachmentId
                    ? `att:${img.attachmentId}`
                    : `url:${img.url ?? String(idx)}`
                return (
                  <AcceptanceImageThumb
                    key={key}
                    image={img}
                    deviceOnline={devOnline}
                    deviceName={devName}
                    onPreview={onPreviewImage}
                  />
                )
              })}
            </div>
          </div>
        )}

        {(a.projectId || a.sessionId || a.ownerSessionId || docLinks.length > 0 || linkedTodos.length > 0) && (
          <div className="ext-acc-sec">
            <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.links')}</div>
            <div className="ext-chips">
              {a.projectId && onOpenProject && (
                <button type="button" className="ext-ctx-chip" onClick={() => onOpenProject(a.projectId!)}>
                  <Folder size={13} aria-hidden />
                  <span>{t('inbox.extract.acceptance.openProject', { name: projectName ?? shortId(a.projectId) })}</span>
                </button>
              )}
              {a.sessionId && onOpenSession && (
                <button type="button" className="ext-ctx-chip" onClick={() => onOpenSession(a.sessionId!)}>
                  <MessageSquare size={13} aria-hidden />
                  <span>{t('inbox.extract.acceptance.openSession', { title: a.sessionTitle?.trim() || shortId(a.sessionId) })}</span>
                </button>
              )}
              {a.ownerSessionId && a.ownerSessionId !== a.sessionId && onOpenSession && (
                <button type="button" className="ext-ctx-chip" onClick={() => onOpenSession(a.ownerSessionId!)}>
                  <MessageSquare size={13} aria-hidden />
                  <span>{t('inbox.extract.acceptance.openOwnerSession', { owner: ownerLabel })}</span>
                </button>
              )}
              {(onOpenDoc || onPreviewDoc) && docLinks.map((doc) => {
                const label = doc.title?.trim() || doc.path.split('/').pop() || doc.path
                const isHtml = isHtmlDocPath(doc.path)
                return (
                  <button
                    key={doc.path}
                    type="button"
                    className="ext-ctx-chip"
                    title={doc.path}
                    onClick={() => (isHtml && onPreviewDoc ? onPreviewDoc(doc) : onOpenDoc?.(doc.path))}
                  >
                    {isHtml ? <FileCode2 size={13} aria-hidden /> : <FileText size={13} aria-hidden />}
                    <span>{t('inbox.extract.acceptance.openDoc', { title: label })}</span>
                  </button>
                )
              })}
              {linkedTodos.map((td) => (
                <button
                  key={td.todoId}
                  type="button"
                  className="ext-ctx-chip"
                  disabled={!onOpenDoc}
                  title={td.docPath}
                  onClick={() => onOpenDoc?.(td.docPath)}
                >
                  <CheckSquare size={13} aria-hidden />
                  <span>{td.text?.trim() || td.todoId}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {replies.length > 0 && (
          <div className="ext-acc-sec">
            <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.replies')}</div>
            <div className="ext-acc-thread">
              {replies.map((rep) => (
                rep.by === 'user' ? (
                  <div key={rep.id} className="ext-chat-turn is-user">
                    <div className="ext-chat-bubble">
                      <PlainTextWithLinks text={rep.text} onOpenUrl={onOpenLink} onOpenDoc={(docPath) => onOpenDoc?.(docPath)} />
                    </div>
                    <span className="ext-chat-time">{safeRelTime(rep.createdAt, lang)}</span>
                  </div>
                ) : (
                  <div key={rep.id} className="ext-chat-turn is-agent">
                    <div className="ext-chat-agent-bubble">
                      <div className="ext-chat-head">
                        <span className="ext-chat-head-left">
                          <span className="ext-chat-status-dot" aria-hidden />
                          <span className="ext-chat-who">
                            {t(rep.action === 'reply' ? 'inbox.extract.acceptance.replyByAgentReply' : 'inbox.extract.acceptance.replyByAgent', { owner: ownerLabel })}
                          </span>
                        </span>
                        <span className="ext-chat-time">{safeRelTime(rep.createdAt, lang)}</span>
                      </div>
                      <AcceptanceMarkdown text={rep.text} className="ext-chat-agent-body" onOpenDoc={onOpenDoc} onPreviewDoc={onPreviewDoc} onOpenLink={onOpenLink} />
                    </div>
                  </div>
                )
              ))}
            </div>
          </div>
        )}
      </Card>
    )
  }

  if (item.kind === 'proposal') {
    const p = item.proposal
    const targetObj = p.target ?? { mode: 'new' as const }
    const goalText = typeof p.goal === 'string' ? p.goal.trim() : ''
    const doneWhenList = Array.isArray(p.doneWhen) ? p.doneWhen : []
    const proj = targetObj.projectId ? liveProjects.data.find((x) => x.id === targetObj.projectId) : undefined
    const target = proposalTargetView(targetObj)
    const dev = targetObj.deviceId ? deviceById.get(targetObj.deviceId) : undefined
    const targetLine = target.mode === 'reuse'
      ? t('inbox.extract.proposal.targetReuse', { session: target.sessionShort ?? t('inbox.extract.proposal.unknownSession') })
      : target.mode === 'project_bot'
        ? t('inbox.extract.proposal.targetProjectBot', {
            project: proj?.name ?? targetObj.projectId ?? t('inbox.extract.proposal.unknownAgent'),
          })
        : t('inbox.extract.proposal.targetNew', {
            device: dev?.name ?? target.deviceId ?? t('inbox.extract.proposal.unknownDevice'),
            agent: target.agentId ?? t('inbox.extract.proposal.unknownAgent'),
            cwd: target.cwd ?? t('inbox.extract.proposal.unknownCwd'),
          })
    const noteText = p.rejectionReason?.trim() || p.decisionNote?.trim() || ''

    return (
      <Card as="article" className="ext-card is-completed" aria-label={p.title} data-testid={`completed-proposal-${p.id}`}>
        <div className="ext-meta">
          <span className={cx('inbox-done-pill', outcome.tone === 'ok' ? 'is-ok' : outcome.tone === 'rej' ? 'is-rej' : 'is-muted')}>
            {outcome.label}
          </span>
          <span className="ext-kind">{t('inbox.extract.group.proposals')}</span>
          <span className="ext-time">{decidedRel}</span>
        </div>
        <h3 className="ext-title">{p.title}</h3>
        {proj && (
          <p className="ext-proj-badge">
            <Folder size={13} aria-hidden />
            <span>{proj.name}</span>
          </p>
        )}
        <p className="ext-target-line">{t('inbox.extract.proposal.handoff')}：{targetLine}</p>

        {noteText && (
          <div className="inbox-done-note-box">
            <div className="ext-acc-sec-h">{p.status === 'rejected' ? t('inbox.completed.rejectReason') : t('inbox.completed.note')}</div>
            <p className="inbox-done-note-text">{noteText}</p>
          </div>
        )}

        {goalText && (
          <div className="ext-acc-sec">
            <div className="ext-acc-sec-h">{t('inbox.extract.proposal.goal')}</div>
            <AcceptanceMarkdown text={goalText} onOpenDoc={onOpenDoc} onPreviewDoc={onPreviewDoc} onOpenLink={onOpenLink} />
          </div>
        )}

        {doneWhenList.length > 0 && (
          <div className="ext-acc-sec">
            <div className="ext-acc-sec-h">{t('inbox.extract.proposal.doneWhen')}</div>
            <ul className="ext-acc-criteria">
              {doneWhenList.map((d, i) => <li key={i}>{d}</li>)}
            </ul>
          </div>
        )}

        {p.resultSummary?.trim() && (
          <div className="ext-acc-sec">
            <div className="ext-acc-sec-h">{t('inbox.completed.resultSummary')}</div>
            <AcceptanceMarkdown text={p.resultSummary.trim()} onOpenDoc={onOpenDoc} onPreviewDoc={onPreviewDoc} onOpenLink={onOpenLink} />
          </div>
        )}

        {(proj?.id || targetObj.sessionId) && (
          <div className="ext-actions">
            {proj?.id && onOpenProject && (
              <Button size="sm" variant="ghost" onClick={() => onOpenProject(proj.id)}>
                {t('inbox.extract.acceptance.openProject', { name: proj.name })}
              </Button>
            )}
            {targetObj.sessionId && onOpenSession && (
              <Button size="sm" variant="ghost" onClick={() => onOpenSession(targetObj.sessionId!)}>
                {t('inbox.live.openSession')}
              </Button>
            )}
          </div>
        )}
      </Card>
    )
  }

  // confirmation (agent-initiated stop / archive confirmation)
  const c = item.confirmation
  const actionLabel = t(c.action === 'agent_stop' ? 'inbox.extract.confirm.agentStop' : 'inbox.extract.confirm.sessionArchive')
  const safeTitle = c.privacy !== 'normal'
    ? t('inbox.extract.confirm.privateTitle')
    : (c.sessionTitle ?? '').trim() || t('inbox.live.untitled')
  const safeReason = (c.reason ?? '').trim()
  const uiAgentKey = c.deviceId ? `${c.deviceId}:${c.agentId}` : c.agentId
  const agentName = liveAgents.data.find((a) => a.id === uiAgentKey || a.id === c.agentId)?.name ?? (c.agentId || '—')
  const deviceName = c.deviceName ?? (c.deviceId ? deviceById.get(c.deviceId)?.name : undefined) ?? c.deviceId ?? t('inbox.extract.confirm.unknownDevice')
  const sess = liveSessions.data.find((s) => s.id === c.sessionId)
  const sessProj = sess?.projectId ? liveProjects.data.find((p) => p.id === sess.projectId) : undefined

  return (
    <Card as="article" className="ext-card is-completed" aria-label={safeTitle} data-testid={`completed-confirmation-${c.id}`}>
      <div className="ext-meta">
        <span className={cx('inbox-done-pill', outcome.tone === 'ok' ? 'is-ok' : outcome.tone === 'rej' ? 'is-rej' : 'is-muted')}>
          {outcome.label}
        </span>
        <span className="ext-kind">{actionLabel}</span>
        {c.dropQueue && <span className="ext-low">{t('inbox.extract.confirm.dropQueue')}</span>}
        <span className="ext-time">{decidedRel}</span>
      </div>
      <h3 className="ext-title">{safeTitle}</h3>
      {sessProj && (
        <p className="ext-proj-badge">
          <Folder size={13} aria-hidden />
          <span>{sessProj.name}</span>
        </p>
      )}
      <p className="ext-target-line">{t('inbox.extract.confirm.agentDevice', { agent: agentName, device: deviceName })}</p>
      {safeReason !== '' && (
        <p className="ext-why">{t('inbox.extract.confirm.reasonLabel')}：{safeReason}</p>
      )}
      {c.decisionReason?.trim() && (
        <div className="inbox-done-note-box">
          <div className="ext-acc-sec-h">{c.status === 'rejected' ? t('inbox.completed.rejectReason') : t('inbox.completed.note')}</div>
          <p className="inbox-done-note-text">{c.decisionReason.trim()}</p>
        </div>
      )}
      {onOpenSession && (
        <div className="ext-actions">
          <Button size="sm" variant="ghost" onClick={() => onOpenSession(c.sessionId)}>
            {t('inbox.live.openSession')}
          </Button>
        </div>
      )}
    </Card>
  )
}
