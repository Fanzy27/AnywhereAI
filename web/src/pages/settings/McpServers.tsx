import { useEffect, useMemo, useState } from 'react'
import { Cloud } from 'lucide-react'
import { Plus, RefreshCw, Search } from '../../ui/icons'
import { Button, Card, Skeleton, Switch } from '../../ui'
import type { PageProps } from '../../App'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import type { McpServerSummary, McpServerView } from '../../data/types'
import { MCP_CATALOG, mcpAuthNeedsSignIn, type McpCatalogPreset } from '../../lib/api/mcp'
import { getMcpStore, useMcpServers } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import { McpAddModal, presetRequiresConfig } from '../../components/mcp/McpAddModal'
import { McpAppIcon } from '../../components/mcp/McpAppIcon'
import { McpOAuthModal } from '../../components/mcp/McpOAuthModal'
import { McpServerDetail } from '../../components/mcp/McpServerDetail'
import '../../components/mcp/mcp.css'

const POPULAR_IDS = ['obsidian', 'google-drive', 'google-calendar', 'notion', 'gmail', 'slack', 'figma', 'github'] as const

export function McpServers({ go }: { go?: PageProps['go'] }) {
  const t = useT()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const { servers, loading, loaded, error, refresh } = useMcpServers(liveOn)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [addPreset, setAddPreset] = useState<McpCatalogPreset | null>(null)
  const [oauthTarget, setOauthTarget] = useState<{ id: string; name: string } | null>(null)
  const [query, setQuery] = useState('')
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [quickBusyId, setQuickBusyId] = useState<string | null>(null)

  useEffect(() => {
    if (selectedId && loaded && !loading && !servers.some((s) => s.id === selectedId)) {
      setSelectedId(null)
    }
  }, [selectedId, loaded, loading, servers])

  const popularPresets = useMemo(
    () =>
      POPULAR_IDS.map((id) => MCP_CATALOG.find((p) => p.id === id)).filter(
        (p): p is McpCatalogPreset => Boolean(p),
      ),
    [],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return servers
    return servers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.slug.toLowerCase().includes(q) ||
        (s.url ?? '').toLowerCase().includes(q) ||
        (s.command ?? '').toLowerCase().includes(q),
    )
  }, [query, servers])

  if (!liveOn) {
    return (
      <div className="settings-stack">
        <div className="settings-banner">
          <div className="grow stack gap-1">
            <strong>{t('mcp.offline.title')}</strong>
            <p className="settings-hint">{t('mcp.offline.body')}</p>
          </div>
          {go && (
            <Button size="sm" icon={Cloud} onClick={() => go('settings', 'server')}>
              {t('settings.notif.offline.action')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  const toggleEnabled = async (srv: McpServerSummary, nextEnabled: boolean) => {
    if (togglingId) return
    setTogglingId(srv.id)
    try {
      await getMcpStore().getState().patchServer(srv.id, {
        version: srv.version,
        enabled: nextEnabled,
      })
      toast(t('mcp.form.saved'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'), { tone: 'danger' })
      void refresh()
    } finally {
      setTogglingId(null)
    }
  }

  const openOAuth = (srv: Pick<McpServerView, 'id' | 'name'>) => {
    setOauthTarget({ id: srv.id, name: srv.name })
  }

  const openAddModal = (preset: McpCatalogPreset | null = null) => {
    setAddPreset(preset)
    setAddOpen(true)
  }

  const closeAddModal = () => {
    setAddOpen(false)
    setAddPreset(null)
  }

  const handleQuickConnect = async (preset: McpCatalogPreset) => {
    if (quickBusyId) return
    if (presetRequiresConfig(preset)) {
      openAddModal(preset)
      return
    }
    setQuickBusyId(preset.id)
    try {
      const st = getMcpStore().getState()
      const created = await st.createServer({
        slug: preset.slug,
        name: preset.name,
        enabled: true,
        transport: preset.transport,
        ...(preset.url ? { url: preset.url } : {}),
        ...(preset.command ? { command: preset.command } : {}),
        args: [...(preset.args ?? [])],
        authType: preset.authType,
        authConfig: preset.authConfig ?? {},
      })
      await st.upsertBinding(created.id, 'chief', { enabled: true }).catch(() => undefined)
      if (created.authType === 'oauth2') {
        setOauthTarget({ id: created.id, name: created.name })
      } else {
        if (created.transport !== 'stdio') void st.testServer(created.id).catch(() => undefined)
        toast(t('mcp.addModal.connectedToast', { name: created.name, agent: 'Anywhere' }), { tone: 'ok' })
      }
      setSelectedId(created.id)
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setQuickBusyId(null)
    }
  }

  if (selectedId) {
    return (
      <>
        <McpServerDetail
          serverId={selectedId}
          servers={servers}
          onBack={() => setSelectedId(null)}
          onOpenOAuth={openOAuth}
        />
        <McpOAuthModal
          open={oauthTarget !== null}
          serverId={oauthTarget?.id ?? null}
          serverName={oauthTarget?.name ?? ''}
          onClose={() => setOauthTarget(null)}
        />
      </>
    )
  }

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <div className="mcp-list-head">
          <div className="stack gap-1">
            <h3>{t('mcp.title')}</h3>
            <p className="settings-hint">{t('mcp.lead')}</p>
          </div>
          <div className="row gap-2 wrap">
            <Button type="button" variant="ghost" size="sm" icon={RefreshCw} disabled={loading} onClick={() => void refresh()}>
              {t('mcp.refresh')}
            </Button>
            <Button type="button" variant="primary" size="sm" icon={Plus} onClick={() => openAddModal(null)}>
              {t('mcp.add')}
            </Button>
          </div>
        </div>

        {servers.length > 4 && (
          <div className="mcp-search-wrap">
            <Search size={15} aria-hidden />
            <input
              className="input"
              value={query}
              placeholder={t('mcp.searchPh')}
              aria-label={t('mcp.searchPh')}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        )}

        {error && (
          <div className="mcp-err-box" role="alert">
            <span>{errText(t, error.code, error.details, error.message)}</span>
          </div>
        )}

        {loading && servers.length === 0 ? (
          <div className="stack gap-2">
            <Skeleton h={56} />
            <Skeleton h={56} />
          </div>
        ) : servers.length === 0 ? (
          <div className="mcp-quick-section">
            <div className="mcp-quick-head">
              <h4>{t('mcp.addModal.quickTitle')}</h4>
              <button type="button" className="mcp-cat-more" onClick={() => openAddModal(null)}>
                {t('mcp.addModal.browseAll', { n: MCP_CATALOG.length })}
              </button>
            </div>
            <div className="mcp-app-grid">
              {popularPresets.map((preset) => (
                <div key={preset.id} className="mcp-app-row">
                  <McpAppIcon item={preset} size="lg" />
                  <div className="mcp-app-info">
                    <span className="mcp-app-name" title={preset.name}>{preset.name}</span>
                    <p className="mcp-app-desc" title={t(preset.descKey)}>{t(preset.descKey)}</p>
                  </div>
                  <div className="mcp-app-act">
                    <button
                      type="button"
                      className="mcp-app-btn"
                      disabled={quickBusyId !== null}
                      onClick={() => void handleQuickConnect(preset)}
                    >
                      {quickBusyId === preset.id ? '…' : t('mcp.addModal.connect')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <p className="settings-hint">{t('mcp.noMatch')}</p>
        ) : (
          <div className="mcp-server-list">
            {filtered.map((srv) => {
              const needsSignIn = mcpAuthNeedsSignIn(srv)
              const statusTone = !srv.enabled
                ? 'is-muted'
                : needsSignIn
                  ? 'is-warn'
                  : srv.connectionStatus === 'connected'
                    ? 'is-ok'
                    : srv.connectionStatus === 'error'
                      ? 'is-danger'
                      : 'is-muted'
              const statusLabel = !srv.enabled
                ? t('mcp.connStatus.disabled')
                : needsSignIn
                  ? t(`mcp.authStatus.${srv.authStatus}`)
                  : t(`mcp.connStatus.${srv.connectionStatus}`)

              return (
                <div key={srv.id} className="mcp-server-row">
                  <button
                    type="button"
                    className="mcp-server-main"
                    onClick={() => setSelectedId(srv.id)}
                  >
                    <McpAppIcon item={srv} size="md" />
                    <div className="mcp-server-copy">
                      <div className="mcp-server-title">
                        <span className="mcp-server-name">{srv.name}</span>
                        <span className={`mcp-server-status ${statusTone}`}>
                          <span className="mcp-status-dot" aria-hidden />
                          <span>{statusLabel}</span>
                        </span>
                      </div>
                      <div className="mcp-server-meta">
                        <span>{t('mcp.toolsCount', { n: srv.toolCount })}</span>
                        <span>·</span>
                        <span>{t('mcp.bindingsCount', { n: srv.bindingCount })}</span>
                        {typeof srv.lastLatencyMs === 'number' && (
                          <>
                            <span>·</span>
                            <span>{t('mcp.latency', { ms: srv.lastLatencyMs })}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </button>

                  <div className="mcp-server-actions">
                    {needsSignIn && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => openOAuth(srv)}
                      >
                        {t('mcp.detail.signIn')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setSelectedId(srv.id)}
                    >
                      {t('mcp.manage')}
                    </Button>
                    <span
                      aria-busy={togglingId === srv.id || undefined}
                      style={togglingId === srv.id ? { opacity: 0.55, pointerEvents: 'none' } : undefined}
                    >
                      <Switch
                        checked={srv.enabled}
                        label={t('mcp.enableLabel', { name: srv.name })}
                        onChange={(next) => void toggleEnabled(srv, next)}
                      />
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Card>

      <McpAddModal
        open={addOpen}
        servers={servers}
        initialPreset={addPreset}
        onClose={closeAddModal}
        onOpenServer={(id) => setSelectedId(id)}
        onCreated={(created, opts) => {
          setSelectedId(created.id)
          if (opts?.startOAuth) {
            setOauthTarget({ id: created.id, name: created.name })
          }
        }}
      />

      <McpOAuthModal
        open={oauthTarget !== null}
        serverId={oauthTarget?.id ?? null}
        serverName={oauthTarget?.name ?? ''}
        onClose={() => setOauthTarget(null)}
      />
    </div>
  )
}
