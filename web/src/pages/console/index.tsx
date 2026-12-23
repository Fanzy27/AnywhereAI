/**
 * 控制台 (Console) — the single question this screen answers:
 * 「我的 Agent 和设备现在都怎么样？出事了能立刻刹车吗？」
 *
 * Top: one-line summary + the (only) emergency brake "全部停止" with a consequence-stating confirm.
 * Below: Agent / Devices / Tasks views. Permissions are shown read-only here — editing belongs to Settings.
 * De-noise (DESIGN.md §5.1): plain-text summary; agents, devices and tasks are divided list rows (status = dot + word);
 * a row only grows a detail area when expanded; tool tiers are headings + plain text, only "never" keeps a semantic colour;
 * the one boxed item is a failed task (it needs your decision).
 */
import { useEffect, useMemo, useState } from 'react'
import { Battery, Circle, OctagonX, Square, ListChecks } from 'lucide-react'
import { Check, ChevronDown, MessageCircle, Info, Server, X } from '../../ui/icons'
import './console.css'
import type { PageProps } from '../../App'
import type { Agent, Device, ProjectView, Task, TaskState, Tier } from '../../data/types'
import { useDemoMode, useLiveMode } from '../../lib/api'
import { hubKey, useHub } from '../../lib/api/hub'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { wireAgentId } from '../../lib/api/mappers'
import { useLiveProjects } from '../../features/live/useLive'
import { collectProjectBotIds, isBuiltinWorkerBot, isProjectBotAgent } from '../../features/chat/botUi'
import { useStore } from '../../lib/store'
import { projectDirOf } from '../../lib/docTree'
import { useLang, useT } from '../../lib/i18n'
import { useActivePage } from '../../lib/active'
import { NOW, localIso } from '../../data/mock'
import { fmtTokens, relTime } from '../../lib/format'
import { fetchDailyTokenUsage, findAgentTodayTokens, formatTokenCount, type DailyTokenUsageReport } from '../../lib/api/tokenUsage'
import { useBreakpoint } from '../../lib/router'
import { AgentTile, Button, ConfirmDialog, DeviceTile, Dot, EmptyState, IconButton, Overlay, Progress, SectionHeader, Segmented, StatusLabel, cx } from '../../ui'
import { SwipeBackLayer } from '../../ui/SwipeBackLayer'
import { activity, extraTasks } from './data'

type View = 'agents' | 'devices' | 'tasks'
const VIEWS: View[] = ['agents', 'devices', 'tasks']
type Ov = { state?: TaskState | 'manual'; agentId?: string }
type BTask = Omit<Task, 'state'> & { state: TaskState | 'manual' }
const isActive = (a: Agent) => a.state === 'working' || a.state === 'waiting_user' || a.state === 'blocked'
const canStop = (a: Agent) => a.state === 'working' || a.state === 'waiting_user'

function projectForBot(a: Agent, projects: readonly ProjectView[]): ProjectView | undefined {
  const rawId = a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id
  return projects.find((p) =>
    p.status !== 'archived'
    && (
      (a.projectId && p.id === a.projectId)
      || (p.hasBot && p.botAgentId && (p.botAgentId === a.id || p.botAgentId === rawId))
    ),
  )
}

export default function Page(props: PageProps & { embedded?: boolean }) {
  const live = useLiveMode()
  const demo = useDemoMode()
  if (!live && !demo) {
    return (
      <ServerRequiredState
        icon={Server}
        titleKey="offline.console.title"
        bodyKey="offline.console.body"
        go={props.go}
        embedded={props.embedded}
      />
    )
  }
  return <ConsolePageInner {...props} />
}

