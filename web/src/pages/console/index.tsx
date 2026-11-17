/**
 * 控制台 (Console) — the single question this screen answers:
 * 「我的 Agent 和设备现在都怎么样？出事了能立刻刹车吗？」
 *
 * Top: one-line summary + the (only) emergency brake "全部停止" with a consequence-stating confirm.
 * Below: Agent / Devices / Tasks views. Permissions are shown read-only here — editing belongs to Settings.
 */
import { useEffect, useMemo, useState } from 'react'
import { Battery, Check, ChevronDown, Circle, MessageCircle, OctagonX, Square, Info, ListChecks, Server, X } from 'lucide-react'
import './console.css'
import type { PageProps } from '../../App'
import type { Agent, Device, Task, TaskState, Tier } from '../../data/types'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { NOW, localIso } from '../../data/mock'
import { fmtTokens, relTime } from '../../lib/format'
import { useBreakpoint } from '../../lib/router'
import { AgentTile, Button, Card, ConfirmDialog, DeviceTile, Dot, EmptyState, IconButton, Overlay, Pill, Progress, SectionHeader, Segmented, Skeleton, StatusLabel, cx } from '../../ui'
import { activity, extraTasks } from './data'

type View = 'agents' | 'devices' | 'tasks'
const VIEWS: View[] = ['agents', 'devices', 'tasks']
type Ov = { state?: TaskState | 'manual'; agentId?: string }
type BTask = Omit<Task, 'state'> & { state: TaskState | 'manual' }
const isActive = (a: Agent) => a.state === 'working' || a.state === 'waiting_user' || a.state === 'blocked'
const canStop = (a: Agent) => a.state === 'working' || a.state === 'waiting_user'

function useLoading(ms = 320) {
  const [l, setL] = useState(true)
  useEffect(() => { const id = window.setTimeout(() => setL(false), ms); return () => window.clearTimeout(id) }, [ms])
  return l
}

export default function Page({ param, go }: PageProps) {
  const { agents, devices, tasks, lang, stopAll, stopAgent, toast } = useStore()
  const t = useT()
  const bp = useBreakpoint()
  const loading = useLoading()
  const view: View = (VIEWS as string[]).includes(param ?? '') ? (param as View) : 'agents'
  const [sel, setSel] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [ov, setOv] = useState<Record<string, Ov>>({})
  const [reassign, setReassign] = useState<string | null>(null)

  const allTasks = useMemo(() => [...tasks, ...extraTasks(lang)].map((x) => ({ ...x, ...(ov[x.id] ?? {}) } as Task & { state: TaskState | 'manual' })), [tasks, lang, ov])
  const selAgent = agents.find((a) => a.id === sel)
  const desktop = bp === 'desktop'
  const activeN = agents.filter(isActive).length

  useEffect(() => {
    if (!sel || !desktop) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setSel(null) }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [sel, desktop])

  const patchTask = (id: string, next: Ov, msg: string) => {
    const prev = ov[id]
    setOv((o) => ({ ...o, [id]: { ...o[id], ...next } }))
    toast(msg, { undo: () => setOv((o) => { const n = { ...o }; if (prev) n[id] = prev; else delete n[id]; return n }) })
  }
  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? ''

  const detail = selAgent && (
    <AgentDetail agent={selAgent} onClose={() => setSel(null)} go={go} onPause={() => stopAgent(selAgent.id)} panel={desktop} />
  )

  return (
    <div className="split console-split">
      <div className="split-list">
        <div className="page">
          <Summary onStopAll={() => setConfirm(true)} activeN={activeN} />
          <Segmented<View> label={t('console.views')} value={view} onChange={(v) => go('console', v)}
            options={[{ value: 'agents', label: t('console.view.agents') }, { value: 'devices', label: t('console.view.devices') }, { value: 'tasks', label: t('console.view.tasks') }]} />
          {loading ? <SkeletonGrid /> : view === 'agents' ? (
            <div className={cx('console-grid', desktop && selAgent && 'console-grid-narrow')}>
              {agents.map((a) => <AgentCard key={a.id} agent={a} selected={a.id === sel} onOpen={() => setSel(a.id)} go={go} />)}
            </div>
          ) : view === 'devices' ? (
            devices.length ? <div className="console-grid console-grid-top">{devices.map((d) => <DeviceCard key={d.id} device={d} go={go} />)}</div>
              : <EmptyState icon={Server} title={t('console.dev.empty.title')} body={t('console.dev.empty.body')} />
          ) : (
            <TaskBoard tasks={allTasks} go={go}
              onRetry={(x) => patchTask(x.id, { state: 'queued' }, t('console.task.retried', { name: nameOf(x.agentId) }))}
              onReassign={(x) => setReassign(x.id)}
              onManual={(x) => patchTask(x.id, { state: 'manual' }, t('console.task.manualDone'))} />
          )}
        </div>
      </div>
      {desktop && detail && <aside className="split-detail panel" aria-label={t('console.detail.label')}>{detail}</aside>}
      {!desktop && selAgent && (
        <Overlay open onClose={() => setSel(null)} title={selAgent.name}>{detail}</Overlay>
      )}
      <ConfirmDialog open={confirm} danger title={t('console.stopAll.title')} body={t('console.stopAll.body', { n: activeN })}
        confirmLabel={t('console.stopAll')} onClose={() => setConfirm(false)} onConfirm={stopAll} />
      {reassign && (
        <Overlay open onClose={() => setReassign(null)} title={t('console.task.reassign')}>
          <ReassignList currentId={allTasks.find((x) => x.id === reassign)?.agentId} onPick={(a) => { patchTask(reassign, { agentId: a.id, state: 'queued' }, t('console.task.reassigned', { name: a.name })); setReassign(null) }} />
        </Overlay>
      )}
    </div>
  )
}

