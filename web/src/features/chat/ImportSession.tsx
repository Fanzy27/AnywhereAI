/**
 * On-demand External Session Browser & Importer modal.
 * Lists sessions created in native desktop apps & CLIs (Claude Code / Claude Desktop, Codex Desktop ~/.codex,
 * Codex CLI ~/.codex-gw, OpenCode, CodeBuddy, Qwen Code, ACP agents, and relayed SSH hosts), and imports their
 * full history into AnywhereAI in one click so they can be continued seamlessly.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, RefreshCw, Search, CheckCircle2, Folder } from 'lucide-react'
import { Button, EmptyState, Overlay, Pill } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { useLiveDevices } from '../live/useLive'
import { errText } from '../live/errors'

export interface ExternalSessionRow {
  agentId: string
  engine: string
  engineRef: string
  title: string
  cwd?: string
  model?: string
  createdAt?: number
  lastAt?: number
  messageCount?: number
  sourceStore?: string
  sourceLabel?: string
  importedSessionId?: string
  canImportHistory?: boolean
}

export function ImportSessionModal({
  open,
  onClose,
  onImported,
}: {
  open: boolean
  onClose: () => void
  onImported: (sessionId: string) => void
}) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const devs = useLiveDevices()

  const onlineDevices = useMemo(
    () => devs.raw.filter((d) => d.online && !d.revoked && (d.role === 'device' || (Array.isArray(d.agents) && d.agents.length > 0))),
    [devs.raw],
  )

  const [deviceId, setDeviceId] = useState('')
  const [agentFilter, setAgentFilter] = useState('')
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<ExternalSessionRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [importingRef, setImportingRef] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    if (!deviceId && onlineDevices.length > 0) {
      setDeviceId(onlineDevices[0]!.id)
    }
  }, [open, deviceId, onlineDevices])

  const selectedDevice = onlineDevices.find((d) => d.id === deviceId)
  const deviceAgents = useMemo(() => {
    const raw = (selectedDevice?.agents ?? []) as Array<{ id?: string; name?: string; kind?: string }>
    return raw.filter((a) => typeof a?.id === 'string' && a.kind !== 'super' && a.kind !== 'server-bot' && a.id !== 'dsh')
  }, [selectedDevice])

  const loadSessions = useCallback(async () => {
    if (!deviceId) return
    setLoading(true)
    setError('')
    try {
      const res = await hubClient.get<{ sessions: ExternalSessionRow[] }>(
        `/api/v1/devices/${encodeURIComponent(deviceId)}/external-sessions`,
        {
          query: {
            ...(agentFilter ? { agentId: agentFilter } : {}),
            ...(query.trim() ? { query: query.trim() } : {}),
            limit: '100',
          },
        },
      )
      setItems(Array.isArray(res.sessions) ? res.sessions : [])
    } catch (e) {
      setError(errText(t, isApiError(e) ? e.code : 'E_NETWORK'))
      setItems([])
    } finally {
      setLoading(false)
    }
  }, [deviceId, agentFilter, query, t])

  useEffect(() => {
    if (!open || !deviceId) return
    const timer = window.setTimeout(() => { void loadSessions() }, 180)
    return () => window.clearTimeout(timer)
  }, [open, deviceId, agentFilter, query, loadSessions])

  const doImport = async (row: ExternalSessionRow) => {
    if (!deviceId || importingRef) return
    setImportingRef(row.engineRef)
    try {
      const res = await hubClient.post<{
        session: { id: string }
        importedEvents: number
        alreadyImported: boolean
      }>('/api/v1/sessions/import', {
        deviceId,
        agentId: row.agentId,
        engineRef: row.engineRef,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        ...(row.title ? { title: row.title } : {}),
        ...(row.sourceStore ? { sourceStore: row.sourceStore } : {}),
        permissionMode: 'write',
      })
      toast(
        res.alreadyImported
          ? t('chat.import.synced', { n: res.importedEvents })
          : t('chat.import.done', { n: res.importedEvents }),
        { tone: 'ok' },
      )
      onClose()
      onImported(res.session.id)
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : 'E_INTERNAL'), { tone: 'danger' })
    } finally {
      setImportingRef(null)
    }
  }

  return (
    <Overlay open={open} onClose={onClose} title={t('chat.import.title')}>
      <div className="stack gap-3" style={{ minWidth: 0 }}>
        <p className="settings-hint">{t('chat.import.hint')}</p>

        {onlineDevices.length === 0 ? (
          <EmptyState icon={Download} title={t('chat.import.noDevices')} body={t('chat.import.noDevicesBody')} />
        ) : (
          <>
            <div className="row gap-2 wrap">
              <select
                className="settings-input"
                aria-label={t('chat.import.device')}
                value={deviceId}
                onChange={(e) => { setDeviceId(e.target.value); setAgentFilter('') }}
                style={{ flex: '1 1 160px' }}
              >
                {onlineDevices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}{d.meta?.transport === 'ssh-relay' ? ' (SSH)' : ''}
                  </option>
                ))}
              </select>

              <select
                className="settings-input"
                aria-label={t('chat.import.agent')}
                value={agentFilter}
                onChange={(e) => setAgentFilter(e.target.value)}
                style={{ flex: '1 1 140px' }}
              >
                <option value="">{t('chat.import.allAgents')}</option>
                {deviceAgents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name ?? a.id}</option>
                ))}
              </select>

              <Button size="sm" variant="ghost" icon={RefreshCw} disabled={loading} onClick={() => void loadSessions()}>
                {t('chat.import.refresh')}
              </Button>
            </div>

            <div className="row gap-2" style={{ alignItems: 'center' }}>
              <Search size={15} className="muted" aria-hidden />
              <input
                type="search"
                className="settings-input grow"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('chat.import.searchPh')}
              />
            </div>

            {error && <p className="settings-err" role="alert">{error}</p>}

            <div className="stack gap-2" style={{ maxHeight: 380, overflowY: 'auto' }}>
              {loading ? (
                <p className="settings-hint">{t('common.loading')}</p>
              ) : items.length === 0 ? (
                <p className="settings-hint">{t('chat.import.empty')}</p>
              ) : (
                items.map((row) => {
                  const busy = importingRef === row.engineRef
                  return (
                    <div
                      key={`${row.agentId}:${row.engineRef}`}
                      className="row between gap-3"
                      style={{
                        padding: '10px 12px',
                        borderRadius: 'var(--r-md, 8px)',
                        border: '1px solid var(--line, rgba(128,128,128,0.2))',
                        alignItems: 'center',
                      }}
                    >
                      <div className="grow stack gap-1" style={{ minWidth: 0 }}>
                        <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                          <span className="clamp-1" style={{ fontWeight: 500 }}>
                            {row.title || t('chat.new.untitled')}
                          </span>
                          {row.sourceLabel && <Pill>{row.sourceLabel}</Pill>}
                          {row.importedSessionId && (
                            <Pill tone="accent">
                              <CheckCircle2 size={11} style={{ marginRight: 3, verticalAlign: 'middle' }} />
                              {t('chat.import.already')}
                            </Pill>
                          )}
                        </div>
                        <div className="row gap-2 wrap settings-hint" style={{ fontSize: 12 }}>
                          {row.cwd && (
                            <span className="row gap-1" style={{ alignItems: 'center', maxWidth: 280 }}>
                              <Folder size={12} aria-hidden />
                              <span className="clamp-1">{row.cwd}</span>
                            </span>
                          )}
                          {row.lastAt && <span>{relTime(new Date(row.lastAt).toISOString(), lang)}</span>}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant={row.importedSessionId ? 'ghost' : 'primary'}
                        icon={Download}
                        disabled={importingRef !== null}
                        onClick={() => void doImport(row)}
                      >
                        {busy
                          ? t('chat.import.importing')
                          : row.importedSessionId
                            ? t('chat.import.openOrSync')
                            : t('chat.import.action')}
                      </Button>
                    </div>
                  )
                })
              )}
            </div>
          </>
        )}
      </div>
    </Overlay>
  )
}