function ConsolePageInner({ param, go, embedded }: PageProps & { embedded?: boolean }) {
  const onActive = useActivePage()          // keep-alive: hidden pages must not react to global keys
  const live = useLiveMode()
  const hub = useHub()
  const activeHub = hub ? hubKey(hub) : ''
  const { agents, devices, tasks, lang, stopAll, stopAgent, toast, putTask, removeTask } = useStore()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const projects = live ? liveProjects.data : []
  const projectBotIds = useMemo(() => collectProjectBotIds(projects), [projects])
  const t = useT()
  const bp = useBreakpoint()
  const [todayTokenReport, setTodayTokenReport] = useState<DailyTokenUsageReport | null>(null)

  useEffect(() => {
    if (!live || !activeHub) {
      setTodayTokenReport(null)
      return
    }
    let cancelled = false
    setTodayTokenReport(null)
    fetchDailyTokenUsage(1)
      .then((res) => {
        if (!cancelled) setTodayTokenReport(res)
      })
      .catch(() => {
        // Non-blocking: fall back to local estimate
      })
    return () => { cancelled = true }
  }, [live, activeHub])
  const [localView, setLocalView] = useState<View>('agents')
  const view: View = embedded ? localView : ((VIEWS as string[]).includes(param ?? '') ? (param as View) : 'agents')
  const setView = (v: View) => { if (embedded) setLocalView(v); else go('console', v) }
  const [sel, setSel] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [reassign, setReassign] = useState<string | null>(null)
  const [showQuiet, setShowQuiet] = useState(false)

  const activeAgents = useMemo(() => agents.filter(isActive), [agents])
  const quietAgents = useMemo(() => agents.filter((a) => !isActive(a)), [agents])

  const allTasks = useMemo(
    () => (live ? tasks : [...tasks, ...extraTasks(lang).filter((task) => !tasks.some((current) => current.id === task.id))]),
    [live, tasks, lang],
  )
  const selAgent = agents.find((a) => a.id === sel)
  const desktop = bp === 'desktop' && !embedded
  const activeN = activeAgents.length || (live ? allTasks.filter((tk) => ['running', 'queued', 'waiting_user', 'waiting_device'].includes(tk.state)).length : 0)

  useEffect(() => {
    if (!sel || !desktop || !onActive) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setSel(null) }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [sel, desktop, onActive])

  const patchTask = (id: string, next: Ov, msg: string) => {
    const prev = allTasks.find((task) => task.id === id)
    if (!prev) return
    const existed = tasks.some((task) => task.id === id)
    putTask({ ...prev, ...next })
    toast(msg, { undo: () => { if (existed) putTask(prev); else removeTask(id) } })
  }
  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? ''

  const selAgentProject = selAgent ? projectForBot(selAgent, projects) : undefined
  const selAgentTokensToday = selAgent
    ? (live ? (findAgentTodayTokens(todayTokenReport, selAgent, selAgentProject?.botAgentId) ?? selAgent.tokensToday) : selAgent.tokensToday)
    : 0
  const detail = selAgent && (
    <AgentDetail agent={selAgent} project={selAgentProject} tokensToday={selAgentTokensToday} onClose={() => setSel(null)} go={go} onPause={() => stopAgent(selAgent.id)} panel={desktop} />
  )

  const content = (
    <>
      <Summary onStopAll={() => setConfirm(true)} activeN={activeN} go={go} todayReport={todayTokenReport} />
      <Segmented<View> label={t('console.views')} value={view} onChange={setView}
        options={[{ value: 'agents', label: t('console.view.agents') }, { value: 'devices', label: t('console.view.devices') }, { value: 'tasks', label: t('console.view.tasks') }]} />
      {view === 'agents' ? (
        <div className="console-agent-groups" aria-label={t('console.view.agents')}>
          {activeAgents.length > 0 && (
            <section className="console-group">
              <div className="console-group-label">{t('console.group.activeAgents', { n: activeAgents.length })}</div>
              <ul className={cx('console-list', desktop && selAgent && 'console-list-narrow')}>
                {activeAgents.map((a) => <AgentRow key={a.id} agent={a} project={projectForBot(a, projects)} selected={a.id === sel} onOpen={() => setSel(a.id)} go={go} />)}
              </ul>
            </section>
          )}
          {quietAgents.length > 0 && (
            activeAgents.length > 0 ? (
              <section className="console-group">
                <button
                  type="button"
                  className={cx('console-fold-btn', showQuiet && 'is-open')}
                  aria-expanded={showQuiet}
                  onClick={() => setShowQuiet((v) => !v)}
                >
                  <ChevronDown size={15} className={cx('console-chev', showQuiet && 'console-chev-open')} aria-hidden />
                  <span className="console-fold-title">{t('console.group.quietAgents', { n: quietAgents.length })}</span>
                  <span className="console-fold-hint">{t('console.group.quietHint')}</span>
                </button>
                {showQuiet && (
                  <ul className={cx('console-list', desktop && selAgent && 'console-list-narrow')}>
                    {quietAgents.map((a) => <AgentRow key={a.id} agent={a} project={projectForBot(a, projects)} selected={a.id === sel} onOpen={() => setSel(a.id)} go={go} />)}
                  </ul>
                )}
              </section>
            ) : (
              <ul className={cx('console-list', desktop && selAgent && 'console-list-narrow')}>
                {quietAgents.map((a) => <AgentRow key={a.id} agent={a} project={projectForBot(a, projects)} selected={a.id === sel} onOpen={() => setSel(a.id)} go={go} />)}
              </ul>
            )
          )}
        </div>
      ) : view === 'devices' ? (
        devices.length ? <ul className="console-list" aria-label={t('console.view.devices')}>{devices.map((d) => <DeviceRow key={d.id} device={d} go={go} />)}</ul>
          : <EmptyState icon={Server} title={t('console.dev.empty.title')} body={t('console.dev.empty.body')} />
      ) : (
        <TaskBoard tasks={allTasks} go={go} live={live}
          onRetry={(x) => patchTask(x.id, { state: 'queued' }, t('console.task.retried', { name: nameOf(x.agentId) }))}
          onReassign={(x) => setReassign(x.id)}
          onManual={(x) => patchTask(x.id, { state: 'manual' }, t('console.task.manualDone'))} />
      )}
    </>
  )

  const modals = (
    <>
      {!desktop && selAgent && (
        <Overlay open onClose={() => setSel(null)} title={selAgentProject ? t('projects.console.keeperTitle', { name: selAgentProject.name }) : selAgent.name}>{detail}</Overlay>
      )}
      <ConfirmDialog open={confirm} danger title={t('console.stopAll.title')} body={t('console.stopAll.body', { n: activeN })}
        confirmLabel={t('console.stopAll')} onClose={() => setConfirm(false)} onConfirm={stopAll} />
      {reassign && (
        <Overlay open onClose={() => setReassign(null)} title={t('console.task.reassign')}>
          <ReassignList currentId={allTasks.find((x) => x.id === reassign)?.agentId} projectBotIds={projectBotIds} onPick={(a) => { patchTask(reassign, { agentId: a.id, state: 'queued' }, t('console.task.reassigned', { name: a.name })); setReassign(null) }} />
        </Overlay>
      )}
    </>
  )

  if (embedded) {
    return (
      <div className="console-embedded">
        {content}
        {modals}
      </div>
    )
  }

  return (
    <SwipeBackLayer mode="inline" active={bp === 'phone'} onBack={() => go('settings')}>
    <div className="split console-split">
      <div className="split-list">
        <div className="page">
          {content}
        </div>
      </div>
      {desktop && detail && <aside className="split-detail panel" aria-label={t('console.detail.label')}>{detail}</aside>}
      {modals}
    </div>
    </SwipeBackLayer>
  )
}