function SkeletonGrid() {
  return <div className="console-grid" aria-hidden>{[0, 1, 2, 3].map((i) => <Card key={i}><div className="stack gap-3"><div className="row gap-3"><Skeleton w={36} h={36} /><div className="grow stack gap-2"><Skeleton w="45%" /><Skeleton w="70%" h={12} /></div></div><Skeleton h={12} /><Skeleton w="60%" h={12} /></div></Card>)}</div>
}

/* ---------------- summary + emergency brake ---------------- */
function Summary({ onStopAll, activeN }: { onStopAll: () => void; activeN: number }) {
  const { agents, devices } = useStore()
  const t = useT()
  const n = (f: (a: Agent) => boolean) => agents.filter(f).length
  const tokens = agents.reduce((s, a) => s + a.tokensToday, 0)
  const online = devices.filter((d) => d.state !== 'offline').length
  const stats = [
    { s: 'working' as const, n: n((a) => a.state === 'working') },
    { s: 'waiting_user' as const, n: n((a) => a.state === 'waiting_user' || a.state === 'blocked') },
    { s: 'idle' as const, n: n((a) => a.state === 'idle') },
    { s: 'offline' as const, n: n((a) => a.state === 'offline') },
  ]
  return (
    <Card as="section" className="console-sum" aria-label={t('console.sum.label')}>
      <div className="console-sum-stats">
        {stats.map((x) => <span key={x.s} className="console-stat"><Dot state={x.s} /><b>{x.n}</b>{t(`status.agent.${x.s}`)}</span>)}
        <span className="console-stat console-stat-sep">{t('shell.devices', { n: online, m: devices.length })}</span>
        <span className="console-stat">{t('console.sum.tokens', { n: fmtTokens(tokens) })}</span>
      </div>
      <Button variant="danger" icon={OctagonX} onClick={onStopAll} disabled={!activeN} title={activeN ? undefined : t('console.stopAll.none')}>{t('console.stopAll')}</Button>
    </Card>
  )
}

/* ---------------- agents ---------------- */
function AgentCard({ agent: a, selected, onOpen, go }: { agent: Agent; selected: boolean; onOpen: () => void; go: PageProps['go'] }) {
  const { devices, stopAgent } = useStore()
  const t = useT()
  const dev = devices.find((d) => d.id === a.deviceId)
  return (
    <Card as="article" pad={false} className={cx('console-agent', selected && 'console-agent-sel')} data-state={a.state}>
      <button className="console-agent-main" onClick={onOpen} aria-label={t('console.agent.open', { name: a.name })} aria-expanded={selected}>
        <span className="row gap-3" style={{ alignItems: 'flex-start' }}>
          <AgentTile agent={a} />
          <span className="grow stack"><b className="clamp-1">{a.name}</b><span className="faint clamp-1" style={{ fontSize: 'var(--fs-sm)' }}>{a.role}</span></span>
          <StatusLabel state={a.state} />
        </span>
        <span className="console-doing clamp-1">{a.doing ?? t('console.agent.noTask')}</span>
        <span className="console-meta">
          <span>{dev ? t('console.agent.onDevice', { name: dev.name }) : t('console.agent.server')}</span>
          <span>{t('console.agent.tokens', { n: fmtTokens(a.tokensToday) })}</span>
          <span className="console-model">{a.model}</span>
        </span>
      </button>
      <div className="console-agent-actions">
        <IconButton icon={Square} label={t('console.agent.stop', { name: a.name })} disabled={!canStop(a)} onClick={() => stopAgent(a.id)} />
        <Button variant="ghost" size="sm" icon={MessageCircle} onClick={() => go('chat', a.id)}>{t('console.agent.chat')}</Button>
      </div>
    </Card>
  )
}

