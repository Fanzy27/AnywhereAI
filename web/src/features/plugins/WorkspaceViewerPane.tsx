/**
 * `ui.workspaceViewers` 1:1 Split-Screen Companion Pane (`0.2.0` Phase 3, `design-final.md` §3.2 & §7.1).
 *
 * Mounts alongside Chat in 1:1 split mode (resizable, left/right flippable, responsive full-screen sheet on narrow viewports).
 * Connects directly to the `Selection <-> Reveal` bidirectional bus and enforces `session.privacy === 'sensitive'` hard gate.
 */
import { ArrowLeftRight, Columns2, Quote, ShieldAlert, X } from 'lucide-react'
import { useLang, useT } from '../../lib/i18n'
import type { PluginWorkspaceViewerView } from '../../lib/api/plugins'
import {
  closeWorkspaceViewer,
  emitViewerSelection,
  requestChatInsertRef,
  setWorkspaceViewerSide,
  setWorkspaceViewerSplitRatio,
  type WorkspaceViewerCompanionState,
} from '../../kernel/selectionRevealBus'
import { SandboxedPluginWebview } from './SandboxedPluginWebview'
import { SduiPanel } from './sdui/SduiPanel'

export interface WorkspaceViewerPaneProps {
  viewer: PluginWorkspaceViewerView
  state: WorkspaceViewerCompanionState
  sessionId?: string
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  onNavigate?: (hashRoute: string) => void
}

function localized(v: string | { zh: string; en: string }, lang: 'zh' | 'en'): string {
  return typeof v === 'string' ? v : (lang === 'en' ? v.en : v.zh)
}

