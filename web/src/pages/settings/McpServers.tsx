import { useMemo, useState } from 'react'
import { Cloud } from 'lucide-react'
import { Plug, Plus, RefreshCw, Search } from '../../ui/icons'
import { Button, Card, EmptyState, Pill, Skeleton, Switch } from '../../ui'
import type { PageProps } from '../../App'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import type { McpServerSummary, McpServerView } from '../../data/types'
import { mcpAuthNeedsSignIn } from '../../lib/api/mcp'
import { getMcpStore, useMcpServers } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import { McpAddModal } from '../../components/mcp/McpAddModal'
import { McpOAuthModal } from '../../components/mcp/McpOAuthModal'
import { McpServerDetail } from '../../components/mcp/McpServerDetail'
import '../../components/mcp/mcp.css'

export function McpServers({ go }: { go?: PageProps['go'] }) {
  const t = useT()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const { servers, loading, error, refresh } = useMcpServers(liveOn)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [oauthTarget, setOauthTarget] = useState<{ id: string; name: string } | null>(null)
  const [query, setQuery] = useState('')
  const [togglingId, setTogglingId] = useState<string | null>(null)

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
      toast(isApiError(e) ? errText(t, e.code, e.details) : t('live.err.E_NETWORK'), { tone: 'danger' })
      void refresh()
    } finally {
      setTogglingId(null)
    }
  }

  const openOAuth = (srv: Pick<McpServerView, 'id' | 'name'>) => {
    setOauthTarget({ id: srv.id, name: srv.name })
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
            <Button type="button" variant="primary" size="sm" icon={Plus} onClick={() => setAddOpen(true)}>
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
            <span>{errText(t, error.code, error.details)}</span>
          </div>
        )}

        {loading && servers.length === 0 ? (
          <div className="stack gap-2">
            <Skeleton h={56} />
            <Skeleton h={56} />
          </div>
        ) : servers.length === 0 ? (
          <EmptyState
            icon={Plug}
            title={t('mcp.empty.title')}
            body={t('mcp.empty.body')}
            action={
              <Button type="button" variant="primary" icon={Plus} onClick={() => setAddOpen(true)}>
                {t('mcp.add')}
              </Button>
            }
          />
        ) : filtered.length === 0 ? (
          <p className="settings-hint">{t('mcp.noMatch')}</p>
        ) : (
          <div className="mcp-server-list">
            {filtered.map((srv) => {
              const needsSignIn = mcpAuthNeedsSignIn(srv)
              const connTone =
                !srv.enabled || srv.connectionStatus === 'disabled'
                  ? 'info'
                  : srv.connectionStatus === 'connected'
                    ? 'ok'
                    : srv.connectionStatus === 'error'
                      ? 'danger'
                      : 'info'
              const authTone =
                srv.authStatus === 'authorized'
                  ? 'ok'
                  : srv.authStatus === 'error' || srv.authStatus === 'needs_reauth' || srv.authStatus === 'expired'
                    ? 'warn'
                    : 'info'

              return (
                <div key={srv.id} className="mcp-server-row">
                  <button
                    type="button"
                    className="mcp-server-main"
                    onClick={() => setSelectedId(srv.id)}
                  >
                    <div className="mcp-server-title">
                      <span className="mcp-server-name">{srv.name}</span>
                      <code className="mcp-server-slug">{srv.slug}</code>
                      <Pill tone="info">{t(`mcp.transport.${srv.transport}`)}</Pill>
                      <Pill tone="info">{t(`mcp.auth.${srv.authType}`)}</Pill>
                      <Pill tone={connTone}>
                        {!srv.enabled
                          ? t('mcp.connStatus.disabled')
                          : t(`mcp.connStatus.${srv.connectionStatus}`)}
                      </Pill>
                      {srv.authType === 'oauth2' && (
                        <Pill tone={authTone}>{t(`mcp.authStatus.${srv.authStatus}`)}</Pill>
                      )}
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
                      {srv.url && (
                        <>
                          <span>·</span>
                          <span className="clamp-1">{srv.url}</span>
                        </>
                      )}
                      {srv.transport === 'stdio' && srv.command && (
                        <>
                          <span>·</span>
                          <code className="mcp-server-slug">{srv.command} {srv.args.join(' ')}</code>
                        </>
                      )}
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
                    <Switch
                      checked={srv.enabled}
                      label={t('mcp.enableLabel', { name: srv.name })}
                      onChange={(next) => void toggleEnabled(srv, next)}
                    />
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
        onClose={() => setAddOpen(false)}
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
