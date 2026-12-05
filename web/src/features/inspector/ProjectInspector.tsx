/**
 * 2-Tab Right Inspector for Managed Project Bot sessions (Feature 20):
 *  - Tab 1 (`sessions`): "对外折叠摘要" card + filter chips (All / Running / Waiting) + clickable child session cards
 *  - Tab 2 (`governance`): Isolation boundary checklist, single-device workdir anchor, autonomy & routing rules
 * Integrates seamlessly with `WindowBarContent` and `useWindowBarPanel` so TopStrip divider & resize stay intact.
 */
import { useMemo, useRef, useState } from 'react'
import { Archive, Check, FolderMinus, ListChecks, Maximize2, Minimize2, Shield, X } from 'lucide-react'
import type { Agent, Device, ProjectView, Session } from '../../data/types'
import type { PageProps } from '../../App'
import { useWindowBarPanel, WindowBarContent } from '../../shell/WindowBar'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { Button, Dot, IconButton, cx, platformIcon } from '../../ui'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { projectsApi } from '../../lib/api/projects'
import { projectConfigDocPath } from '../../lib/projectConfig'
import { errText } from '../live/errors'
import { useLiveProjectBoard } from '../live/useLive'
import { sessionTitle } from '../chat/sessionTitle'
import './workbench.css'

type ProjectInspectorTab = 'sessions' | 'governance'
type SessionFilter = 'all' | 'running' | 'waiting'