/* ---------------- summary + emergency brake ---------------- */
function Summary({ onStopAll, activeN, go, todayReport }: { onStopAll: () => void; activeN: number; go: PageProps['go']; todayReport: DailyTokenUsageReport | null }) {
  const { agents, devices } = useStore()
  const t = useT()
  const liveTodayTokens = todayReport
    ? {
        total: todayReport.today.total.total,
        system: todayReport.today.system.total,
        work: todayReport.today.workAgents.total,
      }
    : null

  const workingN = agents.filter((a) => a.state === 'working').length
  const waitingN = agents.filter((a) => a.state === 'waiting_user' || a.state === 'blocked').length
  const fallbackTokens = agents.reduce((s, a) => s + a.tokensToday, 0)
  const todayTokens = liveTodayTokens ? liveTodayTokens.total : fallbackTokens
  const online = devices.filter((d) => d.state !== 'offline').length
  return (
    <section className="console-sum" aria-label={t('console.sum.label')}>
      <div className="console-kpi-grid">
        <div className="console-kpi">
          <span className="console-kpi-label">{t('console.kpi.working')}</span>
          <strong className={cx('console-kpi-val', workingN > 0 && 'is-ok')}>{workingN}</strong>
        </div>
        <div className="console-kpi">
          <span className="console-kpi-label">{t('console.kpi.waiting')}</span>
          <strong className={cx('console-kpi-val', waitingN > 0 && 'is-warn')}>{waitingN}</strong>
        </div>
        <div className="console-kpi">
          <span className="console-kpi-label">{t('console.kpi.devices')}</span>
          <strong className="console-kpi-val">{online}/{devices.length}</strong>
        </div>
        <button
          type="button"
          className="console-kpi console-kpi-link"
          onClick={() => go('settings', 'tokens')}
          title={t('settings.tokens.cmd.openSub')}
        >
          <span className="console-kpi-label">{t('settings.tokens.kpi.today')}</span>
          <strong className="console-kpi-val">{formatTokenCount(todayTokens)}</strong>
          <span className="console-kpi-sub">
            {liveTodayTokens && todayTokens > 0
              ? `${t('settings.tokens.short.system')} ${formatTokenCount(liveTodayTokens.system)} · ${t('settings.tokens.short.work')} ${formatTokenCount(liveTodayTokens.work)}`
              : t('settings.sec.tokens')}
          </span>
        </button>
      </div>
      <Button variant="danger" size="sm" icon={OctagonX} onClick={onStopAll} disabled={!activeN} title={activeN ? undefined : t('console.stopAll.none')}>{t('console.stopAll')}</Button>
    </section>
  )
}

