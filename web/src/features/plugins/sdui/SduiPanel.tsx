/**
 * Stateful `sdui/v1` Plugin Panel Host (`0.2.0` Phase 2A / hardened Phase 3).
 *
 * Fetches `spec.dataEndpoint` from `/api/v1/plugins/:pluginId/api/:endpoint` (passing active `SelectFilter`
 * parameters and `X-AA-Session-Id` header), enforces the `sessionPrivacy === 'sensitive'` gate for non-official
 * plugins, renders the closed 16-primitive `SduiRenderer`, and dispatches all 5 `SduiAction` kinds
 * (`api`, `navigate`, `open_viewer`, `chat_insert_ref`, `chat_send_prompt`) back to Core / host shell.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import { hubClient } from '../../../lib/api'
import type { HubClient } from '../../../lib/api/client'
import { useLang, useT } from '../../../lib/i18n'
import { useStore } from '../../../lib/store'
import { SduiRenderer, type SduiActionDispatchContext } from './SduiRenderer'
import {
  interpolateSduiString,
  isSafeSduiApiPath,
  isSafeSduiNavigateRoute,
  resolveSduiTemplateObject,
  type SduiAction,
  type SduiViewSpec,
} from './types'
import { validateSduiViewSpecClient } from './validate'

export interface SduiPanelProps {
  pluginId: string
  spec: SduiViewSpec
  initialData?: unknown
  routeParams?: Record<string, string | undefined>
  sessionId?: string
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  trustTier?: 'official' | 'verified' | 'community_local'
  client?: Pick<HubClient, 'get' | 'post' | 'patch' | 'delete'>
  onNavigate?: (hashRoute: string) => void
  onHostAction?: (action: SduiAction, resolved: Record<string, unknown>) => Promise<void> | void
}

function isSafeSduiResourceId(raw: string): boolean {
  const s = raw.trim()
  return Boolean(s && s.length <= 512 && !/[\x00-\x1f\x7f\\]/.test(s) && !s.includes('..') && !s.includes('://'))
}

export function SduiPanel({
  pluginId,
  spec,
  initialData,
  routeParams,
  sessionId,
  sessionPrivacy = 'normal',
  trustTier,
  client = hubClient,
  onNavigate,
  onHostAction,
}: SduiPanelProps) {
  const lang = useLang()
  const t = useT()
  const { toast } = useStore()
  const effectiveTrustTier = trustTier ?? (pluginId.startsWith('anywhere.') ? 'official' : 'community_local')
  const effectiveSessionId = sessionId ?? routeParams?.['sessionId']
  const blockedByPrivacy = sessionPrivacy === 'sensitive' && effectiveTrustTier !== 'official'
  const validation = useMemo(() => validateSduiViewSpecClient(spec), [spec])
  const [data, setData] = useState<unknown>(initialData ?? {})
  const [filters, setFilters] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState<boolean>(Boolean(spec.dataEndpoint && initialData === undefined && !blockedByPrivacy))
  const [error, setError] = useState<string | null>(null)
  const reqSeq = useRef(0)

  const reqHeaders = useMemo(
    () => (effectiveSessionId ? { 'X-AA-Session-Id': effectiveSessionId } : undefined),
    [effectiveSessionId],
  )

  const loadData = useCallback(async (activeFilters: Record<string, string>) => {
    if (!spec.dataEndpoint || blockedByPrivacy) return
    const seq = ++reqSeq.current
    setLoading(true)
    setError(null)
    try {
      const resolvedPath = interpolateSduiString(spec.dataEndpoint, {}, routeParams).replace(/^\/+/, '')
      if (!isSafeSduiApiPath(resolvedPath)) {
        throw new Error('Unsafe SDUI dataEndpoint path after interpolation')
      }
      const res = await client.get<unknown>(`/api/v1/plugins/${encodeURIComponent(pluginId)}/api/${resolvedPath}`, {
        query: activeFilters,
        ...(reqHeaders ? { headers: reqHeaders } : {}),
      })
      if (seq !== reqSeq.current) return
      setData(res ?? {})
    } catch (err) {
      if (seq !== reqSeq.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === reqSeq.current) setLoading(false)
    }
  }, [blockedByPrivacy, client, pluginId, reqHeaders, routeParams, spec.dataEndpoint])

  useEffect(() => {
    if (blockedByPrivacy) {
      reqSeq.current += 1
      setLoading(false)
      return
    }
    if (!validation.ok || !spec.dataEndpoint) return
    void loadData(filters)
  }, [blockedByPrivacy, validation.ok, spec.dataEndpoint, filters, loadData])

  const handleFilterChange = useCallback((paramKey: string, value: string) => {
    setFilters((prev) => ({ ...prev, [paramKey]: value }))
  }, [])

  const handleAction = useCallback(async (action: SduiAction, ctx: SduiActionDispatchContext) => {
    if (blockedByPrivacy) return
    switch (action.kind) {
      case 'api': {
        const subPath = interpolateSduiString(action.path, ctx.data, routeParams).replace(/^\/+/, '')
        if (!isSafeSduiApiPath(subPath)) {
          toast(lang === 'zh' ? '已拦截不安全的插件 API 路径' : 'Blocked unsafe plugin API path', { tone: 'danger' })
          return
        }
        const url = `/api/v1/plugins/${encodeURIComponent(pluginId)}/api/${subPath}`
        const body = resolveSduiTemplateObject(action.bodyTemplate, ctx.data, ctx.formValues)
        const reqOpts = reqHeaders ? { headers: reqHeaders } : undefined
        try {
          if (action.method === 'POST') await client.post(url, body, reqOpts)
          else if (action.method === 'PATCH') await client.patch(url, body, reqOpts)
          else if (action.method === 'DELETE') await client.delete(url, reqOpts)
          if (spec.dataEndpoint) await loadData(filters)
          await onHostAction?.(action, { url, body })
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), { tone: 'danger' })
        }
        return
      }
      case 'navigate': {
        const route = interpolateSduiString(action.route, ctx.data, routeParams)
        if (!isSafeSduiNavigateRoute(route)) {
          toast(lang === 'zh' ? '已拦截不安全的跳转路由' : 'Blocked unsafe navigation route', { tone: 'danger' })
          return
        }
        if (onNavigate) onNavigate(route)
        else if (typeof window !== 'undefined') window.location.hash = route
        await onHostAction?.(action, { route })
        return
      }
      case 'open_viewer': {
        const resourceId = interpolateSduiString(action.resourceId, ctx.data, routeParams).trim()
        if (!isSafeSduiResourceId(resourceId)) {
          toast(lang === 'zh' ? '已拦截不安全的视图资源标识' : 'Blocked unsafe viewer resourceId', { tone: 'danger' })
          return
        }
        const locator = resolveSduiTemplateObject(action.locator, ctx.data)
        await onHostAction?.(action, { viewerId: action.viewerId, resourceId, locator })
        return
      }
      case 'chat_insert_ref': {
        const id = interpolateSduiString(action.ref.id, ctx.data, routeParams).trim()
        const label = interpolateSduiString(action.ref.label, ctx.data, routeParams)
          .replace(/[\x00-\x1f\x7f[\]()]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 200)
        if (!isSafeSduiResourceId(id) || !label) return
        const ref = {
          kind: action.ref.kind,
          id,
          label,
          ...(action.ref.quote ? { quote: interpolateSduiString(action.ref.quote, ctx.data, routeParams).slice(0, 4_000) } : {}),
          ...(action.ref.locator ? { locator: resolveSduiTemplateObject(action.ref.locator, ctx.data) } : {}),
          ...(action.ref.attachmentId ? { attachmentId: interpolateSduiString(action.ref.attachmentId, ctx.data, routeParams) } : {}),
        }
        await onHostAction?.(action, { ref })
        return
      }
      case 'chat_send_prompt': {
        const text = interpolateSduiString(action.textTemplate, ctx.data, routeParams)
        await onHostAction?.(action, { text, targetBotTemplate: action.targetBotTemplate })
        return
      }
    }
  }, [blockedByPrivacy, client, filters, lang, loadData, onHostAction, onNavigate, pluginId, reqHeaders, routeParams, spec.dataEndpoint, toast])

  if (blockedByPrivacy) {
    return (
      <div
        className="plugin-privacy-blocked"
        data-testid="sdui-panel-privacy-blocked"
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

  if (!validation.ok) {
    return (
      <div className="sdui-error" data-testid="sdui-panel-invalid" role="alert">
        <strong>{lang === 'zh' ? '插件声明式视图校验未通过' : 'Plugin SDUI view rejected'}</strong>
        <div>{validation.issues.join('; ')}</div>
      </div>
    )
  }

  return (
    <div className="sdui-panel" data-plugin-id={pluginId}>
      {loading && <div className="sdui-loading" role="status">{lang === 'zh' ? '加载中…' : 'Loading…'}</div>}
      {error && <div className="sdui-error" role="alert">{error}</div>}
      <SduiRenderer
        pluginId={pluginId}
        node={spec.root}
        data={data}
        routeParams={routeParams}
        sessionId={effectiveSessionId}
        trustTier={effectiveTrustTier}
        filterValues={filters}
        onFilterChange={handleFilterChange}
        onAction={handleAction}
      />
    </div>
  )
}
