/**
 * On-demand External Session Browser & Importer modal.
 * Lists sessions created in native desktop apps & CLIs (Claude Code / Claude Desktop, Codex Desktop ~/.codex,
 * Codex CLI ~/.codex-gw, OpenCode, CodeBuddy, Qwen Code, ACP agents, and relayed SSH hosts), and imports their
 * full history into AnywhereAI in one click so they can be continued seamlessly.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, RefreshCw, Search, CheckCircle2, Folder, FolderKanban } from 'lucide-react'
import { Button, EmptyState, Overlay, Pill, SelectField } from '../../ui'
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
  matchedProjectId?: string
  matchedProjectName?: string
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
        session: { id: string; projectId?: string | null }
        importedEvents: number
        alreadyImported: boolean
        project?: { id: string; name: string } | null
      }>('/api/v1/sessions/import', {
        deviceId,
        agentId: row.agentId,
        engineRef: row.engineRef,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        ...(row.title ? { title: row.title } : {}),
        ...(row.sourceStore ? { sourceStore: row.sourceStore } : {}),
        permissionMode: 'write',
      })
      const projName = res.project?.name ?? row.matchedProjectName
      toast(
        res.alreadyImported
          ? (projName
              ? t('chat.import.syncedProject', { n: res.importedEvents, project: projName })
              : t('chat.import.synced', { n: res.importedEvents }))
          : (projName
              ? t('chat.import.doneProject', { n: res.importedEvents, project: projName })
              : t('chat.import.done', { n: res.importedEvents })),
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
    <Overlay open={open} onClose={onClose} title={t('chat.import.title')} wide>
      <div className="chat-import-wrap">
        <p className="settings-hint">{t('chat.import.hint')}</p>

        {onlineDevices.length === 0 ? (
          <EmptyState icon={Download} title={t('chat.import.noDevices')} body={t('chat.import.noDevicesBody')} />
        ) : (
          <>
            <div className="chat-import-toolbar">
              <div className="chat-import-search">
                <Search size={15} className="chat-import-search-ic" aria-hidden />
                <input
                  type="search"
                  className="chat-import-search-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('chat.import.searchPh')}
                />
              </div>

              <SelectField
                variant="compact"
                className="chat-import-select"
                ariaLabel={t('chat.import.device')}
                sheetTitle={t('chat.import.device')}
                value={deviceId}
                options={onlineDevices.map((d) => ({
                  value: d.id,
                  label: `${d.name}${d.meta?.transport === 'ssh-relay' ? ' (SSH)' : ''}`,
                }))}
                onChange={(v) => { setDeviceId(v); setAgentFilter('') }}
              />

              <SelectField
                variant="compact"
                className="chat-import-select"
                ariaLabel={t('chat.import.agent')}
                sheetTitle={t('chat.import.agent')}
                value={agentFilter}
                options={[
                  { value: '', label: t('chat.import.allAgents') },
                  ...deviceAgents.filter((a) => Boolean(a.id)).map((a) => ({ value: a.id ?? '', label: a.name ?? a.id ?? '' })),
                ]}
                onChange={setAgentFilter}
              />

              <Button size="sm" variant="secondary" icon={RefreshCw} disabled={loading} onClick={() => void loadSessions()}>
                {t('chat.import.refresh')}
              </Button>
            </div>

            {error && <p className="settings-err" role="alert">{error}</p>}

            <div className="chat-import-list">
              {loading ? (
                <p className="settings-hint">{t('common.loading')}</p>
              ) : items.length === 0 ? (
                <p className="settings-hint">{t('chat.import.empty')}</p>
              ) : (
                items.map((row) => {
                  const busy = importingRef === row.engineRef
                  return (
                    <div key={`${row.agentId}:${row.engineRef}`} className="chat-import-row">
                      <div className="grow stack gap-1" style={{ minWidth: 0 }}>
                        <div className="row gap-2 wrap">
                          <span className="chat-import-title clamp-1">
                            {row.title || t('chat.new.untitled')}
                          </span>
                          {row.sourceLabel && <Pill>{row.sourceLabel}</Pill>}
                          {row.matchedProjectName && (
                            <Pill tone="accent">
                              <FolderKanban size={11} aria-hidden />
                              {t(row.importedSessionId ? 'chat.import.projectLinked' : 'chat.import.projectMatch', { name: row.matchedProjectName })}
                            </Pill>
                          )}
                          {row.importedSessionId && (
                            <Pill tone="ok">
                              <CheckCircle2 size={11} aria-hidden />
                              {t('chat.import.already')}
                            </Pill>
                          )}
                        </div>
                        <div className="chat-import-meta">
                          {row.cwd && (
                            <span className="chat-import-cwd">
                              <Folder size={12} aria-hidden />
                              <span className="clamp-1">{row.cwd}</span>
                            </span>
                          )}
                          {row.lastAt && <span>{relTime(new Date(row.lastAt).toISOString(), lang)}</span>}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant={row.importedSessionId ? 'secondary' : 'primary'}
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