/* ---------------- agents ---------------- */
export function AgentRow({ agent: a, project, selected, onOpen, go }: { agent: Agent; project?: ProjectView; selected: boolean; onOpen: () => void; go: PageProps['go'] }) {
  const { devices, stopAgent } = useStore()
  const t = useT()
  const dev = devices.find((d) => d.id === (project?.deviceId ?? a.deviceId))
  const displayName = project ? t('projects.console.keeperTitle', { name: project.name }) : a.name
  const roleLabel = project ? t('projects.sidebar.keeper') : a.role
  const shortDev = project
    ? (project.deviceName ?? dev?.name ?? project.deviceId)
    : (dev?.name ?? t('console.agent.server'))
  const doing = a.doing?.trim()
  return (
    <li className={cx('console-row', selected && 'is-sel')} data-state={a.state}>
      <button className="console-row-main" onClick={onOpen} aria-label={t('console.agent.open', { name: displayName })} aria-expanded={selected}>
        <AgentTile agent={a} size="sm" />
        <span className="console-row-body">
          <span className="console-row-top">
            <b className="clamp-1">{displayName}</b>
            <StatusLabel state={a.state} />
          </span>
          {doing ? (
            <span className="console-doing clamp-1">{doing}</span>
          ) : (
            <span className="console-meta clamp-1">{roleLabel} · {shortDev}</span>
          )}
          {doing && <span className="console-meta clamp-1">{shortDev}</span>}
        </span>
      </button>
      <div className="console-row-actions">
        {canStop(a) && (
          <button
            type="button"
            className="btn btn-sm console-stop-btn"
            aria-label={t('console.agent.stop', { name: displayName })}
            title={t('console.agent.stop', { name: displayName })}
            onClick={() => stopAgent(a.id)}
          >
            <Square size={9} fill="currentColor" strokeWidth={0} aria-hidden />
            <span>{t('console.stopAction')}</span>
          </button>
        )}
        <Button variant="ghost" size="sm" icon={MessageCircle} onClick={() => go('chat', project?.botSessionId || a.id)}>{t('console.agent.chat')}</Button>
      </div>
    </li>
  )
}

/** Tool names of one tier as plain text; only the "never" tier keeps a semantic colour. */
function ToolNames({ tier, names }: { tier: Tier; names: string[] }) {
  return <span className={cx('console-tools', tier === 'never' && 'console-tools-never')}>{names.map((n, i) => <span key={n}>{i > 0 && <span className="console-sep" aria-hidden> · </span>}<code>{n}</code></span>)}</span>
}

const TIERS: Tier[] = ['read', 'act', 'control', 'never']

