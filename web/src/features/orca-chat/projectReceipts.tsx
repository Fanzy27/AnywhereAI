/**
 * Project Transcript Context & Receipt Renderers (Feature 20):
 *  - `anywhere_dispatch`: 2-hop collapsible receipt in Anywhere ("已转交项目管家 <Name>" -> child sessions)
 *  - `anywhere_send`: 1-hop receipt in Anywhere ("已复用" / "已新开" + owning project + live state + "查看会话 →" / "去批准 →")
 *  - `bot_route`: 1-line routing receipt in Project Bot ("已复用" / "已新开" + live state + "查看会话 →" / "去批准 →")
 * Strictly follows DESIGN.md §5.1: border-left: 2px solid only, transparent background, zero boxed card walls.
 */
import { createContext, memo, useContext, useMemo, useState } from 'react'
import { AlertCircle, Check, ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import type { Agent, Device, ProjectView, Session } from '../../data/types'
import type { PageProps } from '../../App'
import { type ToolNode } from '../../lib/agentEvents'
import type { Acceptance } from '../../lib/api/extraction'
import { isPathWithinRoot, pickDeepestProject, tryNormalizeProjectPath } from '../../lib/api/projects'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { cx } from '../../ui'
import { sessionTitle } from '../chat/sessionTitle'
import { extractAcceptanceRef } from '../chat/wikilinks'
import {
  canonicalAnywhereToolName,
  parseProjectToolReceipt,
  type ParsedProjectToolReceipt,
} from './projectReceiptParser'

export { canonicalAnywhereToolName, parseProjectToolReceipt, type ParsedProjectToolReceipt }

export interface ProjectTranscriptEnv {
  projects: readonly ProjectView[]
  sessions: readonly Session[]
  agents: readonly Agent[]
  devices: readonly Device[]
  acceptances?: readonly Acceptance[]
  draftingAcceptances?: readonly Acceptance[]
  completedAcceptances?: readonly Acceptance[]
  inboxLoading?: boolean
  botProject?: ProjectView
  ownerProject?: ProjectView
  isAnywhereSession?: boolean
  go?: PageProps['go']
  onOpenAcceptance?: (acceptanceId?: string) => void
  onAcceptancesChanged?: () => Promise<void> | void
  onRequestReworkAcceptance?: (acceptance: Acceptance) => void
  onOpenDoc?: (docPath: string) => void
}

export const ProjectTranscriptContext = createContext<ProjectTranscriptEnv | null>(null)

function findAgent(
  env: ProjectTranscriptEnv | null,
  agentId?: string,
  rawRef?: string,
  deviceIdHint?: string,
): Agent | undefined {
  const agents = env?.agents
  if (!agents?.length) return undefined
  const matchRef = (a: Agent, ref: string) => a.id === ref || a.id.endsWith(':' + ref) || a.name === ref
  if (agentId) {
    const exact = agents.find((a) => a.id === agentId)
    if (exact) return exact
    if (deviceIdHint) {
      const scoped = agents.find((a) => a.deviceId === deviceIdHint && a.id.endsWith(':' + agentId))
      if (scoped) return scoped
    }
    const matches = agents.filter((a) => a.id.endsWith(':' + agentId))
    return matches.length === 1 ? matches[0] : undefined
  }
  if (rawRef) {
    const exact = agents.find((a) => a.id === rawRef)
    if (exact) return exact
    if (deviceIdHint) {
      const scoped = agents.find((a) => a.deviceId === deviceIdHint && matchRef(a, rawRef))
      if (scoped) return scoped
    }
    const matches = agents.filter((a) => matchRef(a, rawRef))
    return matches.length === 1 ? matches[0] : undefined
  }
  return undefined
}

function resolveAgentLabel(
  env: ProjectTranscriptEnv | null,
  agentId?: string,
  rawRef?: string,
  deviceIdHint?: string,
): { agentName: string; deviceName?: string } {
  const hit = findAgent(env, agentId, rawRef, deviceIdHint)
  const devId = hit?.deviceId ?? deviceIdHint
  const dev = devId ? env?.devices.find((d) => d.id === devId) : undefined
  return {
    agentName: hit?.name ?? rawRef ?? agentId ?? 'Agent',
    deviceName: hit?.deviceName ?? dev?.name,
  }
}

export function hasErrorReceiptOutput(n: ToolNode): boolean {
  if (n.status === 'failed') return true
  if (!n.output) return false
  const trimmed = n.output.trim()
  if (trimmed.startsWith('E_') || trimmed.startsWith('Error:')) return true
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as { ok?: unknown; error?: unknown }
      return obj.ok === false || typeof obj.error === 'string' || (Boolean(obj.error) && typeof obj.error === 'object')
    } catch {
      return false
    }
  }
  return false
}