const TIERS: Tier[] = ['read', 'act', 'control', 'never']

function AgentDetail({ agent: a, onClose, go, onPause, panel }: { agent: Agent; onClose: () => void; go: PageProps['go']; onPause: () => void; panel: boolean }) {
  const { devices } = useStore()
  const t = useT(); const lang = useLang()
  const dev = devices.find((d) => d.id === a.deviceId)
  const steps = (activity(lang)[a.id] ?? []).slice(0, 5)
  const counts = dev ? TIERS.map((k) => ({ k, n: dev.tools.filter((x) => x.tier === k).length })).filter((x) => x.n) : []
  const body = (
    <div className="stack gap-5 console-detail">
      <div className="row gap-3"><AgentTile agent={a} size="lg" /><div className="grow stack"><b>{a.name}</b><span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{a.role}</span></div><StatusLabel state={a.state} /></div>
      {a.doing && <p>{a.doing}</p>}
      <section className="stack gap-2"><div className="eyebrow">{t('console.detail.scope')}</div>
        <dl className="console-dl"><dt>{t('console.detail.read')}</dt><dd><code>{a.docScope.read}</code></dd><dt>{t('console.detail.write')}</dt><dd><code>{a.docScope.write}</code></dd></dl>
      </section>
      <section className="stack gap-2"><div className="eyebrow">{t('console.detail.perm')}</div>
        {dev ? (<>
          <div className="row gap-2"><DeviceTile platform={dev.platform} size="sm" /><span>{dev.name}</span></div>
          <div className="row gap-2 wrap">{counts.map((c) => <span key={c.k} className={cx('console-tool', `console-tool-${c.k}`)}>{t(`console.tier.${c.k}`)} · {c.n}</span>)}</div>
        </>) : <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('console.detail.noDevice')}</p>}
        <div><Button variant="ghost" size="sm" onClick={() => go('settings', 'devices')}>{t('console.manage')}</Button></div>
      </section>
      <section className="stack gap-2"><div className="eyebrow">{t('console.detail.recent')}</div>
        {steps.length ? <ol className="console-steps">{steps.map(([m, text], i) => <li key={i}><span>{text}</span><span className="faint">{relTime(localIso(new Date(NOW.getTime() - m * 60000)), lang)}</span></li>)}</ol>
          : <p className="muted">{t('console.detail.noRecent')}</p>}
      </section>
      <div className="row gap-2 wrap">
        <Button icon={Square} disabled={!canStop(a)} onClick={onPause} title={canStop(a) ? t('console.detail.pauseHint') : undefined}>{t('console.detail.pause')}</Button>
        <Button variant="ghost" icon={MessageCircle} onClick={() => go('chat', a.id)}>{t('console.agent.chat')}</Button>
      </div>
    </div>
  )
  if (!panel) return body
  return (<>
    <div className="panel-head"><b className="clamp-1">{a.name}</b><IconButton icon={X} label={t('common.close')} onClick={onClose} /></div>
    <div className="panel-body">{body}</div>
  </>)
}

/* ---------------- devices ---------------- */
function DeviceCard({ device: d, go }: { device: Device; go: PageProps['go'] }) {
  const t = useT(); const lang = useLang()
  const [open, setOpen] = useState(false)
  const hint = d.state === 'intermittent' ? t(d.platform === 'ios' ? 'console.dev.hint.ios' : 'console.dev.hint.inter') : d.state === 'offline' ? t('console.dev.hint.offline') : null
  return (
    <Card as="article" pad={false} className="console-dev">
      <button className="console-dev-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <DeviceTile platform={d.platform} size="lg" />
        <span className="grow stack gap-1">
          <span className="row gap-2 wrap"><b>{d.name}</b>{d.active && <span className="console-pill-ok"><Check size={12} strokeWidth={2.5} aria-hidden />{t('console.dev.inUse')}</span>}</span>
          <span className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t(`console.platform.${d.platform}`)}</span>
          <span className="row gap-3 wrap" style={{ fontSize: 'var(--fs-sm)' }}>
            <StatusLabel kind="device" state={d.state} />
            {d.battery !== undefined && <span className="row gap-1 muted"><Battery size={14} aria-hidden />{t('console.dev.battery', { n: Math.round(d.battery * 100) })}</span>}
            <span className="muted">{t('console.dev.lastSeen', { time: relTime(d.lastSeen, lang) })}</span>
          </span>
        </span>
        <ChevronDown size={18} className={cx('console-chev', open && 'console-chev-open')} aria-hidden />
      </button>
      {hint && <p className="console-hint"><Info size={14} aria-hidden /><span>{hint}</span></p>}
      {open && (
        <div className="console-dev-body">
          {TIERS.map((k) => {
            const tools = d.tools.filter((x) => x.tier === k)
            return (
              <div key={k} className="console-tier">
                <div className="row gap-2 wrap"><b>{t(`console.tier.${k}`)}</b><span className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t(`console.tier.${k}.desc`)}</span></div>
                <div className="row gap-2 wrap">{tools.length ? tools.map((x) => <span key={x.name} className={cx('console-tool', `console-tool-${k}`)}>{x.name}</span>) : <span className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t('common.none')}</span>}</div>
              </div>
            )
          })}
          <div><Button variant="ghost" size="sm" onClick={() => go('settings', 'devices')}>{t('console.manage')}</Button></div>
        </div>
      )}
    </Card>
  )
}