export function AgentDetail({ agent: a, project, tokensToday, onClose, go, onPause, panel }: { agent: Agent; project?: ProjectView; tokensToday?: number; onClose: () => void; go: PageProps['go']; onPause: () => void; panel: boolean }) {
  const { devices } = useStore()
  const live = useLiveMode()
  const t = useT(); const lang = useLang()
  const dev = devices.find((d) => d.id === (project?.deviceId ?? a.deviceId))
  const displayName = project ? t('projects.console.keeperTitle', { name: project.name }) : a.name
  const roleLabel = project ? t('projects.sidebar.keeper') : a.role
  const docScopeLabel = project?.docPath ? `${projectDirOf(project.docPath) || project.docPath}/**` : t('projects.console.docUnboundScope')
  const readScope = project ? docScopeLabel : a.docScope.read
  const writeScope = project ? docScopeLabel : a.docScope.write
  const steps = live ? [] : (activity(lang)[a.id] ?? []).slice(0, 5)
  const counts = dev ? TIERS.map((k) => ({ k, n: dev.tools.filter((x) => x.tier === k).length })).filter((x) => x.n) : []
  const isolationText = project
    ? t('projects.console.isolationMeta', { device: project.deviceName ?? dev?.name ?? project.deviceId, root: project.rootPath })
    : null
  const body = (
    <div className="stack gap-5 console-detail">
      <div className="row gap-3"><AgentTile agent={a} size="lg" /><div className="grow stack"><b>{displayName}</b><span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{roleLabel}</span></div><StatusLabel state={a.state} /></div>
      {a.doing && <p>{a.doing}</p>}
      <section className="stack gap-2"><div className="eyebrow">{t('console.detail.runtime')}</div>
        <dl className="console-dl">
          <dt>{t('console.detail.model')}</dt><dd><code>{a.model}</code></dd>
          <dt>{t('console.detail.tokensToday')}</dt><dd>{t('console.agent.tokens', { n: fmtTokens(tokensToday ?? a.tokensToday) })}</dd>
        </dl>
        {isolationText && <p className="muted" style={{ fontSize: 'var(--fs-xs)', margin: 0 }}>{isolationText}</p>}
      </section>
      <section className="stack gap-2"><div className="eyebrow">{t('console.detail.scope')}</div>
        <dl className="console-dl"><dt>{t('console.detail.read')}</dt><dd><code>{readScope}</code></dd><dt>{t('console.detail.write')}</dt><dd><code>{writeScope}</code></dd></dl>
      </section>
      <section className="stack gap-2"><div className="eyebrow">{t('console.detail.perm')}</div>
        {project && (
          <p className="muted" style={{ fontSize: 'var(--fs-sm)', margin: 0 }}>
            {t('projects.console.boundDeviceScope', { device: project.deviceName ?? dev?.name ?? project.deviceId, root: project.rootPath })}
          </p>
        )}
        {dev ? (<>
          <div className="row gap-2"><DeviceTile platform={dev.platform} size="sm" /><span>{dev.name}</span></div>
          <p className="console-counts">{counts.map((c, i) => <span key={c.k} className={cx(c.k === 'never' && 'console-tools-never')}>{i > 0 && <span className="console-sep" aria-hidden> · </span>}{t(`console.tier.${c.k}`)} {c.n}</span>)}</p>
        </>) : <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('console.detail.noDevice')}</p>}
        <div><Button variant="ghost" size="sm" onClick={() => go('settings', 'devices')}>{t('console.manage')}</Button></div>
      </section>
      <section className="stack gap-2"><div className="eyebrow">{t('console.detail.recent')}</div>
        {steps.length ? <ol className="console-steps">{steps.map(([m, text], i) => <li key={i}><span>{text}</span><span className="faint">{relTime(localIso(new Date(NOW.getTime() - m * 60000)), lang)}</span></li>)}</ol>
          : <p className="muted">{t('console.detail.noRecent')}</p>}
      </section>
      <div className="row gap-2 wrap">
        <Button icon={Square} disabled={!canStop(a)} onClick={onPause} title={canStop(a) ? t('console.detail.pauseHint') : undefined}>{t('console.detail.pause')}</Button>
        <Button variant="ghost" icon={MessageCircle} onClick={() => go('chat', project?.botSessionId || a.id)}>{t('console.agent.chat')}</Button>
      </div>
    </div>
  )
  if (!panel) return body
  return (<>
    <div className="panel-head"><b className="clamp-1">{displayName}</b><IconButton icon={X} label={t('common.close')} onClick={onClose} /></div>
    <div className="panel-body">{body}</div>
  </>)
}

