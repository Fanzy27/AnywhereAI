/**
 * Generic Microkernel Plugin Full-Page Workbench Host (`#/p/:slug/:navId[/...]`).
 *
 * Resolves any enabled plugin's `contributes.ui.navItems` entry cleanly:
 *  - `community.literature` (`slug === 'lit'`): mounts the rich native `<LiteratureWorkbench />`
 *  - Any third-party plugin with `sdui` / `view.sdui`: mounts `<SduiPanel />`
 *  - Any third-party plugin with `view.tier === 'sandboxed-webview'`: mounts `<SandboxedPluginWebview />`
 *
 * When a plugin is disabled or uninstalled, `App.tsx`'s `resolveAdaptiveFallbackRoute`
 * redirects `#/p/:slug/...` smoothly back to `#/chat`.
 */
import { useCallback, useMemo } from 'react'
import { Blocks } from 'lucide-react'
import type { PageProps } from '../../App'
import { useLang, useT } from '../../lib/i18n'
import { parseRouteQuery } from '../../lib/router'
import { resolvePluginText } from '../../lib/api/plugins'
import { usePluginNavItems } from '../../kernel/uiRegistry'
import { SduiPanel } from '../../features/plugins/sdui/SduiPanel'
import { SandboxedPluginWebview } from '../../features/plugins/SandboxedPluginWebview'
import { LiteratureWorkbench } from '../../features/literature/LiteratureWorkbench'
import { Button, EmptyState } from '../../ui'

const SAFE_PLUGIN_HASH_RE = /^#\/(?!\/)[^\s\x00-\x1f\x7f\\]{0,480}$/

export default function PluginWorkbenchPage({ param, query, go }: PageProps) {
  const t = useT()
  const lang = useLang()
  const navItems = usePluginNavItems()

  const navigatePluginHash = useCallback((hashRoute: string) => {
    const clean = hashRoute.trim()
    if (!SAFE_PLUGIN_HASH_RE.test(clean) || clean.includes('..')) return
    if (typeof window !== 'undefined') window.location.hash = clean
  }, [])

  const parsed = useMemo(() => {
    const clean = (param ?? '').replace(/^\/+|\/+$/g, '')
    const parts = clean ? clean.split('/').filter(Boolean) : []
    const slug = parts[0] ?? ''
    const navId = parts[1] ?? ''
    const subParam = parts.slice(2).join('/') || undefined
    return { slug, navId, subParam }
  }, [param])

  const matched = useMemo(() => {
    if (!parsed.slug) return navItems[0] ?? null
    const exact = navItems.find(
      (item) => item.slug === parsed.slug && (!parsed.navId || item.id === parsed.navId),
    )
    if (exact) return exact
    return navItems.find((item) => item.slug === parsed.slug) ?? null
  }, [navItems, parsed.slug, parsed.navId])

  const initialPage = useMemo(() => {
    const sp = parseRouteQuery(query)
    const raw = sp.get('page') ?? sp.get('p')
    if (!raw || !/^\d+$/.test(raw)) return undefined
    const n = Number(raw)
    return Number.isInteger(n) && n >= 1 && n <= 100_000 ? n : undefined
  }, [query])

  if (!matched) {
    return (
      <div className="page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <EmptyState
          icon={Blocks}
          title={t('lit.pluginNotFound')}
          action={<Button onClick={() => go('plugins')}>{t('plugins.config.openStore')}</Button>}
        />
      </div>
    )
  }

  // Flagship Literature Workbench (`community.literature`)
  if (matched.pluginId === 'community.literature') {
    return <LiteratureWorkbench go={go} initialPaperId={parsed.subParam} initialPage={initialPage} />
  }

  // Generic third-party sandboxed-webview full-page nav workbench
  if (matched.view?.tier === 'sandboxed-webview' && matched.view.entry) {
    return (
      <div className="page" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        <SandboxedPluginWebview
          pluginId={matched.pluginId}
          slug={matched.slug}
          trustTier={matched.trustTier}
          entry={matched.view.entry}
          title={resolvePluginText(matched.label, lang)}
          resourceId={parsed.subParam ?? null}
          mobileFallback={matched.view.mobileFallback}
          onNavigate={navigatePluginHash}
        />
      </div>
    )
  }

  // Generic third-party 16-primitive SDUI full-page nav workbench
  const sduiSpec = matched.sdui ?? matched.view?.sdui
  if (sduiSpec) {
    return (
      <div className="page" style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: 16, overflow: 'auto' }}>
        <SduiPanel
          pluginId={matched.pluginId}
          spec={sduiSpec}
          trustTier={matched.trustTier}
          routeParams={parsed.subParam ? { id: parsed.subParam } : undefined}
          onNavigate={navigatePluginHash}
        />
      </div>
    )
  }

  return (
    <div className="page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <EmptyState
        icon={Blocks}
        title={resolvePluginText(matched.label, lang) || matched.pluginId}
        action={<Button onClick={() => go('plugins')}>{t('plugins.config.openStore')}</Button>}
      />
    </div>
  )
}
