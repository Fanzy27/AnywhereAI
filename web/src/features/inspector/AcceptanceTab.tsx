/**
 * In-Chat Acceptance Tab for the Right Inspector Sidebar.
 *
 * Lets the owner inspect deliverables (files / HTML docs / images / URLs), approve, reject,
 * or send inline revision replies WITHOUT leaving the current Chat conversation — plus jump
 * straight to the child Work Agent session via `查看执行会话 →`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, ExternalLink, Inbox as InboxIcon, Loader2, Maximize2, Minimize2, PackageCheck, RefreshCw } from 'lucide-react'
import type { PageProps } from '../../App'
import type { InboxItem } from '../../data/types'
import { useActivePage } from '../../lib/active'
import { docBackend, useDemoMode, useLiveMode } from '../../lib/api'
import { fetchAttachmentBlobUrl } from '../../lib/api/attachments'
import { fetchDocAssetDataUrl } from '../../lib/api/docAssets'
import { useTrueFullscreen } from '../../lib/fullscreen'
import {
  errorCodeOf,
  isAcceptanceActiveForUser,
  isAcceptanceDrafting,
  isAcceptanceWaitingAgent,
  markAcceptanceRead,
  shortId,
  useCompletedInbox,
  useExtractionInbox,
  useResolvedAcceptance,
  type Acceptance,
  type AcceptanceDocLink,
  type AcceptanceFileLink,
  type AcceptanceImage,
} from '../../lib/api/extraction'
import { useT } from '../../lib/i18n'
import { openExternal } from '../../lib/native'
import { useStore } from '../../lib/store'
import { Button, IconButton, Overlay, cx } from '../../ui'
import { AcceptanceCard } from '../extraction/ExtractionCards'
import { CompletedInboxDetail } from '../extraction/CompletedInboxDetail'
import { openDocQuickPreview } from '../docs/docQuickPreview'
import { ProposalCard } from '../ProposalCard'
import { errText } from '../live/errors'
import { useLiveDevices } from '../live/useLive'
import { baseName, type FileOpenRequest } from './model'
import { downloadAttachmentFile, downloadSessionFile, fetchDeviceImageBlobUrl } from './viewers/fileLoader'
import { HtmlViewer } from './viewers/HtmlViewer'
import { ImageViewer } from './viewers/ImageViewer'

export interface SessionAcceptanceContext {
  sessionId?: string
  projectId?: string
  isSuper?: boolean
}

/**
 * Filter active/pending acceptances relevant to the current chat conversation:
 * - Super Agent (Chief): owner matches OR all pending acceptances (active-for-user first, newest first).
 * - Project conversation (Project Bot or Project child session): same projectId OR same session/ownerSession.
 * - Direct session: sessionId OR ownerSessionId matches.
 */
export function selectSessionAcceptances(
  acceptances: readonly Acceptance[],
  ctx: SessionAcceptanceContext,
): Acceptance[] {
  const { sessionId, projectId, isSuper } = ctx
  if (!isSuper && !projectId && !sessionId) return []

  const seen = new Set<string>()
  const matched: Acceptance[] = []
  for (const a of acceptances) {
    if (!a || !a.id || seen.has(a.id)) continue
    const isPending = a.status === 'pending' && !isAcceptanceDrafting(a) && (isAcceptanceActiveForUser(a) || isAcceptanceWaitingAgent(a))
    if (!isPending) continue

    let relevant = false
    if (isSuper) {
      relevant = (Boolean(sessionId) && (a.ownerSessionId === sessionId || a.originSessionId === sessionId)) || a.status === 'pending'
    } else if (projectId) {
      relevant =
        a.projectId === projectId
        || (Boolean(sessionId) && (a.ownerSessionId === sessionId || a.sessionId === sessionId || a.originSessionId === sessionId))
    } else if (sessionId) {
      relevant = a.sessionId === sessionId || a.ownerSessionId === sessionId || a.originSessionId === sessionId
    }

    if (!relevant) continue
    seen.add(a.id)
    matched.push(a)
  }

  return matched.sort((a, b) => {
    const aActive = isAcceptanceActiveForUser(a) ? 0 : 1
    const bActive = isAcceptanceActiveForUser(b) ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    const aTs = a.updatedAt ?? a.createdAt ?? 0
    const bTs = b.updatedAt ?? b.createdAt ?? 0
    if (bTs !== aTs) return bTs - aTs
    return (b.createdAt ?? 0) - (a.createdAt ?? 0)
  })
}