/* ---------------- devices ---------------- */
export function DeviceRow({ device: d, go }: { device: Device; go: PageProps['go'] }) {
  const t = useT(); const lang = useLang()
  const [open, setOpen] = useState(false)
  const hint = d.state === 'intermittent' ? t(d.platform === 'ios' ? 'console.dev.hint.ios' : 'console.dev.hint.inter') : d.state === 'offline' ? t('console.dev.hint.offline') : null
  return (
    <li className={cx('console-row console-row-dev', open && 'is-open')}>
      <button className="console-row-main" aria-expanded={open} onClick={() => setOpen(!open)}>
        <DeviceTile platform={d.platform} size="sm" />
        <span className="console-row-body">
          <span className="console-row-top"><b className="clamp-1">{d.name}</b><StatusLabel kind="device" state={d.state} /></span>
          <span className="console-meta">
            <span>{t(`console.platform.${d.platform}`)}</span>
            {d.active && <span className="console-inuse"><Check size={13} strokeWidth={2.5} aria-hidden />{t('console.dev.inUse')}</span>}
            {d.battery !== undefined && <span className="row gap-1"><Battery size={14} aria-hidden />{t('console.dev.battery', { n: Math.round(d.battery * 100) })}</span>}
            {d.state !== 'online' && d.lastSeen && <span>{t('console.dev.lastSeen', { time: relTime(d.lastSeen, lang) })}</span>}
          </span>
          {hint && <span className="console-hint"><Info size={14} aria-hidden /><span>{hint}</span></span>}
        </span>
        <ChevronDown size={18} className={cx('console-chev', open && 'console-chev-open')} aria-hidden />
      </button>
      {open && (
        <div className="console-dev-body">
          {TIERS.map((k) => {
            const tools = d.tools.filter((x) => x.tier === k)
            return (
              <div key={k} className="console-tier">
                <div className="row gap-2 wrap"><b>{t(`console.tier.${k}`)}</b><span className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t(`console.tier.${k}.desc`)}</span></div>
                {tools.length ? <ToolNames tier={k} names={tools.map((x) => x.name)} /> : <span className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t('common.none')}</span>}
              </div>
            )
          })}
          <div><Button variant="ghost" size="sm" onClick={() => go('settings', 'devices')}>{t('console.manage')}</Button></div>
        </div>
      )}
    </li>
  )
}

/* ---------------- tasks ---------------- */
type TState = TaskState | 'manual'
const GROUPS: { id: string; states: TState[] }[] = [
  { id: 'running', states: ['running'] },
  { id: 'waiting', states: ['waiting_user', 'waiting_device', 'review', 'failed', 'manual', 'paused'] },
  { id: 'queued', states: ['queued'] },
  { id: 'done', states: ['done', 'cancelled'] },
]
const stateDot: Record<TState, 'working' | 'warn' | 'danger' | 'ok' | 'offline'> = { running: 'working', paused: 'offline', waiting_user: 'warn', waiting_device: 'warn', review: 'warn', failed: 'danger', manual: 'offline', queued: 'offline', done: 'ok', cancelled: 'offline' }

function TaskBoard({ tasks, go, live, onRetry, onReassign, onManual }: { tasks: BTask[]; go: PageProps['go']; live: boolean; onRetry: (t: BTask) => void; onReassign: (t: BTask) => void; onManual: (t: BTask) => void }) {
  const t = useT()
  if (!tasks.length) return <EmptyState icon={ListChecks} title={t('console.task.empty.title')} body={t('console.task.empty.body')} action={<Button onClick={() => go('chat')}>{t('console.task.empty.cta')}</Button>} />
  return (
    <div className="stack gap-6">
      {GROUPS.map((g) => {
        const items = tasks.filter((x) => g.states.includes(x.state))
        if (!items.length) return null
        return (
          <section key={g.id} aria-label={t(`console.group.${g.id}`)}>
            <SectionHeader title={t(`console.group.${g.id}`)} sub={items.length} />
            <ul className="console-list">{items.map((x) => <TaskRow key={x.id} task={x} live={live} onRetry={onRetry} onReassign={onReassign} onManual={onManual} />)}</ul>
          </section>
        )
      })}
    </div>
  )
}