/* ---------------- tasks ---------------- */
type TState = TaskState | 'manual'
const GROUPS: { id: string; states: TState[] }[] = [
  { id: 'running', states: ['running'] },
  { id: 'waiting', states: ['waiting_user', 'waiting_device', 'review', 'failed', 'manual'] },
  { id: 'queued', states: ['queued'] },
  { id: 'done', states: ['done', 'cancelled'] },
]
const stateTone: Record<TState, 'info' | 'warn' | 'danger' | undefined> = { running: 'info', waiting_user: 'warn', waiting_device: 'warn', review: 'warn', failed: 'danger', manual: undefined, queued: undefined, done: undefined, cancelled: undefined }

function TaskBoard({ tasks, go, onRetry, onReassign, onManual }: { tasks: BTask[]; go: PageProps['go']; onRetry: (t: BTask) => void; onReassign: (t: BTask) => void; onManual: (t: BTask) => void }) {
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
            <div className="stack gap-3">{items.map((x) => <TaskCard key={x.id} task={x} onRetry={onRetry} onReassign={onReassign} onManual={onManual} />)}</div>
          </section>
        )
      })}
    </div>
  )
}

function TaskCard({ task: x, onRetry, onReassign, onManual }: { task: BTask; onRetry: (t: BTask) => void; onReassign: (t: BTask) => void; onManual: (t: BTask) => void }) {
  const { agents, devices } = useStore()
  const t = useT(); const lang = useLang()
  const [open, setOpen] = useState(false)
  const agent = agents.find((a) => a.id === x.agentId)
  const dev = devices.find((d) => d.id === x.deviceId)
  const future = new Date(x.startedAt).getTime() > NOW.getTime()
  return (
    <Card as="article" className={cx('console-task', x.state === 'failed' && 'console-task-failed')}>
      <div className="stack gap-3">
        <div className="row gap-2 wrap" style={{ alignItems: 'flex-start' }}><h3 className="grow" style={{ fontSize: 'var(--fs-lg)' }}>{x.title}</h3>{x.state === 'done' ? <span className="console-pill-ok"><Check size={12} strokeWidth={2.5} aria-hidden />{t(`console.taskstate.${x.state}`)}</span> : <Pill tone={stateTone[x.state]}>{t(`console.taskstate.${x.state}`)}</Pill>}</div>
        <div className="row gap-3 wrap console-task-meta">
          {agent && <span className="row gap-2"><AgentTile agent={agent} size="sm" />{agent.name}</span>}
          <span className="row gap-2">{dev ? <><DeviceTile platform={dev.platform} size="sm" />{dev.name}</> : t('console.agent.server')}</span>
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
        {x.state === 'failed' && (
          <div className="row gap-2 wrap" role="group" aria-label={t('console.task.failedOptions')}>
            <Button size="sm" onClick={() => onRetry(x)}>{t('common.retry')}</Button>
            <Button size="sm" onClick={() => onReassign(x)}>{t('console.task.reassign')}</Button>
            <Button size="sm" variant="ghost" onClick={() => onManual(x)}>{t('console.task.manual')}</Button>
          </div>
        )}
      </div>
    </Card>
  )
}

function ReassignList({ currentId, onPick }: { currentId?: string; onPick: (a: Agent) => void }) {
  const { agents } = useStore()
  const t = useT()
  const list = agents.filter((a) => a.id !== currentId && a.state !== 'offline')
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