const BotRouteReceiptRow = memo(function BotRouteReceiptRow({
  n,
  parsed,
  env,
  onOpenWorkSession,
  onOpenAcceptance,
}: {
  n: ToolNode
  parsed: Extract<ParsedProjectToolReceipt, { kind: 'bot_route' | 'anywhere_send' }>
  env: ProjectTranscriptEnv | null
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
}) {
  const t = useT()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const validSessionId = parsed.sessionId && parsed.sessionId !== 'new' ? parsed.sessionId : undefined
  const acceptanceRef = useMemo(
    () => extractAcceptanceRef(n.rawTool || n.name, n.input, n.output),
    [n.rawTool, n.name, n.input, n.output],
  )
  const targetSession = validSessionId ? env?.sessions.find((s) => s.id === validSessionId) : undefined
  const hintDeviceId = parsed.deviceId ?? (parsed.kind === 'bot_route' ? env?.botProject?.deviceId : undefined)
  const targetProject = useMemo(() => {
    if (parsed.kind !== 'anywhere_send' || !env?.projects.length) return undefined
    const targetAgent = findAgent(env, targetSession?.agentId, parsed.agentRef, parsed.deviceId)
    const agentRefForPrefix = targetSession?.agentId ?? parsed.agentRef
    const prefixDeviceId = !parsed.deviceId && !targetAgent?.deviceId && agentRefForPrefix?.includes(':')
      ? agentRefForPrefix.slice(0, agentRefForPrefix.indexOf(':'))
      : undefined
    const validPrefixDeviceId = prefixDeviceId && (
      env.devices.some((d) => d.id === prefixDeviceId)
      || env.projects.some((p) => p.deviceId === prefixDeviceId)
    ) ? prefixDeviceId : undefined
    const devId = parsed.deviceId ?? targetAgent?.deviceId ?? validPrefixDeviceId

    if (targetSession?.projectId) {
      const bySess = env.projects.find((p) => p.id === targetSession.projectId)
      if (bySess) return bySess
    }
    if (targetSession && !targetSession.projectId && targetSession.projectPin === 'detached') {
      return undefined
    }
    if (parsed.projectId) {
      const byId = env.projects.find((p) => p.id === parsed.projectId)
      if (byId) return byId
    }
    if (parsed.projectRef) {
      const refMatches = env.projects.filter(
        (p) => p.id === parsed.projectRef || p.slug === parsed.projectRef || p.name === parsed.projectRef,
      )
      if (refMatches.length === 1) return refMatches[0]
      if (refMatches.length > 1 && devId) {
        const onDev = refMatches.find((p) => p.deviceId === devId)
        if (onDev) return onDev
      }
    }
    const cwd = targetSession?.cwd ?? parsed.cwd
    if (cwd) {
      const active = env.projects.filter((p) => p.status !== 'archived')
      if (devId) {
        return pickDeepestProject(active.filter((p) => p.deviceId === devId), cwd)
      }
      const best = pickDeepestProject(active, cwd)
      if (!best) return undefined
      const bestLen = tryNormalizeProjectPath(best.rootPath)?.length ?? 0
      const ambiguous = active.some(
        (p) =>
          p.id !== best.id &&
          p.deviceId !== best.deviceId &&
          isPathWithinRoot(cwd, p.rootPath) &&
          (tryNormalizeProjectPath(p.rootPath)?.length ?? 0) === bestLen,
      )
      return ambiguous ? undefined : best
    }
    return undefined
  }, [env?.projects, env?.agents, env?.devices, parsed, targetSession])
  const waiting = targetSession?.state === 'waiting_user' || (targetSession?.pendingCount ?? 0) > 0
  const failed = hasErrorReceiptOutput(n)
  const running = !failed && (targetSession?.state === 'running' || n.status === 'running')
  const done = !running && !waiting && !failed
  const { agentName, deviceName } = resolveAgentLabel(env, targetSession?.agentId, parsed.agentRef, hintDeviceId)
  const title = targetSession ? sessionTitle(targetSession.title, t) : (parsed.title || t('chat.new.untitled'))
  const toneClass = failed || waiting ? 'is-terra' : done ? 'is-ok' : ''
  const statusLabel = failed
    ? t('cx.tool.failed')
    : waiting
      ? t('projects.receipt.waitingUser', { n: targetSession?.pendingCount || 1 })
      : running
        ? t('chat.s.running')
        : t('projects.receipt.completed')
  const projName = targetProject?.name ?? (parsed.kind === 'anywhere_send' ? parsed.projectRef : undefined)

  return (
    <div className={cx('aa-receipt', toneClass)}>
      <div className="aa-receipt-line">
        <button type="button" className="aa-receipt-main" onClick={() => setDetailsOpen((v) => !v)}>
          <span className="aa-receipt-ic" aria-hidden>
            {running ? <Loader2 size={13} className="cx-spin" />
              : failed ? <AlertCircle size={13} />
                : waiting ? <span className="aa-receipt-dot is-terra" />
                  : <Check size={13} />}
          </span>
          <span>
            <strong>{parsed.action === 'new' ? t('projects.receipt.opened') : t('projects.receipt.reused')}</strong>
            {' '}
            {projName ? `${projName} · ` : ''}
            {agentName}{deviceName ? ` (${deviceName})` : ''} · 「{title}」 ·{' '}
            <span className={cx((waiting || failed) && 'aa-receipt-terra', done && 'aa-receipt-ok')}>{statusLabel}</span>
          </span>
        </button>
        {validSessionId && (onOpenWorkSession || env?.go) && (
          <button
            type="button"
            className={cx('aa-receipt-link', waiting && 'is-terra', done && 'is-ok')}
            data-testid="transcript-open-work-session"
            data-session-id={validSessionId}
            onClick={() => (onOpenWorkSession ? onOpenWorkSession(validSessionId) : env?.go?.('chat', validSessionId))}
          >
            {waiting
              ? t('projects.receipt.goApprove')
              : onOpenWorkSession
                ? t('wb.tx.openWorkSession')
                : t('projects.receipt.viewSession')}
          </button>
        )}
        {acceptanceRef && onOpenAcceptance && (
          <button
            type="button"
            className="orca-inline-pill is-acceptance"
            data-testid="transcript-open-acceptance"
            data-acceptance-id={acceptanceRef.acceptanceId}
            onClick={() => onOpenAcceptance(acceptanceRef.acceptanceId)}
          >
            {t('wb.tx.acceptInline')}
          </button>
        )}
      </div>
      {detailsOpen && (
        <div className="aa-receipt-detail">
          {n.output && <pre className="cx-out">{n.output}</pre>}
        </div>
      )}
    </div>
  )
})

