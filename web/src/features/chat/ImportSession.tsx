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

export interface ImportSessionLaunchOpts {
  deviceId?: string
  agentId?: string
  /** True when opened immediately after connecting a new agent for the first time. */
  afterAgentConnect?: boolean
}

const rowKeyOf = (row: Pick<ExternalSessionRow, 'agentId' | 'engineRef'>) => `${row.agentId}\u0000${row.engineRef}`

export function ImportSessionModal({
  open,
  onClose,
  onImported,
  onBatchImported,
  initialDeviceId,
  initialAgentId,
  afterAgentConnect = false,
}: {
  open: boolean
  onClose: () => void
  onImported: (sessionId: string) => void
  onBatchImported?: (sessionIds: string[]) => void
  initialDeviceId?: string
  initialAgentId?: string
  afterAgentConnect?: boolean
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
  const [batchImporting, setBatchImporting] = useState(false)
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    if (!open) return
    setSelectedKeys(new Set())
    if (initialDeviceId && onlineDevices.some((d) => d.id === initialDeviceId)) {
      setDeviceId(initialDeviceId)
    } else if (!deviceId && onlineDevices.length > 0) {
      setDeviceId(onlineDevices[0]!.id)
    }
    if (initialAgentId !== undefined) {
      setAgentFilter(initialAgentId)
    }
  }, [open, initialDeviceId, initialAgentId, onlineDevices]) // eslint-disable-line react-hooks/exhaustive-deps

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
      const list = Array.isArray(res.sessions) ? res.sessions : []
      setItems(list)
      setSelectedKeys((cur) => {
        if (cur.size === 0) return cur
        const valid = new Set(list.filter((r) => !r.importedSessionId).map(rowKeyOf))
        const next = new Set([...cur].filter((k) => valid.has(k)))
        return next.size === cur.size ? cur : next
      })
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

  const importableItems = useMemo(() => items.filter((r) => !r.importedSessionId), [items])
  const selectedRows = useMemo(
    () => importableItems.filter((r) => selectedKeys.has(rowKeyOf(r))),
    [importableItems, selectedKeys],
  )
  const allImportableSelected = importableItems.length > 0 && selectedRows.length === importableItems.length

  const toggleRow = (row: ExternalSessionRow) => {
    if (row.importedSessionId || batchImporting || importingRef !== null) return
    const key = rowKeyOf(row)
    setSelectedKeys((cur) => {
      const next = new Set(cur)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleSelectAll = () => {
    if (allImportableSelected) setSelectedKeys(new Set())
    else setSelectedKeys(new Set(importableItems.map(rowKeyOf)))
  }

  const importOne = async (row: ExternalSessionRow) => hubClient.post<{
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
    permissionMode: 'full',
  })

  const doImport = async (row: ExternalSessionRow) => {
    if (!deviceId || importingRef || batchImporting) return
    setImportingRef(row.engineRef)
    try {
      const res = await importOne(row)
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

  const doBatchImport = async () => {
    if (!deviceId || batchImporting || importingRef !== null || selectedRows.length === 0) return
    setBatchImporting(true)
    const importedIds: string[] = []
    let failed = 0
    try {
      for (const row of selectedRows) {
        setImportingRef(row.engineRef)
        try {
          const res = await importOne(row)
          importedIds.push(res.session.id)
        } catch {
          failed++
        }
      }
      if (importedIds.length > 0) {
        toast(
          failed > 0
            ? t('chat.import.batchPartial', { ok: importedIds.length, fail: failed })
            : t('chat.import.batchDone', { n: importedIds.length }),
          { tone: failed > 0 ? 'default' : 'ok' },
        )
        setSelectedKeys(new Set())
        onClose()
        if (onBatchImported) onBatchImported(importedIds)
        else onImported(importedIds[0]!)
      } else {
        toast(t('chat.import.batchFailed'), { tone: 'danger' })
      }
    } finally {
      setImportingRef(null)
      setBatchImporting(false)
    }
  }

  return (
    <Overlay open={open} onClose={onClose} title={afterAgentConnect ? t('chat.import.firstConnectTitle') : t('chat.import.title')} wide>
      <div className="chat-import-wrap">
        <p className={afterAgentConnect ? 'chat-import-callout' : 'settings-hint'}>
          {afterAgentConnect ? t('chat.import.firstConnectHint') : t('chat.import.hint')}
        </p>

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
                onChange={(v) => { setDeviceId(v); setAgentFilter(''); setSelectedKeys(new Set()) }}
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
                onChange={(v) => { setAgentFilter(v); setSelectedKeys(new Set()) }}
              />

              <Button size="sm" variant="secondary" icon={RefreshCw} disabled={loading || batchImporting} onClick={() => void loadSessions()}>
                {t('chat.import.refresh')}
              </Button>
            </div>

            {importableItems.length > 0 && !loading && (
              <div className="chat-import-selbar">
                <span className="chat-import-selbar-text">
                  {t('chat.import.selectedCount', { n: selectedRows.length, total: importableItems.length })}
                </span>
                <button
                  type="button"
                  className="chat-import-selbar-btn"
                  disabled={batchImporting || importingRef !== null}
                  onClick={toggleSelectAll}
                >
                  {allImportableSelected ? t('chat.import.clearSel') : t('chat.import.selectAll')}
                </button>
              </div>
            )}

            {error && <p className="settings-err" role="alert">{error}</p>}

            <div className="chat-import-list">
              {loading ? (
                <p className="settings-hint">{t('common.loading')}</p>
              ) : items.length === 0 ? (
                <p className="settings-hint">{t('chat.import.empty')}</p>
              ) : (
                items.map((row) => {
                  const busy = importingRef === row.engineRef
                  const key = rowKeyOf(row)
                  const checked = !row.importedSessionId && selectedKeys.has(key)
                  return (
                    <div key={`${row.agentId}:${row.engineRef}`} className={`chat-import-row${checked ? ' is-selected' : ''}`}>
                      <input
                        type="checkbox"
                        className="chat-import-check"
                        checked={checked}
                        disabled={Boolean(row.importedSessionId) || batchImporting || importingRef !== null}
                        aria-label={row.title || t('chat.new.untitled')}
                        onChange={() => toggleRow(row)}
                      />
                      <div className="grow stack gap-1" style={{ minWidth: 0, cursor: row.importedSessionId ? 'default' : 'pointer' }} onClick={() => toggleRow(row)}>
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
                        variant={row.importedSessionId ? 'secondary' : 'ghost'}
                        icon={Download}
                        disabled={importingRef !== null || batchImporting}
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

            <div className="chat-import-footer">
              <Button variant="ghost" disabled={batchImporting} onClick={onClose}>
                {afterAgentConnect ? t('chat.import.skipNone') : t('common.close')}
              </Button>
              {importableItems.length > 0 && (
                <Button
                  variant="primary"
                  icon={Download}
                  disabled={selectedRows.length === 0 || batchImporting || importingRef !== null}
                  onClick={() => void doBatchImport()}
                >
                  {batchImporting
                    ? t('chat.import.importing')
                    : t('chat.import.importSelected', { n: selectedRows.length })}
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Overlay>
  )
}