export function ProjectInspector({
  project,
  sessions,
  agents,
  devices,
  visible,
  onOpenSettings,
  onSessionsChanged,
  go,
}: {
  project: ProjectView
  sessions: readonly Session[]
  agents: readonly Agent[]
  devices: readonly Device[]
  visible: boolean
  onOpenSettings: (project: ProjectView) => void
  onSessionsChanged?: () => void
  go: PageProps['go']
}) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const panelRef = useRef<HTMLElement>(null)
  useWindowBarPanel(panelRef)
  const [tab, setTab] = useState<ProjectInspectorTab>('sessions')
  const [filter, setFilter] = useState<SessionFilter>('all')
  const [expanded, setExpanded] = useState(false)
  const [manageMode, setManageMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [mutating, setMutating] = useState(false)

  const board = useLiveProjectBoard(project.id, visible)
  const liveProject = board.data?.project ?? project
  const device = devices.find((d) => d.id === liveProject.deviceId)
  const deviceName = liveProject.deviceName ?? device?.name ?? liveProject.deviceId
  const deviceOnline = board.data ? board.data.deviceOnline : (liveProject.deviceOnline ?? device?.state !== 'offline')
  const DevIcon = device ? platformIcon[device.platform] : platformIcon.macos

  const childSessions = useMemo(() => {
    const liveById = new Map(sessions.map((s) => [s.id, s]))
    const boardRows = board.data?.sessions ?? []
    const merged: Array<{
      id: string
      title: string
      state: string
      pendingCount: number
      agentName: string
      startedBy: string
      lastAt: string
      preview?: string
    }> = []
    const seen = new Set<string>()
    for (const bs of boardRows) {
      seen.add(bs.id)
      const live = liveById.get(bs.id)
      const ag = agents.find((a) => a.id === (live?.agentId ?? `${liveProject.deviceId}:${bs.agentId}`) || a.id === bs.agentId)
      const waitInfo = board.data?.waitingApprovals.find((w) => w.sessionId === bs.id)
      merged.push({
        id: bs.id,
        title: live?.title || bs.title,
        state: live?.state ?? bs.state,
        pendingCount: live?.pendingCount ?? bs.pendingCount,
        agentName: ag?.name ?? bs.agentId,
        startedBy: live?.startedBy ?? 'you',
        lastAt: live?.lastAt ?? new Date(bs.lastAt).toISOString(),
        preview: waitInfo?.action || waitInfo?.title || live?.lastPreview,
      })
    }
    for (const ls of sessions) {
      if (ls.projectId !== liveProject.id || ls.state === 'archived' || seen.has(ls.id)) continue
      const ag = agents.find((a) => a.id === ls.agentId)
      merged.push({
        id: ls.id,
        title: ls.title,
        state: ls.state,
        pendingCount: ls.pendingCount ?? 0,
        agentName: ag?.name ?? ls.agentId,
        startedBy: ls.startedBy,
        lastAt: ls.lastAt,
        preview: ls.lastPreview,
      })
    }
    return merged.sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  }, [board.data, sessions, agents, liveProject.id, liveProject.deviceId])

  const filteredSessions = useMemo(() => {
    if (filter === 'running') return childSessions.filter((s) => s.state === 'running')
    if (filter === 'waiting') return childSessions.filter((s) => s.state === 'waiting_user' || s.pendingCount > 0)
    return childSessions
  }, [childSessions, filter])

  const importedDeviceSessions = useMemo(
    () => childSessions.filter((s) => s.startedBy === 'device'),
    [childSessions],
  )

  const toggleSelect = (sid: string) => {
    setSelectedIds((cur) => {
      const next = new Set(cur)
      if (next.has(sid)) next.delete(sid)
      else next.add(sid)
      return next
    })
  }

  const removeSessions = async (ids: readonly string[], action: 'detach' | 'archive') => {
    if (mutating || ids.length === 0) return
    setMutating(true)
    let ok = 0
    let fail = 0
    let lastErr = ''
    try {
      for (const sid of ids) {
        try {
          if (action === 'detach') {
            await projectsApi.setSessionProject(sid, { projectId: null, pin: 'detached' })
          } else {
            await hubClient.post(`/api/v1/sessions/${encodeURIComponent(sid)}/archive`, {})
          }
          ok++
        } catch (e) {
          fail++
          lastErr = errText(t, isApiError(e) ? e.code : 'E_INTERNAL')
        }
      }
      if (ok > 0) {
        toast(
          action === 'detach'
            ? t('projects.inspector.detachedToast', { n: ok })
            : t('projects.inspector.archivedToast', { n: ok }),
          { tone: fail > 0 ? 'default' : 'ok' },
        )
        setSelectedIds((cur) => {
          const next = new Set(cur)
          for (const id of ids) next.delete(id)
          return next
        })
        await board.refresh().catch(() => undefined)
        onSessionsChanged?.()
      } else if (lastErr) {
        toast(lastErr, { tone: 'danger' })
      }
    } finally {
      setMutating(false)
    }
  }

  const deviceAgentNames = useMemo(() => {
    const fromBoard = board.data?.agents.map((a) => a.name ?? a.id).filter(Boolean) ?? []
    if (fromBoard.length > 0) return fromBoard
    return agents
      .filter((a) => (a.deviceId === liveProject.deviceId || a.id.startsWith(liveProject.deviceId + ':')) && a.kind !== 'server-bot' && a.kind !== 'super')
      .map((a) => a.name)
  }, [board.data?.agents, agents, liveProject.deviceId])

  const defaultAgentName = useMemo(() => {
    if (!liveProject.defaultAgentId) return t('projects.modal.agentAuto')
    const hit = agents.find((a) => a.id === liveProject.defaultAgentId || a.id === `${liveProject.deviceId}:${liveProject.defaultAgentId}`)
    return hit?.name ?? liveProject.defaultAgentId
  }, [agents, liveProject.defaultAgentId, liveProject.deviceId, t])

  const summaryText = liveProject.statusSummary?.trim() || t('projects.inspector.noSummary')

  return (
    <aside
      ref={panelRef}
      className={cx('cx-inspector orca-sidebar prj-inspector', expanded && 'orca-sidebar-expanded')}
      data-testid={visible ? 'project-inspector' : undefined}
      aria-label={t('projects.inspector.label')}
      aria-hidden={!visible || undefined}
      inert={!visible}
      style={!visible ? { display: 'none' } : undefined}
    >
      {visible && (
        <>
          <WindowBarContent slot="panelTabs">
            <div className="orca-actbar prj-insp-tabs" role="tablist" aria-label={t('projects.inspector.label')}>
              {(['sessions', 'governance'] as const).map((id) => {
                const active = tab === id
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    id={`prj-insp-tab-${id}`}
                    aria-selected={active}
                    aria-controls={`prj-insp-panel-${id}`}
                    tabIndex={active ? 0 : -1}
                    className={cx('prj-insp-tab', active && 'is-active')}
                    onClick={() => setTab(id)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                        e.preventDefault()
                        const next: ProjectInspectorTab = id === 'sessions' ? 'governance' : 'sessions'
                        setTab(next)
                        document.getElementById(`prj-insp-tab-${next}`)?.focus()
                      }
                    }}
                  >
                    <span>{id === 'sessions' ? t('projects.inspector.tabSessions', { n: childSessions.length }) : t('projects.inspector.tabGovernance')}</span>
                    {active && <span className="orca-act-indicator" aria-hidden />}
                  </button>
                )
              })}
            </div>
          </WindowBarContent>
          <WindowBarContent slot="panelTools">
            <IconButton
              className="strip-action"
              size={15}
              icon={expanded ? Minimize2 : Maximize2}
              label={t(expanded ? 'wb.panel.restore' : 'wb.panel.expand')}
              onClick={() => setExpanded((v) => !v)}
            />
          </WindowBarContent>
        </>
      )}

      <div className="orca-sidebar-body prj-insp-body">
        {tab === 'sessions' ? (
          <div id="prj-insp-panel-sessions" role="tabpanel" aria-labelledby="prj-insp-tab-sessions" className="prj-insp-scroll">
            <div className="prj-insp-card">
              <div className="prj-insp-card-head">
                <span className="prj-insp-card-title">{t('projects.inspector.foldedSummary')}</span>
                <span className="prj-insp-card-meta">{t('projects.inspector.foldedAudience')}</span>
              </div>
              <p className="prj-insp-summary">{summaryText}</p>
            </div>

            <div className="prj-insp-filters-row">
              <div className="prj-insp-filters" role="group" aria-label={t('projects.inspector.filterLabel')}>
                {([
                  ['all', t('projects.inspector.filterAll')],
                  ['running', t('projects.inspector.filterRunning')],
                  ['waiting', t('projects.inspector.filterWaiting')],
                ] as const).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={cx('prj-insp-chip', filter === k && 'is-active')}
                    aria-pressed={filter === k}
                    onClick={() => setFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {childSessions.length > 0 && (
                <button
                  type="button"
                  className={cx('prj-insp-manage-btn', manageMode && 'is-active')}
                  onClick={() => {
                    setManageMode((v) => {
                      if (v) setSelectedIds(new Set())
                      return !v
                    })
                  }}
                >
                  <ListChecks size={13} aria-hidden />
                  <span>{manageMode ? t('common.done') : t('projects.inspector.manage')}</span>
                </button>
              )}
            </div>

            {manageMode && childSessions.length > 0 && (
              <div className="prj-insp-bulk-bar">
                <div className="prj-insp-bulk-picks">
                  <button
                    type="button"
                    className="prj-insp-bulk-link"
                    disabled={mutating}
                    onClick={() => {
                      if (selectedIds.size === filteredSessions.length) setSelectedIds(new Set())
                      else setSelectedIds(new Set(filteredSessions.map((s) => s.id)))
                    }}
                  >
                    {selectedIds.size === filteredSessions.length ? t('chat.import.clearSel') : t('chat.import.selectAll')}
                  </button>
                  {importedDeviceSessions.length > 0 && (
                    <button
                      type="button"
                      className="prj-insp-bulk-link"
                      disabled={mutating}
                      onClick={() => setSelectedIds(new Set(importedDeviceSessions.map((s) => s.id)))}
                    >
                      {t('projects.inspector.selectImported', { n: importedDeviceSessions.length })}
                    </button>
                  )}
                </div>
                <div className="prj-insp-bulk-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={FolderMinus}
                    disabled={mutating || selectedIds.size === 0}
                    onClick={() => void removeSessions([...selectedIds], 'detach')}
                  >
                    {t('projects.inspector.bulkDetach', { n: selectedIds.size })}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon={Archive}
                    disabled={mutating || selectedIds.size === 0}
                    onClick={() => void removeSessions([...selectedIds], 'archive')}
                  >
                    {t('projects.inspector.bulkArchive', { n: selectedIds.size })}
                  </Button>
                </div>
              </div>
            )}

            <div className="prj-insp-list">
              {filteredSessions.length === 0 ? (
                <p className="prj-insp-empty">{t('projects.inspector.noSessions')}</p>
              ) : (
                filteredSessions.map((s) => {
                  const waiting = s.state === 'waiting_user' || s.pendingCount > 0
                  const checked = selectedIds.has(s.id)
                  const byLabel = s.startedBy === 'chief'
                    ? t('projects.inspector.byKeeper')
                    : s.startedBy === 'device'
                      ? t('chat.by.device')
                      : t('chat.by.you')
                  return (
                    <div
                      key={s.id}
                      className={cx('prj-insp-session', waiting && 'is-waiting', checked && 'is-selected')}
                    >
                      {manageMode && (
                        <input
                          type="checkbox"
                          className="prj-insp-session-check"
                          checked={checked}
                          disabled={mutating}
                          aria-label={sessionTitle(s.title, t)}
                          onChange={() => toggleSelect(s.id)}
                        />
                      )}
                      <button
                        type="button"
                        className="prj-insp-session-main"
                        onClick={() => {
                          if (manageMode) toggleSelect(s.id)
                          else go('chat', s.id)
                        }}
                      >
                        <div className="prj-insp-session-top">
                          <span className="prj-insp-session-title">{sessionTitle(s.title, t)}</span>
                          <span className="prj-insp-session-time">{relTime(s.lastAt, lang).replace(/ ?(ago|前)$/, '')}</span>
                        </div>
                        <div className="prj-insp-session-meta">
                          <span>{s.agentName}</span>
                          <span>·</span>
                          <span>{byLabel}</span>
                          {s.state === 'running' && (
                            <>
                              <span>·</span>
                              <span className="prj-insp-state-run">{t('chat.s.running')}</span>
                            </>
                          )}
                        </div>
                        {(s.preview || waiting) && (
                          <div className={cx('prj-insp-session-preview', waiting && 'is-waiting')}>
                            {waiting && !s.preview ? t('chat.s.waiting') : s.preview}
                          </div>
                        )}
                      </button>
                      {!manageMode && (
                        <div className="prj-insp-session-acts">
                          <button
                            type="button"
                            className="prj-insp-row-act"
                            title={t('projects.menu.detachSession')}
                            aria-label={t('projects.menu.detachSession')}
                            disabled={mutating}
                            onClick={(e) => { e.stopPropagation(); void removeSessions([s.id], 'detach') }}
                          >
                            <FolderMinus size={13} aria-hidden />
                          </button>
                          <button
                            type="button"
                            className="prj-insp-row-act is-danger"
                            title={t('projects.inspector.archiveSession')}
                            aria-label={t('projects.inspector.archiveSession')}
                            disabled={mutating}
                            onClick={(e) => { e.stopPropagation(); void removeSessions([s.id], 'archive') }}
                          >
                            <Archive size={13} aria-hidden />
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </div>
        ) : (
          <div id="prj-insp-panel-governance" role="tabpanel" aria-labelledby="prj-insp-tab-governance" className="prj-insp-scroll">
            <div className="prj-insp-card">
              <div className="prj-insp-card-title-row">
                <Shield size={14} strokeWidth={1.75} aria-hidden />
                <span>{t('projects.inspector.boundariesTitle')}</span>
              </div>
              <ul className="prj-insp-checklist">
                <li>
                  <Check size={13} className="is-ok" aria-hidden />
                  <span>{t('projects.inspector.boundarySessions', { n: childSessions.length })}</span>
                </li>
                <li>
                  <Check size={13} className="is-ok" aria-hidden />
                  <span>
                    {liveProject.docPath
                      ? t('projects.inspector.boundaryDocWrite', { path: liveProject.docPath })
                      : t('projects.inspector.boundaryTodoOnly')}
                  </span>
                </li>
                <li>
                  <Check size={13} className="is-ok" aria-hidden />
                  <span>{t('projects.inspector.boundaryDevice', { device: deviceName, agents: deviceAgentNames.join(' / ') || '—' })}</span>
                </li>
                <li>
                  <X size={13} className="is-deny" aria-hidden />
                  <span>{t('projects.inspector.boundaryDeny')}</span>
                </li>
              </ul>
            </div>

            <div className="prj-insp-card">
              <div className="prj-insp-card-title">{t('projects.inspector.anchorTitle')}</div>
              <div className="prj-insp-device-row">
                <DevIcon size={14} aria-hidden />
                <span>{deviceName}</span>
                <Dot state={deviceOnline ? 'online' : 'offline'} />
                <span className="prj-insp-card-meta">{t(deviceOnline ? 'status.device.online' : 'status.device.offline')}</span>
              </div>
              <div className="prj-insp-mono">{liveProject.rootPath}</div>
            </div>

            <div className="prj-insp-card">
              <div className="prj-insp-card-title">{t('projects.inspector.routingTitle')}</div>
              <div className="prj-insp-kv">
                <span>{t('projects.inspector.autonomyLabel')}</span>
                <strong>{t(`projects.autonomy.${liveProject.autonomyMode}`)}</strong>
              </div>
              <div className="prj-insp-kv">
                <span>{t('projects.inspector.defaultExecLabel')}</span>
                <strong>{defaultAgentName} @ {deviceName}</strong>
              </div>
              <div className="prj-insp-kv">
                <span>{t('projects.modal.defaultPerm')}</span>
                <strong>{liveProject.defaultModeId ? `${liveProject.defaultPermission} · ${liveProject.defaultModeId}` : liveProject.defaultPermission}</strong>
              </div>
              {(liveProject.defaultModel || liveProject.defaultEffort) && (
                <div className="prj-insp-kv">
                  <span>{t('chat.bot.model')}</span>
                  <strong>{[liveProject.defaultModel, liveProject.defaultEffort].filter(Boolean).join(' · ')}</strong>
                </div>
              )}
              {board.data?.effectiveTier && (
                <div className="prj-insp-kv">
                  <span>{t('projects.inspector.effectiveTierLabel')}</span>
                  <strong>{board.data.effectiveTier}</strong>
                </div>
              )}
              {liveProject.routingHint && (
                <div className="prj-insp-hint-quote">「{liveProject.routingHint}」</div>
              )}
              <button
                type="button"
                className="prj-insp-edit-btn"
                onClick={() => onOpenSettings(liveProject)}
              >
                {t('projects.inspector.editSettings')}
              </button>
              <button
                type="button"
                className="prj-insp-edit-btn"
                onClick={() => go('docs', liveProject.configDocPath || projectConfigDocPath(liveProject.docPath, liveProject.slug))}
              >
                {t('projects.modal.openConfigDoc')}
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}