const AnywhereDispatchReceiptRow = memo(function AnywhereDispatchReceiptRow({
  n,
  parsed,
  env,
  onOpenWorkSession,
  onOpenAcceptance,
}: {
  n: ToolNode
  parsed: Extract<ParsedProjectToolReceipt, { kind: 'anywhere_dispatch' }>
  env: ProjectTranscriptEnv | null
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
}) {
  const t = useT()
  const lang = useLang()
  const [expanded, setExpanded] = useState(true)

  const proj = env?.projects.find((p) =>
    (parsed.projectId && p.id === parsed.projectId)
    || (parsed.projectRef && (p.id === parsed.projectRef || p.slug === parsed.projectRef || p.name === parsed.projectRef)),
  )
  const childSessions = useMemo(() => {
    if (!proj) return []
    return (env?.sessions ?? [])
      .filter((s) => s.projectId === proj.id && s.state !== 'archived')
      .slice()
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
      .slice(0, 4)
  }, [env?.sessions, proj])

  const linkedChildAcceptances = useMemo(() => {
    if (!proj && !parsed.taskId) return []
    const childSessionIds = new Set(childSessions.map((s) => s.id))
    const all = [...(env?.acceptances ?? []), ...(env?.draftingAcceptances ?? [])]
    const seen = new Set<string>()
    const out: Acceptance[] = []
    for (const a of all) {
      if (!a || !a.id || seen.has(a.id) || a.status !== 'pending') continue
      const match = parsed.taskId
        ? (a.taskId === parsed.taskId || a.parentTaskId === parsed.taskId)
        : Boolean(
            proj && (
              a.projectId === proj.id
              || (a.sessionId ? childSessionIds.has(a.sessionId) : false)
              || (proj.botSessionId ? a.ownerSessionId === proj.botSessionId : false)
            ),
          )
      if (!match) continue
      seen.add(a.id)
      out.push(a)
    }
    return out.slice(0, 3)
  }, [proj, parsed.taskId, childSessions, env?.acceptances, env?.draftingAcceptances])
  const openAcc = onOpenAcceptance ?? env?.onOpenAcceptance

  const anyWaiting = childSessions.some((s) => s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0)
  const anyRunning = childSessions.some((s) => s.state === 'running') || n.status === 'running'
  const failed = hasErrorReceiptOutput(n)
  const botTarget = proj?.botSessionId ?? parsed.botSessionId
  const projLabel = proj?.name ?? parsed.projectRef ?? parsed.projectId ?? ''

  return (
    <div className={cx('aa-receipt', (anyWaiting || failed) ? 'is-terra' : !anyRunning ? 'is-ok' : '')}>
      <div className="aa-receipt-line">
        <button
          type="button"
          className="aa-receipt-main is-strong"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="aa-receipt-ic" aria-hidden>
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <span>
            {t('projects.receipt.handedToKeeper', { name: projLabel })}
            {parsed.goal ? ` · ${parsed.goal.slice(0, 64)}${parsed.goal.length > 64 ? '…' : ''}` : ''}
            {failed && (
              <>
                {' · '}
                <span className="aa-receipt-terra">{t('cx.tool.failed')}</span>
              </>
            )}
          </span>
        </button>
        {botTarget && env?.go && (
          <button
            type="button"
            className="aa-receipt-link is-info"
            onClick={() => env.go?.('chat', botTarget)}
          >
            {t('projects.receipt.enterKeeper')}
          </button>
        )}
      </div>

      {expanded && (
        <div className="aa-receipt-hops">
          {failed && n.output?.trim() && (
            <div className="aa-receipt-detail">
              <pre className="cx-out">{n.output}</pre>
            </div>
          )}
          {childSessions.length > 0 ? (
            childSessions.map((child) => {
              const waiting = child.state === 'waiting_user' || (child.pendingCount ?? 0) > 0
              const running = child.state === 'running'
              const { agentName, deviceName } = resolveAgentLabel(env, child.agentId)
              const age = relTime(child.lastAt, lang).replace(/ ?(ago|前)$/, '')
              return (
                <div key={child.id} className="aa-receipt-hop">
                  <span className="aa-receipt-hop-copy">
                    └─ {agentName}{deviceName ? ` (${deviceName})` : ''} · 「{sessionTitle(child.title, t)}」 ·{' '}
                    <span className={cx(waiting ? 'aa-receipt-terra' : running ? 'aa-receipt-info' : 'aa-receipt-ok')}>
                      {waiting
                        ? t('projects.receipt.waitingUser', { n: child.pendingCount || 1 })
                        : running
                          ? `${t('chat.s.running')} ${age}`
                          : t('projects.receipt.completed')}
                    </span>
                  </span>
                  {(onOpenWorkSession || env?.go) && (
                    <button
                      type="button"
                      className={cx('aa-receipt-link', waiting && 'is-terra')}
                      data-testid="transcript-open-work-session"
                      data-session-id={child.id}
                      onClick={() => (onOpenWorkSession ? onOpenWorkSession(child.id) : env?.go?.('chat', child.id))}
                    >
                      {waiting ? t('projects.receipt.goApprove') : t('projects.receipt.drilldown')}
                    </button>
                  )}
                </div>
              )
            })
          ) : !failed && proj?.statusSummary ? (
            <div className="aa-receipt-hop">
              <span className="aa-receipt-hop-copy">└─ {proj.statusSummary}</span>
            </div>
          ) : null}
          {linkedChildAcceptances.map((acc) => {
            const isDrafting = acc.turnState === 'drafting'
            const isReworking = acc.turnState === 'reworking' || acc.turnState === 'waiting_agent'
            const ownerLabel = acc.ownerName || (projLabel ? `${projLabel} ${t('projects.modal.keeperSuffix')}` : 'Anywhere')
            return (
              <div
                key={`child-acc:${acc.id}`}
                className={cx('aa-receipt-hop is-child-ticket', !isDrafting && !isReworking && 'is-ready')}
                data-testid={`dispatch-child-acceptance-${acc.id}`}
              >
                <span className="aa-receipt-hop-copy">
                  {isDrafting ? (
                    <>└─ <Loader2 size={11} className="cx-spin" aria-hidden /> {t('projects.receipt.childDrafting')}</>
                  ) : isReworking ? (
                    <>└─ <Loader2 size={11} className="cx-spin" aria-hidden /> {t('projects.receipt.childReworking')}</>
                  ) : (
                    <>└─ <span className="aa-receipt-ok">{t('projects.receipt.childReady', { owner: ownerLabel })}</span>{acc.title ? ` · 「${acc.title}」` : ''}</>
                  )}
                </span>
                {!isDrafting && openAcc && (
                  <button
                    type="button"
                    className="aa-receipt-link is-ok"
                    data-testid={`dispatch-child-review-${acc.id}`}
                    onClick={() => openAcc(acc.id)}
                  >
                    {t('projects.receipt.childReviewInPlace')}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
})

const AgentAskReceiptRow = memo(function AgentAskReceiptRow({
  n,
  parsed,
  env,
  onOpenWorkSession,
}: {
  n: ToolNode
  parsed: Extract<ParsedProjectToolReceipt, { kind: 'agent_ask' }>
  env: ProjectTranscriptEnv | null
  onOpenWorkSession?: (sessionId: string) => void
}) {
  const t = useT()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const validSessionId = parsed.sessionId && parsed.sessionId !== 'new' ? parsed.sessionId : undefined
  const targetSession = validSessionId ? env?.sessions.find((s) => s.id === validSessionId) : undefined
  const { agentName, deviceName } = resolveAgentLabel(env, targetSession?.agentId, parsed.agentRef, parsed.deviceId)
  const title = targetSession ? sessionTitle(targetSession.title, t) : (validSessionId ?? t('chat.new.untitled'))
  const failed = hasErrorReceiptOutput(n)
  const running = !failed && n.status === 'running'
  const isDigestOnly = !running && !failed && !parsed.modelAsked
  const isDegradedSnapshot = !running && !failed && parsed.modelAsked && parsed.degraded
  const isWarn = failed || isDigestOnly || isDegradedSnapshot
  const toneClass = isWarn ? 'is-terra' : (!running ? 'is-ok' : '')

  const reasonLabel = parsed.degradationReason === 'agent_unsupported'
    ? t('projects.receipt.askReason.agentUnsupported')
    : parsed.degradationReason === 'device_offline'
      ? t('projects.receipt.askReason.deviceOffline')
      : parsed.degradationReason === 'fork_failed'
        ? t('projects.receipt.askReason.forkFailed')
        : parsed.degradationReason === 'timeout'
          ? t('projects.receipt.askReason.timeout')
          : t('projects.receipt.askReason.digestOnly')

  const liveModeLabel = parsed.modeUsed === 'fork'
    ? t('projects.receipt.askMode.fork')
    : parsed.degraded
      ? t('projects.receipt.askMode.snapshotFallback')
      : t('projects.receipt.askMode.snapshot')

  const headline = running
    ? t('projects.receipt.askRunning')
    : failed
      ? t('projects.receipt.askFailed')
      : isDigestOnly
        ? (parsed.degraded ? t('projects.receipt.askDegraded') : t('projects.receipt.askDigestOnly'))
        : t('projects.receipt.askLive')

  const statusText = running
    ? t('chat.s.running')
    : failed
      ? t('cx.tool.failed')
      : isDigestOnly
        ? reasonLabel
        : liveModeLabel

  const subNotice = isDigestOnly
    ? (parsed.degradationNotice || parsed.disclaimer || t('projects.receipt.askDegradedSubnote'))
    : isDegradedSnapshot
      ? (parsed.degradationNotice || parsed.disclaimer || reasonLabel)
      : undefined

  return (
    <div
      className={cx('aa-receipt', toneClass)}
      data-receipt-kind="agent_ask"
      data-model-asked={String(parsed.modelAsked)}
      data-degraded={String(parsed.degraded)}
      data-mode-used={parsed.modeUsed ?? ''}
    >
      <div className="aa-receipt-line">
        <button type="button" className="aa-receipt-main" onClick={() => setDetailsOpen((v) => !v)}>
          <span className="aa-receipt-ic" aria-hidden>
            {running ? <Loader2 size={13} className="cx-spin" />
              : isWarn ? <AlertCircle size={13} />
                : <Check size={13} />}
          </span>
          <span>
            <strong>{headline}</strong>
            {' · '}
            {agentName}{deviceName ? ` (${deviceName})` : ''} · 「{title}」 ·{' '}
            <span className={cx(isWarn && 'aa-receipt-terra', !running && !isWarn && 'aa-receipt-ok')}>
              {statusText}
            </span>
          </span>
        </button>
        {validSessionId && (onOpenWorkSession || env?.go) && (
          <button
            type="button"
            className={cx('aa-receipt-link', isWarn && 'is-terra', !running && !isWarn && 'is-ok')}
            onClick={() => (onOpenWorkSession ? onOpenWorkSession(validSessionId) : env?.go?.('chat', validSessionId))}
          >
            {t('projects.receipt.viewSession')}
          </button>
        )}
      </div>
      {subNotice && (
        <div className="aa-receipt-hops">
          <div className="aa-receipt-hop" data-testid="agent-ask-degradation-notice">
            <span className="aa-receipt-hop-copy aa-receipt-terra">└─ {subNotice}</span>
          </div>
        </div>
      )}
      {detailsOpen && (
        <div className="aa-receipt-detail">
          {parsed.question && <div className="settings-hint" style={{ marginBottom: 6 }}>Q: {parsed.question}</div>}
          {parsed.answer && <pre className="cx-out">{parsed.answer}</pre>}
          {!parsed.answer && n.output && <pre className="cx-out">{n.output}</pre>}
        </div>
      )}
    </div>
  )
})

export const ProjectReceiptRow = memo(function ProjectReceiptRow({
  n,
  parsed,
  onOpenWorkSession,
  onOpenAcceptance,
}: {
  n: ToolNode
  parsed: ParsedProjectToolReceipt
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
}) {
  const env = useContext(ProjectTranscriptContext)
  if (parsed.kind === 'agent_ask') {
    return <AgentAskReceiptRow n={n} parsed={parsed} env={env} onOpenWorkSession={onOpenWorkSession} />
  }
  if (parsed.kind === 'bot_route' || parsed.kind === 'anywhere_send') {
    return (
      <BotRouteReceiptRow
        n={n}
        parsed={parsed}
        env={env}
        onOpenWorkSession={onOpenWorkSession}
        onOpenAcceptance={onOpenAcceptance}
      />
    )
  }
  return (
    <AnywhereDispatchReceiptRow
      n={n}
      parsed={parsed}
      env={env}
      onOpenWorkSession={onOpenWorkSession}
      onOpenAcceptance={onOpenAcceptance}
    />
  )
})
