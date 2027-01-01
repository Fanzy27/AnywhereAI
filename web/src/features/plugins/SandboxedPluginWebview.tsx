/**
 * Sandboxed Plugin Webview Container (`0.2.0` Phase 3, `design-final.md` §5.3).
 *
 * Security invariants:
 *  - On Desktop Electron (`window.aaPlugin`): mounts `aa-plugin://<slug>.<hubHash>.plugin.local/<entry>`
 *    with strictly `sandbox="allow-scripts allow-same-origin allow-forms"` (zero `nodeIntegration`,
 *    zero `allow-top-navigation`, zero `allow-popups`, zero main IPC access).
 *  - On Web / Android without `aa-plugin://`: loads HTML via authenticated fetch into a strictly opaque
 *    `sandbox="allow-scripts allow-forms"` iframe (NEVER `allow-same-origin`!), injects a strict
 *    `connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'` CSP meta,
 *    and establishes a private `MessageChannel` `MessagePort` on iframe load so NO response, blob buffer,
 *    or reveal payload is ever broadcast with `targetOrigin: '*'`.
 *  - On iOS App Store (`VITE_DISABLE_EXTERNAL_WEBVIEW=1`): automatically renders `mobileFallback` 16-primitive `sdui/1`.
 *  - Enforces `sessionPrivacy === 'sensitive'` hard gate for all non-official plugins.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import { getHub } from '../../lib/api/hub'
import { onTransportReset } from '../../lib/api/transportReset'
import { useLang, useT } from '../../lib/i18n'
import {
  emitViewerReveal,
  requestChatInsertRef,
  type PluginRevealRequest,
  type PluginSelectionRef,
  type SelectionLocator,
} from '../../kernel/selectionRevealBus'
import type { SduiViewSpec } from './sdui/types'
import { SduiPanel } from './sdui/SduiPanel'
import {
  AA_PLUGIN_SANDBOX_ATTR_DESKTOP,
  AA_PLUGIN_SANDBOX_ATTR_OPAQUE,
  collectCurrentThemeBridgePayload,
  createWebviewBridgeController,
  injectOpaqueWebviewCsp,
  inlineRelativeOpaqueWebviewAssets,
  isSafeRelativePluginPath,
} from './webviewBridge'

export { injectOpaqueWebviewCsp }

interface DesktopAaPluginGlobal {
  prepareWebview?: (input: {
    pluginId: string
    slug: string
    hubUrl?: string
    token?: string
    sessionId?: string
    sessionPrivacy?: 'normal' | 'private' | 'sensitive'
    trustTier?: 'official' | 'verified' | 'community_local'
  }) => Promise<{ origin: string; nonce: string; slug: string; hubHash: string }>
  revokeWebview?: (input: { origin: string; nonce?: string }) => Promise<{ ok: boolean }>
}

function getDesktopPluginGlobal(): DesktopAaPluginGlobal | null {
  if (typeof window === 'undefined') return null
  const g = (window as unknown as { aaPlugin?: DesktopAaPluginGlobal }).aaPlugin
  return g && typeof g.prepareWebview === 'function' ? g : null
}

function generateChannelToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `ch_${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`
}

export interface SandboxedPluginWebviewProps {
  pluginId: string
  slug: string
  trustTier: 'official' | 'verified' | 'community_local'
  entry: string
  title?: string
  sessionId?: string
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  resourceId?: string | null
  revealTarget?: PluginRevealRequest | null
  mobileFallback?: SduiViewSpec
  routeParams?: Record<string, string | undefined>
  onSelection?: (ref: PluginSelectionRef) => void
  onNavigate?: (hashRoute: string) => void
}

export function SandboxedPluginWebview({
  pluginId,
  slug,
  trustTier,
  entry,
  title,
  sessionId,
  sessionPrivacy = 'normal',
  resourceId,
  revealTarget,
  mobileFallback,
  routeParams,
  onSelection,
  onNavigate,
}: SandboxedPluginWebviewProps) {
  const t = useT()
  const lang = useLang()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const channelToken = useMemo(() => generateChannelToken(), [pluginId, entry, sessionId])
  const [desktopMount, setDesktopMount] = useState<{ src: string; origin: string; nonce: string } | null>(null)
  const [opaqueHtml, setOpaqueHtml] = useState<string | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [ready, setReady] = useState(false)

  const disableExternalWebview =
    typeof import.meta !== 'undefined'
    && (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.['VITE_DISABLE_EXTERNAL_WEBVIEW'] === '1'

  const blockedByPrivacy = sessionPrivacy === 'sensitive' && trustTier !== 'official'

  useEffect(() => {
    if (blockedByPrivacy || disableExternalWebview) {
      setDesktopMount(null)
      setOpaqueHtml(null)
      setReady(false)
      return
    }
    let cancelled = false
    let mountedDesktop: { origin: string; nonce: string } | null = null
    setLoadErr(null)
    setReady(false)
    const hub = getHub()
    const cleanEntry = entry.replace(/^\/+/, '')
    if (!isSafeRelativePluginPath(cleanEntry) || !/\.html?$/i.test(cleanEntry)) {
      setLoadErr('E_VALIDATION: invalid plugin webview entry path')
      return
    }
    const desktopApi = getDesktopPluginGlobal()

    if (desktopApi && hub?.url) {
      void desktopApi
        .prepareWebview!({
          pluginId,
          slug,
          hubUrl: hub.url,
          token: hub.token ?? '',
          ...(sessionId ? { sessionId } : {}),
          sessionPrivacy,
          trustTier,
        })
        .then((res) => {
          if (cancelled) {
            void desktopApi.revokeWebview?.({ origin: res.origin, nonce: res.nonce }).catch(() => {})
            return
          }
          if (!res || typeof res.origin !== 'string' || !res.origin.startsWith('aa-plugin://')) {
            setLoadErr('E_VALIDATION: invalid aa-plugin:// origin returned by desktop shell')
            return
          }
          mountedDesktop = { origin: res.origin, nonce: res.nonce }
          setDesktopMount({
            src: `${res.origin}/${cleanEntry}`,
            origin: res.origin,
            nonce: res.nonce,
          })
          setOpaqueHtml(null)
        })
        .catch((err) => {
          if (!cancelled) setLoadErr(err instanceof Error ? err.message : 'Failed to prepare aa-plugin:// webview')
        })
      return () => {
        cancelled = true
        if (mountedDesktop) {
          void desktopApi.revokeWebview?.(mountedDesktop).catch(() => {})
        }
      }
    }

    if (hub?.url) {
      const ctl = new AbortController()
      const offReset = onTransportReset(() => ctl.abort())
      const timer = setTimeout(() => ctl.abort(), 15_000)
      const headers: Record<string, string> = {}
      if (hub.token) headers['Authorization'] = `Bearer ${hub.token}`
      if (sessionId) headers['X-AA-Session-Id'] = sessionId
      const webBase = `${hub.url.replace(/\/+$/, '')}/api/v1/plugins/${encodeURIComponent(pluginId)}/web`
      void fetch(`${webBase}/${cleanEntry}`, {
        headers,
        redirect: 'error',
        signal: ctl.signal,
      })
        .then(async (resp) => {
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
          return resp.text()
        })
        .then((html) =>
          inlineRelativeOpaqueWebviewAssets(html, cleanEntry, async (relAssetPath) => {
            const r = await fetch(`${webBase}/${relAssetPath}`, { headers, redirect: 'error', signal: ctl.signal })
            if (!r.ok) return null
            return r.text()
          }),
        )
        .then((inlinedHtml) => {
          if (cancelled) return
          setOpaqueHtml(injectOpaqueWebviewCsp(inlinedHtml))
          setDesktopMount(null)
        })
        .catch((err) => {
          if (!cancelled) setLoadErr(err instanceof Error ? err.message : 'Failed to load plugin webview')
        })
        .finally(() => {
          clearTimeout(timer)
          offReset()
        })
      return () => {
        cancelled = true
        clearTimeout(timer)
        offReset()
        ctl.abort()
      }
    }
    return () => { cancelled = true }
  }, [blockedByPrivacy, disableExternalWebview, pluginId, slug, trustTier, entry, sessionId, sessionPrivacy])

  const expectedOrigin = desktopMount ? desktopMount.origin : 'null'

  const onNavigateRef = useRef(onNavigate)
  onNavigateRef.current = onNavigate
  const onSelectionRef = useRef(onSelection)
  onSelectionRef.current = onSelection

  const bridge = useMemo(
    () =>
      createWebviewBridgeController({
        pluginId,
        slug,
        trustTier,
        expectedOrigin,
        channelToken,
        sessionId,
        sessionPrivacy,
        getTargetWindow: () => iframeRef.current?.contentWindow ?? null,
        onNavigate: (hashRoute) => onNavigateRef.current?.(hashRoute),
        onSelection: (ref) => onSelectionRef.current?.(ref),
        onReady: () => {
          setReady(true)
        },
      }),
    [pluginId, slug, trustTier, expectedOrigin, channelToken, sessionId, sessionPrivacy],
  )

  useEffect(() => {
    if (blockedByPrivacy) {
      bridge.detachPort()
      return
    }
    const listener = (ev: MessageEvent) => {
      void bridge.handleMessage(ev)
    }
    window.addEventListener('message', listener)
    return () => {
      window.removeEventListener('message', listener)
      bridge.detachPort()
    }
  }, [bridge, blockedByPrivacy])

  /**
   * Host-initiated handshake on iframe load: establishes a private `MessageChannel` `MessagePort`
   * and sends ONE `init` frame transferring `[port2]` so neither side deadlocks and opaque `srcDoc`
   * frames never rely on `targetOrigin: '*'` for data/API/blob responses.
   */
  const handleIframeLoad = useCallback(() => {
    if (blockedByPrivacy) return
    const win = iframeRef.current?.contentWindow
    if (!win) return
    setReady(false)
    const themePayload = collectCurrentThemeBridgePayload()
    const initMsg = {
      channel: 'aa-plugin-bridge/1' as const,
      token: channelToken,
      type: 'init' as const,
      payload: {
        locale: lang,
        pluginId,
        slug,
        theme: themePayload.theme,
        ...(themePayload.accent ? { accent: themePayload.accent } : {}),
        tokens: themePayload.tokens,
        ...(desktopMount ? { nonce: desktopMount.nonce, origin: desktopMount.origin } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(resourceId ? { resourceId } : {}),
      },
    }
    const targetOrigin = desktopMount ? desktopMount.origin : '*'
    if (typeof MessageChannel !== 'undefined') {
      const ch = new MessageChannel()
      bridge.attachPort(ch.port1)
      win.postMessage(initMsg, targetOrigin, [ch.port2])
    } else if (desktopMount) {
      win.postMessage(initMsg, targetOrigin)
    }
  }, [blockedByPrivacy, bridge, channelToken, desktopMount, lang, pluginId, resourceId, sessionId, slug])

  useEffect(() => {
    if (!ready || blockedByPrivacy) return
    if (typeof document === 'undefined' || !document.documentElement || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      const tp = collectCurrentThemeBridgePayload()
      bridge.send({
        channel: 'aa-plugin-bridge/1',
        token: channelToken,
        type: 'themeChanged',
        payload: tp as unknown as Record<string, unknown>,
      })
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-accent', 'class'] })
    return () => observer.disconnect()
  }, [ready, blockedByPrivacy, bridge, channelToken])

  useEffect(() => {
    if (!ready || blockedByPrivacy) return
    bridge.send({
      channel: 'aa-plugin-bridge/1',
      token: channelToken,
      type: 'contextChanged',
      payload: {
        locale: lang,
        ...(sessionId ? { sessionId } : {}),
        ...(resourceId ? { resourceId } : {}),
      },
    })
  }, [ready, blockedByPrivacy, bridge, channelToken, lang, sessionId, resourceId])

  useEffect(() => {
    if (!ready || !revealTarget || blockedByPrivacy) return
    if (revealTarget.pluginId && revealTarget.pluginId !== pluginId) return
    if (revealTarget.sessionId && sessionId && revealTarget.sessionId !== sessionId) return
    bridge.sendReveal(revealTarget)
  }, [ready, revealTarget, blockedByPrivacy, bridge, pluginId, sessionId])

  const renderSduiFallback = (spec: SduiViewSpec) => (
    <SduiPanel
      pluginId={pluginId}
      spec={spec}
      sessionId={sessionId}
      sessionPrivacy={sessionPrivacy}
      trustTier={trustTier}
      routeParams={{ sessionId, ...(routeParams ?? {}) }}
      onNavigate={onNavigate}
      onHostAction={(action, resolved) => {
        if (action.kind === 'open_viewer') {
          const viewerId = typeof resolved['viewerId'] === 'string' ? resolved['viewerId'] : undefined
          const resId = typeof resolved['resourceId'] === 'string' ? resolved['resourceId'] : ''
          if (viewerId && resId) {
            emitViewerReveal(
              {
                pluginId,
                trustTier,
                viewerId,
                resourceId: resId,
                locator: resolved['locator'] as SelectionLocator | undefined,
                sessionId,
                openSplit: true,
              },
              { sessionPrivacy },
            )
          }
        } else if (action.kind === 'chat_insert_ref') {
          const ref = resolved['ref'] as Record<string, unknown> | undefined
          if (ref && typeof ref['id'] === 'string' && typeof ref['label'] === 'string') {
            requestChatInsertRef(
              {
                kind: typeof ref['kind'] === 'string' ? ref['kind'] : slug,
                pluginId,
                trustTier,
                resourceId: ref['id'],
                label: ref['label'],
                ...(typeof ref['quote'] === 'string' ? { quote: ref['quote'] } : {}),
                ...(ref['locator'] && typeof ref['locator'] === 'object' ? { locator: ref['locator'] as SelectionLocator } : {}),
                sessionId,
              },
              { sessionPrivacy },
            )
          }
        }
      }}
    />
  )

  if (blockedByPrivacy) {
    return (
      <div
        className="plugin-privacy-blocked"
        data-testid="plugin-webview-privacy-blocked"
        style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 8, color: 'var(--fg-muted)' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--warn, #d97706)', fontWeight: 600 }}>
          <ShieldAlert size={16} aria-hidden />
          <span>{t('plugins.privacyBlocked.title')}</span>
        </div>
        <p style={{ margin: 0, fontSize: 13 }}>{t('plugins.privacyBlocked.body')}</p>
      </div>
    )
  }

  if (disableExternalWebview) {
    if (mobileFallback) return renderSduiFallback(mobileFallback)
    return (
      <div style={{ padding: 16, fontSize: 13, color: 'var(--fg-muted)' }} data-testid="plugin-webview-unsupported">
        {t('plugins.webview.disabledPlatform')}
      </div>
    )
  }

  if (loadErr) {
    if (mobileFallback) return renderSduiFallback(mobileFallback)
    return (
      <div style={{ padding: 16, fontSize: 13, color: 'var(--fg-muted)' }} data-testid="plugin-webview-error">
        {loadErr}
      </div>
    )
  }

  if (desktopMount) {
    return (
      <iframe
        ref={iframeRef}
        title={title ?? pluginId}
        src={desktopMount.src}
        onLoad={handleIframeLoad}
        sandbox={AA_PLUGIN_SANDBOX_ATTR_DESKTOP}
        referrerPolicy="no-referrer"
        data-testid={`plugin-webview-${pluginId}`}
        data-plugin-origin={desktopMount.origin}
        style={{ width: '100%', height: '100%', border: 0, background: 'transparent' }}
      />
    )
  }

  if (opaqueHtml !== null) {
    return (
      <iframe
        ref={iframeRef}
        title={title ?? pluginId}
        srcDoc={opaqueHtml}
        onLoad={handleIframeLoad}
        sandbox={AA_PLUGIN_SANDBOX_ATTR_OPAQUE}
        referrerPolicy="no-referrer"
        data-testid={`plugin-webview-${pluginId}`}
        data-plugin-origin="null"
        style={{ width: '100%', height: '100%', border: 0, background: 'transparent' }}
      />
    )
  }

  if (mobileFallback) {
    return renderSduiFallback(mobileFallback)
  }

  return (
    <div style={{ padding: 16, fontSize: 13, color: 'var(--fg-muted)' }} data-testid="plugin-webview-loading">
      {t('common.loading')}
    </div>
  )
}