export interface AcceptanceTabProps {
  sessionId?: string
  projectId?: string
  isSuper?: boolean
  selectedAcceptanceId?: string | null
  onSelectAcceptance?: (id: string) => void
  go: PageProps['go']
  onOpenWorkSession?: (sessionId: string) => void
  onOpenFile?: (req: FileOpenRequest, opts?: { newTab?: boolean }) => void
  /** Optional link handler (e.g. Inspector built-in Browser tab). */
  onOpenUrl?: (url: string) => void
  /** Optional currently open file key in Inspector Files tab for active chip state. */
  activeFileKey?: string | null
}

function LightboxImage({
  image,
  initialSrc,
  onDownload,
}: {
  image: AcceptanceImage
  initialSrc?: string
  onDownload?: () => void
}) {
  const t = useT()
  const directSrc = initialSrc ?? (!image.deviceId && !image.attachmentId ? image.url : undefined)
  const [src, setSrc] = useState<string | undefined>(directSrc)
  const [failedCode, setFailedCode] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setFailedCode(null)
    if (initialSrc) {
      setSrc(initialSrc)
      return
    }
    if (image.deviceId && image.path) {
      setSrc(undefined)
      void fetchDeviceImageBlobUrl(image.deviceId, image.path, image.mimeType || 'image/png')
        .then((u) => { if (!cancelled) setSrc(u) })
        .catch((e) => { if (!cancelled) setFailedCode(errorCodeOf(e)) })
    } else if (image.attachmentId) {
      setSrc(undefined)
      void fetchAttachmentBlobUrl(image.attachmentId)
        .then((u) => { if (!cancelled) setSrc(u) })
        .catch((e) => { if (!cancelled) setFailedCode(errorCodeOf(e)) })
    } else if (image.url) {
      setSrc(image.url)
    } else {
      setSrc(undefined)
      setFailedCode('E_NOT_FOUND')
    }
    return () => { cancelled = true }
  }, [image, initialSrc])

  const displayPath = image.path || image.title || image.caption || image.url || 'image.png'
  if (failedCode) {
    return (
      <div className="orca-modal-preview">
        <div className="orca-pane-empty" role="alert">
          <span>{t('wb.preview.imageError')} · {errText(t, failedCode)}</span>
          {onDownload && (
            <Button size="sm" variant="secondary" onClick={onDownload}>
              {t('wb.preview.download')}
            </Button>
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="orca-modal-preview">
      <ImageViewer filePath={displayPath} blobUrl={src} onDownload={onDownload} />
    </div>
  )
}

function acceptanceLabel(a: Acceptance, fallback: string): string {
  const raw = a.title?.trim() || a.actionNeeded?.trim() || ''
  if (raw) return raw.length > 26 ? `${raw.slice(0, 25)}…` : raw
  return a.proposalId ? shortId(a.proposalId) : fallback
}

export function AcceptanceTab({
  sessionId,
  projectId,
  isSuper,
  selectedAcceptanceId,
  onSelectAcceptance,
  go,
  onOpenWorkSession,
  onOpenFile,
  onOpenUrl,
  activeFileKey,
}: AcceptanceTabProps) {
  const t = useT()
  const live = useLiveMode()
  const demo = useDemoMode()
  const { toast, inbox, handledIds, sessions, tasks, documentBodies } = useStore()
  const ext = useExtractionInbox()
  const liveDevices = useLiveDevices()
  const deviceNameById = useMemo(
    () => new Map(liveDevices.data.map((d) => [d.id, d.name])),
    [liveDevices.data],
  )

  const liveAcceptances = useMemo(
    () => (live ? selectSessionAcceptances(ext.data.acceptances, { sessionId, projectId, isSuper }) : []),
    [live, ext.data.acceptances, sessionId, projectId, isSuper],
  )
  const completed = useCompletedInbox()
  const completedAcceptances = useMemo(
    () => completed.items.flatMap((it) => (it.kind === 'acceptance' ? [it.acceptance] : [])),
    [completed.items],
  )

  // Demo mode fallback: surface unhandled store inbox items relevant to the current chat.
  const demoItems = useMemo<InboxItem[]>(() => {
    if (live || !demo) return []
    const handled = new Set(handledIds)
    const open = inbox.filter((item) => !handled.has(item.id))
    if (isSuper) return open
    if (!sessionId) return open
    const cur = sessions.find((s) => s.id === sessionId)
    if (!cur) return []
    const linkedProposalId = cur.taskId ? tasks.find((tk) => tk.id === cur.taskId)?.proposalId : undefined
    return open.filter((item) => item.agentId === cur.agentId || (linkedProposalId && item.id === linkedProposalId))
  }, [live, demo, inbox, handledIds, isSuper, sessionId, sessions, tasks])

  const activePage = useActivePage()
  const [internalId, setInternalId] = useState<string | null>(selectedAcceptanceId ?? null)
  const [refreshing, setRefreshing] = useState(false)
  const [lightbox, setLightbox] = useState<{ image: AcceptanceImage; src?: string } | null>(null)
  const [previewDoc, setPreviewDoc] = useState<{ path: string; title: string; body: string | null; loading: boolean; error: string | null } | null>(null)
  const [previewDocFullscreen, setPreviewDocFullscreen] = useState(false)
  const previewDocSeqRef = useRef(0)
  const cardWrapRef = useRef<HTMLDivElement>(null)
  const closePreviewDoc = useCallback(() => {
    setPreviewDoc(null)
    setPreviewDocFullscreen(false)
  }, [])
  const previewDocFs = useTrueFullscreen({
    active: previewDocFullscreen && previewDoc !== null,
    onChange: setPreviewDocFullscreen,
    enabled: activePage,
    ownDialogSelector: '[role="dialog"]:has([data-testid="acceptance-html-doc-preview"])',
  })

  useEffect(() => {
    if (selectedAcceptanceId) {
      setInternalId(selectedAcceptanceId)
    }
  }, [selectedAcceptanceId])

  const activeTargetId = selectedAcceptanceId || internalId || undefined
  const activeLive = useMemo<Acceptance | null>(() => {
    if (liveAcceptances.length === 0) return null
    if (selectedAcceptanceId) {
      const explicit = liveAcceptances.find((a) => a.id === selectedAcceptanceId)
      if (explicit) return explicit
    }
    if (internalId) {
      const found = liveAcceptances.find((a) => a.id === internalId)
      if (found) return found
    }
    return liveAcceptances[0] ?? null
  }, [liveAcceptances, selectedAcceptanceId, internalId])

  const explicitTargetMissingFromPending = Boolean(
    live && activeTargetId && !liveAcceptances.some((a) => a.id === activeTargetId),
  )
  const resolvedCompleted = useResolvedAcceptance(
    explicitTargetMissingFromPending ? activeTargetId : undefined,
    {
      acceptances: ext.data.acceptances,
      draftingAcceptances: ext.data.draftingAcceptances,
      completedAcceptances,
      enabled: live && explicitTargetMissingFromPending,
    },
  )
  const activeCompleted = explicitTargetMissingFromPending && resolvedCompleted && resolvedCompleted.status !== 'pending'
    ? resolvedCompleted
    : null

  const activeDemo = useMemo<InboxItem | null>(() => {
    if (live || demoItems.length === 0) return null
    if (selectedAcceptanceId) {
      const explicit = demoItems.find((i) => i.id === selectedAcceptanceId)
      if (explicit) return explicit
    }
    if (internalId) {
      const found = demoItems.find((i) => i.id === internalId)
      if (found) return found
    }
    return demoItems[0] ?? null
  }, [live, demoItems, selectedAcceptanceId, internalId])

  const demoWorkSessionId = useMemo<string | undefined>(() => {
    if (!activeDemo) return undefined
    const task = tasks.find((tk) => tk.proposalId === activeDemo.id)
    if (task) {
      const byTask = sessions.find((s) => s.taskId === task.id && s.state !== 'archived')
      if (byTask) return byTask.id
    }
    const byAgent = sessions.find((s) => s.agentId === activeDemo.agentId && s.state !== 'archived' && s.id !== sessionId)
    return byAgent?.id
  }, [activeDemo, tasks, sessions, sessionId])

  useEffect(() => {
    if (!selectedAcceptanceId) return
    cardWrapRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
  }, [selectedAcceptanceId, activeLive?.id, activeDemo?.id])

  // Viewing an acceptance card in Inspector AcceptanceTab immediately syncs read state across surfaces.
  useEffect(() => {
    if (!live || !activeLive || !isAcceptanceActiveForUser(activeLive)) return
    const activeAt = activeLive.updatedAt ?? activeLive.createdAt ?? 0
    if (activeLive.readAt && activeLive.readAt >= activeAt) return
    void markAcceptanceRead(activeLive.id)
  }, [live, activeLive?.id, activeLive?.updatedAt, activeLive?.readAt])

  const handleSelect = useCallback((id: string) => {
    setInternalId(id)
    onSelectAcceptance?.(id)
  }, [onSelectAcceptance])

  const handleRefresh = useCallback(async () => {
    if (!live || refreshing) return
    setRefreshing(true)
    try {
      await ext.refresh()
    } finally {
      setRefreshing(false)
    }
  }, [live, refreshing, ext])

  const handleOpenAcceptanceFile = useCallback((file: AcceptanceFileLink, opts?: { newTab?: boolean }) => {
    if (!onOpenFile) return
    const displayPath = file.path || file.name || file.attachmentId || 'file'
    const devName = file.deviceId ? (file.deviceName ?? deviceNameById.get(file.deviceId)) : undefined
    onOpenFile({
      path: displayPath,
      ...(file.deviceId ? { deviceId: file.deviceId, ...(devName ? { deviceName: devName } : {}) } : {}),
      ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
      ...(file.size !== undefined ? { byteSize: file.size } : {}),
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      ...(file.sha256 ? { sha256: file.sha256 } : {}),
      ...(file.title || file.name ? { title: file.title ?? file.name } : {}),
      ...(file.description ? { description: file.description } : {}),
    }, opts)
  }, [onOpenFile, deviceNameById])

  const handlePreviewImage = useCallback((image: AcceptanceImage, resolvedSrc?: string) => {
    if (image.deviceId && image.path && onOpenFile) {
      handleOpenAcceptanceFile({
        deviceId: image.deviceId,
        deviceName: image.deviceName ?? deviceNameById.get(image.deviceId),
        path: image.path,
        ...(image.title || image.caption ? { title: image.title || image.caption } : {}),
        ...(image.caption && image.title ? { description: image.caption } : {}),
      })
      return
    }
    setLightbox({ image, src: resolvedSrc })
  }, [onOpenFile, handleOpenAcceptanceFile, deviceNameById])

  const handlePreviewDoc = useCallback((doc: AcceptanceDocLink) => {
    const seq = ++previewDocSeqRef.current
    const title = doc.title?.trim() || baseName(doc.path)
    const cached = documentBodies[doc.path]
    if (typeof cached === 'string') {
      setPreviewDoc({ path: doc.path, title, body: cached, loading: false, error: null })
      return
    }
    setPreviewDoc({ path: doc.path, title, body: null, loading: true, error: null })
    void docBackend().get(doc.path)
      .then((res) => {
        if (previewDocSeqRef.current !== seq) return
        if (!res) {
          setPreviewDoc({ path: doc.path, title, body: null, loading: false, error: 'E_DOC_NOT_FOUND' })
          return
        }
        setPreviewDoc({ path: doc.path, title, body: res.body, loading: false, error: null })
      })
      .catch((e) => {
        if (previewDocSeqRef.current !== seq) return
        setPreviewDoc({ path: doc.path, title, body: null, loading: false, error: errorCodeOf(e) })
      })
  }, [documentBodies])

  const resolvePreviewDocImage = useCallback(
    (rawSrc: string) => fetchDocAssetDataUrl(rawSrc, previewDoc?.path),
    [previewDoc?.path],
  )

  const handleOpenLink = useCallback((url: string) => {
    if (onOpenUrl) onOpenUrl(url)
    else openExternal(url)
  }, [onOpenUrl])

  const totalCount = live ? liveAcceptances.length : demoItems.length

  return (
    <div className="aa-acc-pane" data-testid="inspector-acceptance-pane">
      <div className="orca-pane-toolbar">
        <div className="orca-pane-title">
          <PackageCheck size={13} aria-hidden />
          <span>{t('wb.tabs.acceptance')}</span>
          {totalCount > 0 && <span className="orca-pane-count">{totalCount}</span>}
        </div>
        <div className="orca-pane-actions">
          {live && (
            <button
              type="button"
              className="orca-icon-btn"
              title={t('wb.acc.refresh')}
              aria-label={t('wb.acc.refresh')}
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={13} className={refreshing ? 'cx-spin' : undefined} aria-hidden />
            </button>
          )}
          <button
            type="button"
            className="aa-acc-inbox-btn"
            data-testid="acceptance-open-inbox"
            title={t('wb.acc.openInbox')}
            onClick={() => go('inbox', activeLive ? `acc:${activeLive.id}` : activeDemo?.id)}
          >
            <InboxIcon size={12} aria-hidden />
            <span>{t('wb.acc.openInbox')}</span>
          </button>
        </div>
      </div>

      {/* Live multi-acceptance compact switcher */}
      {live && liveAcceptances.length > 1 && (
        <div className="aa-acc-switcher" role="tablist" aria-label={t('wb.acc.switchList')} data-testid="acceptance-switcher">
          {liveAcceptances.map((item) => {
            const active = activeLive?.id === item.id
            const waiting = isAcceptanceWaitingAgent(item)
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`acceptance-pill-${item.id}`}
                className={cx('aa-acc-pill', active && 'is-active', waiting && 'is-waiting')}
                title={item.title || item.id}
                onClick={() => handleSelect(item.id)}
              >
                <span className={cx('aa-acc-pill-dot', waiting ? 'is-waiting' : 'is-pending')} aria-hidden />
                <span className="aa-acc-pill-text">{acceptanceLabel(item, t('wb.tabs.acceptance'))}</span>
              </button>
            )
          })}
        </div>
      )}

      {/* Demo multi-item compact switcher */}
      {!live && demo && demoItems.length > 1 && (
        <div className="aa-acc-switcher" role="tablist" aria-label={t('wb.acc.switchList')} data-testid="acceptance-switcher">
          {demoItems.map((item) => {
            const active = activeDemo?.id === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`acceptance-pill-${item.id}`}
                className={cx('aa-acc-pill', active && 'is-active')}
                title={item.title}
                onClick={() => handleSelect(item.id)}
              >
                <span className="aa-acc-pill-dot is-pending" aria-hidden />
                <span className="aa-acc-pill-text">{item.title.length > 24 ? `${item.title.slice(0, 23)}…` : item.title}</span>
              </button>
            )
          })}
        </div>
      )}

      <div className="aa-acc-scroll">
        {live && activeCompleted ? (
          <div
            ref={cardWrapRef}
            className="aa-acc-card-wrap"
            data-testid="acceptance-completed-wrap"
            data-acceptance-id={activeCompleted.id}
          >
            <CompletedInboxDetail
              key={activeCompleted.id}
              item={{
                kind: 'acceptance',
                id: activeCompleted.id,
                decidedAt: activeCompleted.decidedAt ?? activeCompleted.updatedAt ?? activeCompleted.createdAt,
                acceptance: activeCompleted,
              }}
              onChanged={async () => {
                await Promise.all([ext.refresh(), completed.refresh()])
              }}
              onOpenSession={onOpenWorkSession ?? ((sid) => go('chat', sid))}
              onOpenDoc={(docPath) => openDocQuickPreview({ path: docPath })}
              onPreviewDoc={handlePreviewDoc}
              onOpenFile={onOpenFile ? handleOpenAcceptanceFile : undefined}
              onOpenLink={handleOpenLink}
              onPreviewImage={handlePreviewImage}
              activeFileKey={activeFileKey}
            />
          </div>
        ) : live && activeLive ? (
          <div
            ref={cardWrapRef}
            className={cx('aa-acc-card-wrap', selectedAcceptanceId === activeLive.id && 'is-highlighted')}
            data-testid="acceptance-active-wrap"
            data-acceptance-id={activeLive.id}
            data-highlighted={selectedAcceptanceId === activeLive.id ? 'true' : undefined}
          >
            {activeLive.sessionId && onOpenWorkSession && (
              <div className="aa-acc-jump-bar">
                <span className="aa-acc-jump-meta clamp-1">
                  {activeLive.sessionTitle?.trim() || shortId(activeLive.sessionId)}
                </span>
                <button
                  type="button"
                  className="aa-acc-jump-btn"
                  data-testid="acceptance-view-work-session"
                  onClick={() => onOpenWorkSession(activeLive.sessionId!)}
                >
                  <span>{t('wb.acc.viewWorkSession')}</span>
                  <ArrowUpRight size={12} aria-hidden />
                </button>
              </div>
            )}
            <AcceptanceCard
              key={activeLive.id}
              acceptance={activeLive}
              onChanged={ext.refresh}
              onOpenSession={onOpenWorkSession ?? ((sid) => go('chat', sid))}
              onOpenDoc={(docPath) => openDocQuickPreview({ path: docPath })}
              onPreviewDoc={handlePreviewDoc}
              onOpenFile={onOpenFile ? handleOpenAcceptanceFile : undefined}
              onOpenLink={handleOpenLink}
              onPreviewImage={handlePreviewImage}
              activeFileKey={activeFileKey}
              emphasized
            />
          </div>
        ) : !live && demo && activeDemo ? (
          <div
            ref={cardWrapRef}
            className={cx('aa-acc-card-wrap', selectedAcceptanceId === activeDemo.id && 'is-highlighted')}
            data-testid="acceptance-active-wrap"
            data-acceptance-id={activeDemo.id}
          >
            {demoWorkSessionId && onOpenWorkSession && (
              <div className="aa-acc-jump-bar">
                <span className="aa-acc-jump-meta clamp-1">{activeDemo.source.source}</span>
                <button
                  type="button"
                  className="aa-acc-jump-btn"
                  data-testid="acceptance-view-work-session"
                  onClick={() => onOpenWorkSession(demoWorkSessionId)}
                >
                  <span>{t('wb.acc.viewWorkSession')}</span>
                  <ArrowUpRight size={12} aria-hidden />
                </button>
              </div>
            )}
            <ProposalCard
              key={activeDemo.id}
              item={activeDemo}
              emphasis
              onOpen={() => go('inbox', activeDemo.id)}
            />
          </div>
        ) : live && ext.loading ? (
          <div className="orca-pane-empty" role="status">
            <Loader2 size={16} className="cx-spin" aria-hidden />
            <span>{t('insp.loading')}</span>
          </div>
        ) : (
          <div className="orca-pane-empty" data-testid="acceptance-empty">
            <PackageCheck size={20} strokeWidth={1.6} aria-hidden />
            <div className="aa-acc-empty-title">{t('wb.acc.emptyTitle')}</div>
            <p className="aa-acc-empty-hint">{t('wb.acc.emptyHint')}</p>
            <Button size="sm" variant="ghost" onClick={() => go('inbox')}>
              {t('wb.acc.openInbox')}
            </Button>
          </div>
        )}
      </div>

      {/* Inline HTML deliverable preview overlay (never leaves Chat) */}
      <Overlay
        open={previewDoc !== null}
        onClose={closePreviewDoc}
        title={previewDoc?.title ?? ''}
        draggable={!previewDocFullscreen}
        headerActions={previewDoc ? (
          <div className="orca-overlay-head-actions">
            <button
              type="button"
              className="orca-overlay-doc-btn"
              onClick={() => { const p = previewDoc.path; closePreviewDoc(); go('docs', p) }}
            >
              <ExternalLink size={12} aria-hidden />
              <span>{t('nav.docs')}</span>
            </button>
            <IconButton
              icon={previewDocFullscreen ? Minimize2 : Maximize2}
              size={16}
              label={t(previewDocFullscreen ? 'wb.panel.exitFullscreen' : 'wb.panel.fullscreen')}
              aria-pressed={previewDocFullscreen}
              data-testid="acceptance-doc-preview-fullscreen"
              onClick={previewDocFs.toggle}
            />
          </div>
        ) : undefined}
        className={cx('orca-preview-overlay', previewDocFullscreen && 'is-fullscreen')}
        wide
      >
        {previewDoc && (
          <div className="orca-modal-preview" data-testid="acceptance-html-doc-preview" data-fullscreen={previewDocFullscreen ? 'true' : 'false'}>
            {previewDoc.loading ? (
              <div className="orca-pane-empty">
                <Loader2 size={16} className="cx-spin" aria-hidden />
                <span>{t('insp.files.loading')}</span>
              </div>
            ) : previewDoc.error || previewDoc.body === null ? (
              <div className="orca-pane-empty">
                <span>{previewDoc.error ? errText(t, previewDoc.error) : t('insp.files.unreadable')}</span>
                <Button size="sm" variant="secondary" onClick={() => { const p = previewDoc.path; closePreviewDoc(); go('docs', p) }}>
                  {t('inbox.extract.acceptance.openDoc', { title: t('nav.docs') })}
                </Button>
              </div>
            ) : (
              <HtmlViewer
                filePath={previewDoc.path}
                text={previewDoc.body}
                resolveLocalImage={resolvePreviewDocImage}
              />
            )}
          </div>
        )}
      </Overlay>

      {/* Inline image lightbox overlay (never leaves Chat) */}
      <Overlay
        open={lightbox !== null}
        onClose={() => setLightbox(null)}
        title={lightbox ? (lightbox.image.title?.trim() || lightbox.image.caption?.trim() || (lightbox.image.path ? baseName(lightbox.image.path) : t('inbox.extract.acceptance.images'))) : ''}
        wide
      >
        {lightbox && (
          <LightboxImage
            image={lightbox.image}
            initialSrc={lightbox.src}
            onDownload={(lightbox.image.deviceId && lightbox.image.path) || lightbox.image.attachmentId
              ? () => {
                  const req = lightbox.image.deviceId && lightbox.image.path
                    ? downloadSessionFile({ kind: 'device', deviceId: lightbox.image.deviceId }, lightbox.image.path)
                    : downloadAttachmentFile(lightbox.image.attachmentId!, lightbox.image.title || 'image')
                  void req.then((res) => {
                    if (!res.ok) toast(t('wb.preview.downloadFailed', { reason: errText(t, res.code, res.details, res.message) }), { tone: 'danger' })
                    else if (res.savedPath) toast(t('wb.preview.downloadSaved', { name: res.name }), { tone: 'ok' })
                  })
                }
              : undefined}
          />
        )}
      </Overlay>
    </div>
  )
}
