/**
 * Global lightweight document quick-preview drawer (Markdown + HTML).
 * Renders inside <Overlay wide phoneSheet> over whichever page the user is currently on,
 * keeping scroll position & workflow intact while offering a clear "Edit in Docs ↗" exit.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, ExternalLink, Loader2, Maximize2, Minimize2 } from 'lucide-react'
import type { PageProps } from '../../App'
import type { DocNode } from '../../data/types'
import { docBackend, useDemoMode, useLiveMode } from '../../lib/api'
import { fetchDocAssetDataUrl } from '../../lib/api/docAssets'
import { useTrueFullscreen } from '../../lib/fullscreen'
import { useLang, useT } from '../../lib/i18n'
import { redirectPath } from '../../lib/shard'
import { useStore } from '../../lib/store'
import { Button, IconButton, Overlay, cx } from '../../ui'
import { BODIES } from '../../kernel/demoDocs'
import { isHtmlDocPath } from '../../kernel/docMedia'
import { Markdown, type MdCtx } from '../../kernel/markdownBridge'
import { HtmlViewer } from '../inspector/viewers/HtmlViewer'
import { TodoDetailSheet } from '../todo-launch/TodoDetailSheet'
import { TodoLaunchPopover } from '../todo-launch/TodoLaunchPopover'
import {
  closeDocQuickPreview,
  getDocQuickPreviewState,
  openDocQuickPreview,
  popDocQuickPreview,
  subscribeDocQuickPreview,
} from './docQuickPreview'
import '../../pages/docs/docs.css'
import '../inspector/workbench.css'
import './doc-quick-preview.css'

const flatDocs = (nodes: DocNode[]): DocNode[] =>
  nodes.flatMap((n) => [n, ...(n.children ? flatDocs(n.children) : [])])

export function DocQuickPreviewSheet({ go }: { go: PageProps['go'] }) {
  const state = useSyncExternalStore(subscribeDocQuickPreview, getDocQuickPreviewState, getDocQuickPreviewState)
  const target = state.stack[state.stack.length - 1] ?? null
  const canGoBack = state.stack.length > 1

  const t = useT()
  const lang = useLang()
  const live = useLiveMode()
  const demo = useDemoMode()
  const { docs, todos, documentBodies } = useStore()

  const [fetched, setFetched] = useState<{ path: string; body: string | null; loading: boolean; error: boolean }>({
    path: '',
    body: null,
    loading: false,
    error: false,
  })
  const [detailTodoId, setDetailTodoId] = useState<string | null>(null)
  const [launchTodoId, setLaunchTodoId] = useState<string | null>(null)
  const [htmlFullscreen, setHtmlFullscreen] = useState(false)
  const seqRef = useRef(0)

  const files = useMemo(() => flatDocs(docs).filter((n) => n.type !== 'folder'), [docs])
  const resolveDoc = useCallback((raw: string) => {
    const clean = raw.trim().replace(/^\/+/, '').replace(/\.md$/i, '')
    const lc = clean.toLowerCase()
    const hit = files.find((n) => n.path === redirectPath(clean))
      ?? files.find((n) => n.path.toLowerCase() === lc)
      ?? files.find((n) => n.title.toLowerCase() === lc)
    return hit ? { path: hit.path, title: hit.title } : null
  }, [files])

  const targetPath = target?.path ?? ''
  const resolvedNode = useMemo(() => (targetPath ? resolveDoc(targetPath) : null), [targetPath, resolveDoc])
  const canonicalPath = resolvedNode?.path ?? targetPath
  const cachedBody = canonicalPath
    ? (documentBodies[canonicalPath] ?? documentBodies[targetPath] ?? (demo ? BODIES[lang]?.[canonicalPath] ?? BODIES[lang]?.[targetPath] : undefined))
    : undefined

  useEffect(() => {
    if (!targetPath) return
    if (typeof cachedBody === 'string') {
      setFetched({ path: canonicalPath, body: cachedBody, loading: false, error: false })
      return
    }
    if (!live) {
      setFetched({ path: canonicalPath, body: null, loading: false, error: true })
      return
    }
    const seq = ++seqRef.current
    setFetched({ path: canonicalPath, body: null, loading: true, error: false })
    void docBackend().get(canonicalPath)
      .then((res) => {
        if (seqRef.current !== seq) return
        if (!res) {
          setFetched({ path: canonicalPath, body: null, loading: false, error: true })
          return
        }
        setFetched({ path: canonicalPath, body: res.body, loading: false, error: false })
      })
      .catch(() => {
        if (seqRef.current !== seq) return
        setFetched({ path: canonicalPath, body: null, loading: false, error: true })
      })
  }, [targetPath, canonicalPath, cachedBody, live])

  const closeSheet = useCallback(() => {
    setHtmlFullscreen(false)
    closeDocQuickPreview()
  }, [])

  const openInDocs = useCallback(() => {
    if (!target) return
    const p = canonicalPath || target.path
    const q = target.line || target.query
      ? { ...(target.line ? { line: target.line } : {}), ...(target.query ? { q: target.query } : {}) }
      : undefined
    closeSheet()
    go('docs', p, q ? { query: q } : undefined)
  }, [target, canonicalPath, go, closeSheet])

  const resolveHtmlImage = useCallback(
    (rawSrc: string) => fetchDocAssetDataUrl(rawSrc, canonicalPath || undefined),
    [canonicalPath],
  )

  const mdCtx = useMemo<MdCtx>(() => ({
    resolve: resolveDoc,
    open: (path) => openDocQuickPreview({ path }),
    docPath: canonicalPath || undefined,
    onOpenTodoDetail: (td) => setDetailTodoId(td.id),
    onStartTodo: (td) => setLaunchTodoId(td.id),
    onOpenTodoSession: (sid) => {
      closeDocQuickPreview()
      go('chat', sid)
    },
  }), [resolveDoc, canonicalPath, go])

  const body = typeof cachedBody === 'string'
    ? cachedBody
    : (fetched.path === canonicalPath ? fetched.body : null)
  const loading = typeof cachedBody !== 'string' && fetched.path === canonicalPath && fetched.loading
  const failed = typeof cachedBody !== 'string' && fetched.path === canonicalPath && fetched.error
  const isHtml = Boolean(canonicalPath && isHtmlDocPath(canonicalPath))
  const displayTitle = target?.title?.trim() || resolvedNode?.title || canonicalPath.split('/').pop() || canonicalPath

  useEffect(() => {
    if (!target || !isHtml) setHtmlFullscreen(false)
  }, [target, isHtml])

  const htmlFs = useTrueFullscreen({
    active: htmlFullscreen && Boolean(target) && isHtml,
    onChange: setHtmlFullscreen,
    ownDialogSelector: '.dqp-overlay[role="dialog"]',
  })

  const detailTodo = detailTodoId ? todos.find((x) => x.id === detailTodoId) ?? null : null
  const launchTodo = launchTodoId ? todos.find((x) => x.id === launchTodoId) ?? null : null

  return (
    <>
      <Overlay
        open={Boolean(target)}
        onClose={closeSheet}
        wide
        draggable={!(htmlFullscreen && isHtml)}
        className={cx('dqp-overlay', isHtml && 'orca-preview-overlay', htmlFullscreen && isHtml && 'is-fullscreen')}
        ariaLabel={displayTitle}
        title={target ? (
          <div className="dqp-title-wrap">
            <div className="dqp-title-top">
              <span className="dqp-badge">{t('docs.quickPreview.badge')}</span>
              <span className="dqp-title">{displayTitle}</span>
            </div>
            <span className="dqp-path">{canonicalPath}</span>
          </div>
        ) : undefined}
        headerActions={target ? (
          <div className="dqp-head-actions">
            {canGoBack && (
              <button
                type="button"
                className="dqp-back-btn"
                onClick={popDocQuickPreview}
                aria-label={t('docs.quickPreview.back')}
                title={t('docs.quickPreview.back')}
              >
                <ArrowLeft size={13} aria-hidden />
                <span>{t('docs.quickPreview.back')}</span>
              </button>
            )}
            <button
              type="button"
              className="dqp-edit-btn"
              data-testid="doc-quick-preview-open-docs"
              onClick={openInDocs}
            >
              <span>{t('docs.quickPreview.openInDocs')}</span>
              <ExternalLink size={12} strokeWidth={1.9} aria-hidden />
            </button>
            {isHtml && (
              <IconButton
                icon={htmlFullscreen ? Minimize2 : Maximize2}
                size={15}
                label={t(htmlFullscreen ? 'wb.panel.exitFullscreen' : 'wb.panel.fullscreen')}
                aria-pressed={htmlFullscreen}
                data-testid="dqp-html-fullscreen"
                onClick={htmlFs.toggle}
              />
            )}
          </div>
        ) : undefined}
      >
        {target && (
          <div className="dqp-body" data-testid="doc-quick-preview-body" data-doc-path={canonicalPath}>
            {loading ? (
              <div className="dqp-state" role="status">
                <Loader2 size={18} className="cx-spin" aria-hidden />
                <span>{t('common.loading')}</span>
              </div>
            ) : failed || body === null ? (
              <div className="dqp-state">
                <span>{t('docs.quickPreview.loadError')}</span>
                <Button size="sm" variant="secondary" icon={ExternalLink} onClick={openInDocs}>
                  {t('docs.quickPreview.openInDocs')}
                </Button>
              </div>
            ) : isHtml ? (
              <div className="dqp-html-wrap">
                <HtmlViewer
                  filePath={canonicalPath}
                  text={body}
                  resolveLocalImage={resolveHtmlImage}
                />
              </div>
            ) : body.trim().length === 0 ? (
              <div className="dqp-state">
                <span>{t('docs.quickPreview.empty')}</span>
                <Button size="sm" variant="secondary" icon={ExternalLink} onClick={openInDocs}>
                  {t('docs.quickPreview.openInDocs')}
                </Button>
              </div>
            ) : (
              <div className="dqp-md-wrap">
                <Markdown body={body} ctx={mdCtx} />
              </div>
            )}
          </div>
        )}
      </Overlay>

      {detailTodo && (
        <TodoDetailSheet
          todo={detailTodo}
          open
          onClose={() => setDetailTodoId(null)}
          onStart={() => setLaunchTodoId(detailTodo.id)}
          onOpenSession={(sid) => {
            setDetailTodoId(null)
            closeDocQuickPreview()
            go('chat', sid)
          }}
          onOpenDoc={(path) => {
            setDetailTodoId(null)
            closeDocQuickPreview()
            go('docs', path)
          }}
        />
      )}
      {launchTodo && (
        <TodoLaunchPopover
          todo={launchTodo}
          open
          onClose={() => setLaunchTodoId(null)}
          onLaunched={(r) => {
            setLaunchTodoId(null)
            closeDocQuickPreview()
            go('chat', r.sessionId)
          }}
        />
      )}
    </>
  )
}