export function WorkspaceViewerPane({
  viewer,
  state,
  sessionId,
  sessionPrivacy = 'normal',
  onNavigate,
}: WorkspaceViewerPaneProps) {
  const t = useT()
  const lang = useLang()
  const blockedByPrivacy = sessionPrivacy === 'sensitive' && viewer.trustTier !== 'official'
  const title = localized(viewer.title, lang)
  const activeSelection = state.activeSelection

  const handleInsertSelection = () => {
    if (!activeSelection) return
    requestChatInsertRef(activeSelection, { sessionPrivacy })
  }

  return (
    <aside
      className="workspace-viewer-companion"
      data-testid="workspace-viewer-companion"
      data-viewer-id={`${viewer.pluginId}:${viewer.id}`}
      data-viewer-side={state.side}
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minWidth: 280,
        borderLeft: state.side === 'right' ? '1px solid var(--border)' : undefined,
        borderRight: state.side === 'left' ? '1px solid var(--border)' : undefined,
        background: 'var(--bg-elevated, var(--bg))',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '8px 12px',
          borderBottom: '1px solid var(--border)',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <strong style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {title}
          </strong>
          {!blockedByPrivacy && state.resourceId && (
            <span
              style={{
                fontSize: 11,
                padding: '1px 6px',
                borderRadius: 6,
                background: 'var(--bg-subtle, rgba(128,128,128,0.12))',
                color: 'var(--fg-muted)',
                maxWidth: 160,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {state.scheme ? `${state.scheme}://` : ''}{state.resourceId}
            </span>
          )}
          {!blockedByPrivacy && state.lastReveal?.locator?.page !== undefined && (
            <span style={{ fontSize: 11, color: 'var(--accent)' }} data-testid="workspace-viewer-reveal-page">
              p.{state.lastReveal.locator.page}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {activeSelection && !blockedByPrivacy && (
            <button
              type="button"
              className="btn btn-sm"
              data-testid="workspace-viewer-insert-selection"
              onClick={handleInsertSelection}
              title={t('plugins.viewer.insertSelection')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}
            >
              <Quote size={13} aria-hidden />
              <span>{t('plugins.viewer.insertSelection')}</span>
            </button>
          )}
          <button
            type="button"
            className="strip-action"
            data-testid="workspace-viewer-reset-split"
            onClick={() => setWorkspaceViewerSplitRatio(0.5)}
            title={t('plugins.viewer.split1to1')}
            aria-label={t('plugins.viewer.split1to1')}
          >
            <Columns2 size={14} aria-hidden />
          </button>
          <button
            type="button"
            className="strip-action"
            data-testid="workspace-viewer-flip-side"
            onClick={() => setWorkspaceViewerSide(state.side === 'right' ? 'left' : 'right')}
            title={t('plugins.viewer.flipSide')}
            aria-label={t('plugins.viewer.flipSide')}
          >
            <ArrowLeftRight size={14} aria-hidden />
          </button>
          <button
            type="button"
            className="strip-action"
            data-testid="workspace-viewer-close"
            onClick={() => closeWorkspaceViewer()}
            title={t('common.close')}
            aria-label={t('common.close')}
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      </header>

      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', position: 'relative' }}>
        {blockedByPrivacy ? (
          <div
            data-testid="workspace-viewer-privacy-blocked"
            style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 8, color: 'var(--fg-muted)' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--warn, #d97706)', fontWeight: 600 }}>
              <ShieldAlert size={16} aria-hidden />
              <span>{t('plugins.privacyBlocked.title')}</span>
            </div>
            <p style={{ margin: 0, fontSize: 13 }}>{t('plugins.privacyBlocked.body')}</p>
          </div>
        ) : viewer.view.tier === 'sandboxed-webview' && viewer.view.entry ? (
          <SandboxedPluginWebview
            pluginId={viewer.pluginId}
            slug={viewer.slug}
            trustTier={viewer.trustTier}
            entry={viewer.view.entry}
            title={title}
            sessionId={sessionId}
            sessionPrivacy={sessionPrivacy}
            resourceId={state.resourceId}
            revealTarget={state.lastReveal}
            mobileFallback={viewer.view.mobileFallback}
            routeParams={{ id: state.resourceId ?? undefined, sessionId }}
            onSelection={(ref) => emitViewerSelection(ref, { sessionPrivacy })}
            onNavigate={onNavigate}
          />
        ) : viewer.view.sdui || viewer.view.mobileFallback ? (
          <SduiPanel
            pluginId={viewer.pluginId}
            spec={(viewer.view.sdui ?? viewer.view.mobileFallback)!}
            sessionId={sessionId}
            sessionPrivacy={sessionPrivacy}
            trustTier={viewer.trustTier}
            routeParams={{ id: state.resourceId ?? undefined, sessionId }}
            onNavigate={onNavigate}
            onHostAction={(action, resolved) => {
              if (action.kind === 'chat_insert_ref') {
                const ref = (resolved?.['ref'] ?? resolved) as Record<string, unknown> | undefined
                if (ref && typeof ref['id'] === 'string' && typeof ref['label'] === 'string') {
                  requestChatInsertRef(
                    {
                      kind: typeof ref['kind'] === 'string' ? ref['kind'] : viewer.slug,
                      pluginId: viewer.pluginId,
                      trustTier: viewer.trustTier,
                      viewerId: viewer.id,
                      resourceId: ref['id'],
                      label: ref['label'],
                      ...(typeof ref['quote'] === 'string' ? { quote: ref['quote'] } : {}),
                      ...(ref['locator'] && typeof ref['locator'] === 'object' ? { locator: ref['locator'] as WorkspaceViewerCompanionState['lastReveal'] extends { locator?: infer L } ? L : never } : {}),
                      sessionId,
                    },
                    { sessionPrivacy },
                  )
                }
              } else if (action.kind === 'navigate') {
                const route = typeof resolved?.['route'] === 'string' ? resolved['route'] : (typeof resolved === 'string' ? resolved : '')
                if (route) onNavigate?.(route)
              }
            }}
          />
        ) : (
          <div style={{ padding: 16, fontSize: 13, color: 'var(--fg-muted)' }}>
            {t('plugins.viewer.noResource')}
          </div>
        )}
      </div>
    </aside>
  )
}