function TaskRow({ task: x, live, onRetry, onReassign, onManual }: { task: BTask; live: boolean; onRetry: (t: BTask) => void; onReassign: (t: BTask) => void; onManual: (t: BTask) => void }) {
  const { agents, devices } = useStore()
  const t = useT(); const lang = useLang()
  const [open, setOpen] = useState(false)
  const agent = agents.find((a) => a.id === x.agentId)
  const dev = devices.find((d) => d.id === x.deviceId)
  const future = new Date(x.startedAt).getTime() > (live ? Date.now() : NOW.getTime())
  return (
    <li className={cx('console-task', x.state === 'failed' && 'console-task-failed')}>
      <article className="stack gap-2" aria-label={x.title}>
        <div className="console-row-top"><h3 className="grow console-task-title">{x.title}</h3><span className="console-state"><Dot state={stateDot[x.state]} />{t(`console.taskstate.${x.state}`)}</span></div>
        <div className="console-meta">
          {agent && <span>{agent.name}</span>}
          <span>{dev ? dev.name : t('console.agent.server')}</span>
          <span className="faint">{t(future ? 'console.task.scheduled' : 'console.task.started', { time: relTime(x.startedAt, lang) })}</span>
        </div>
        {x.progress !== undefined && x.state !== 'done' && (
          <div className="row gap-3"><div className="grow"><Progress value={x.progress} /></div><span className="muted num" style={{ fontSize: 'var(--fs-sm)' }}>{Math.round(x.progress * 100)}%</span></div>
        )}
        {x.result && <p className={cx(x.state === 'failed' ? 'console-fail' : 'muted')} role={x.state === 'failed' ? 'alert' : undefined}>{x.result}</p>}
        {x.state === 'manual' && <p className="muted">{t('console.task.manualNote')}</p>}
        {x.doneWhen.length > 0 && (
          <div>
            <button className="console-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{t('console.task.criteria', { n: x.doneWhen.length })}<ChevronDown size={14} className={cx('console-chev', open && 'console-chev-open')} aria-hidden /></button>
            {open && <ul className="console-criteria">{x.doneWhen.map((c, i) => <li key={i}>{x.state === 'done' ? <Check size={14} aria-hidden /> : <Circle size={14} aria-hidden />}<span>{c}</span></li>)}</ul>}
          </div>
        )}
        {!live && x.state === 'failed' && (
          <div className="row gap-2 wrap" role="group" aria-label={t('console.task.failedOptions')}>
            <Button size="sm" onClick={() => onRetry(x)}>{t('common.retry')}</Button>
            <Button size="sm" variant="ghost" onClick={() => onReassign(x)}>{t('console.task.reassign')}</Button>
            <Button size="sm" variant="ghost" onClick={() => onManual(x)}>{t('console.task.manual')}</Button>
          </div>
        )}
        {!live && x.state === 'paused' && <div><Button size="sm" onClick={() => onRetry(x)}>{t('console.task.resume')}</Button></div>}
      </article>
    </li>
  )
}

export function ReassignList({ currentId, projectBotIds, onPick }: { currentId?: string; projectBotIds?: ReadonlySet<string>; onPick: (a: Agent) => void }) {
  const { agents } = useStore()
  const t = useT()
  const list = agents.filter((a) => a.id !== currentId && a.state !== 'offline' && !isBuiltinWorkerBot(a) && !isProjectBotAgent(a, projectBotIds))
  return (
    <div className="stack gap-3">
      <p className="muted">{t('console.task.reassignHint')}</p>
      <div className="list console-pick">
        {list.map((a) => (
          <button key={a.id} className="list-row" onClick={() => onPick(a)}>
            <AgentTile agent={a} /><span className="grow"><b>{a.name}</b><span className="sub">{a.role}</span></span><StatusLabel state={a.state} />
          </button>
        ))}
      </div>
    </div>
  )
}
