/**
 * Compact one-line Device + Agent executor picker (Plan A inline-expand pattern).
 *
 * Default collapsed view: ONE concise row (`执行者：[设备] [Agent]` + `更改`).
 * Expanded view: equal-footed Device pills + Agent pills on that device, with:
 *  - Chief advisory ("Recommended always-on" on server hosts, non-blocking warning on non-server hosts).
 *  - Explicit empty state when a selected device has zero usable Agents (caller disables create/submit).
 */
import type { ReactNode } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, Cloud, Laptop, Monitor, Server } from 'lucide-react'
import { Button, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import {
  pickDefaultExecutorSelection,
  resolveExecutorSelection,
  shouldShowChiefNonServerAdvisory,
  type ExecutorAgentOption,
  type ExecutorDeviceGroup,
  type ExecutorPickerModel,
  type ExecutorSelection,
} from './botExecutorPickerModel'
import './bot-executors.css'

function DeviceIcon({ device, size = 13 }: { device: Pick<ExecutorDeviceGroup, 'isServer' | 'platform'>; size?: number }) {
  if (device.isServer) return <Cloud size={size} aria-hidden />
  if (device.platform === 'linux') return <Server size={size} aria-hidden />
  if (device.platform === 'windows') return <Monitor size={size} aria-hidden />
  return <Laptop size={size} aria-hidden />
}

function agentDisplayLabel(agent: ExecutorAgentOption, t: (k: string, vars?: Record<string, string | number>) => string): string {
  if (agent.executorKind === 'dsh-builtin') return t('botExecPicker.builtinEngine')
  return agent.label
}

function unavailableLabel(
  agent: ExecutorAgentOption,
  t: (k: string, vars?: Record<string, string | number>) => string,
): string {
  if (agent.unavailableReason === 'offline') return t('botExecPicker.state.offline')
  if (agent.unavailableReason === 'needs_login') return t('botExecPicker.state.needsLogin')
  if (agent.unavailableReason === 'cli_too_old') return t('live.cliCompat.tooOld')
  if (agent.unavailableReason === 'ssh_relay') return t('botExecPicker.state.sshRelay')
  if (agent.unavailableReason === 'awaiting_model') return t('botExecPicker.state.awaitingModel')
  if (agent.unavailableReason === 'no_mcp') return t('botExecPicker.state.noMcp')
  if (agent.unavailableReason === 'unverified') return t('botExecPicker.state.unverified')
  return t('botExecPicker.state.unavailable')
}

export function BotExecutorLinePicker({
  model,
  selection,
  onChange,
  expanded,
  onToggleExpanded,
  label,
  inactiveSummary,
  isChief = false,
  disabled = false,
  allowSelectUnavailable = false,
  onOpenDevices,
  trailing,
  expandedExtra,
  testId = 'bot-exec-line-picker',
}: {
  model: ExecutorPickerModel
  selection: ExecutorSelection
  onChange: (next: ExecutorSelection) => void
  expanded: boolean
  onToggleExpanded: () => void
  /** Compact leading label, e.g. 「执行者」 or 「项目管家」. */
  label?: string
  /** Optional summary text when the toggleable feature (e.g. Project Keeper) is switched off. */
  inactiveSummary?: string
  /** Chief gets a gentle non-blocking server recommendation. */
  isChief?: boolean
  disabled?: boolean
  /** In BotSettings > Executor tab, clicking an unavailable candidate lets the user inspect exact blocking reasons. */
  allowSelectUnavailable?: boolean
  onOpenDevices?: () => void
  /** Optional inline trailing control in the summary bar (e.g. Project Keeper enable switch). */
  trailing?: ReactNode
  /** Optional extra controls rendered at the bottom of the expanded panel (e.g. model/effort row). */
  expandedExtra?: ReactNode
  testId?: string
}) {
  const t = useT()
  const resolved = resolveExecutorSelection(model, selection)
  const activeDevice = resolved.device
  const activeAgent = resolved.agent
  const isEmptyDevice = Boolean(activeDevice && activeDevice.agents.length === 0)
  const hasUsableAgent = Boolean(activeAgent && (activeAgent.selectable || activeAgent.isCurrent))
  const showChiefWarn = shouldShowChiefNonServerAdvisory(isChief, activeDevice)

  const summaryPrefix = label ?? t('botExecPicker.label')
  const activeAgentLabel = activeAgent ? agentDisplayLabel(activeAgent, t) : null

  const handleSelectDevice = (dev: ExecutorDeviceGroup) => {
    const curOrFirst = dev.agents.find((a) => a.isCurrent)
      ?? dev.agents.find((a) => a.selectable)
      ?? (allowSelectUnavailable ? dev.agents[0] : undefined)
    onChange({
      deviceId: dev.deviceId,
      agentKey: curOrFirst?.key ?? null,
    })
  }

  const fallbackSelection = pickDefaultExecutorSelection(model)
  const canSwitchBack = Boolean(
    fallbackSelection.deviceId
    && fallbackSelection.agentKey
    && fallbackSelection.deviceId !== activeDevice?.deviceId,
  )

  return (
    <div
      className={cx(
        'bot-line-picker',
        expanded && 'is-open',
        (!inactiveSummary && !hasUsableAgent && model.devices.length > 0) && 'is-invalid',
      )}
      data-testid={testId}
    >
      <div className="bot-line-picker-head">
        <button
          type="button"
          className="bot-line-picker-trigger"
          aria-expanded={expanded}
          disabled={disabled}
          data-testid={`${testId}-toggle`}
          onClick={onToggleExpanded}
        >
          <span className="bot-line-picker-ic" aria-hidden>
            {activeDevice ? <DeviceIcon device={activeDevice} size={14} /> : <Cloud size={14} />}
          </span>
          <span className="bot-line-picker-summary">
            <span className="bot-line-picker-k">{summaryPrefix}</span>
            {inactiveSummary ? (
              <span className="bot-line-tag-chip is-muted">{inactiveSummary}</span>
            ) : !activeDevice ? (
              <span className="bot-line-tag-chip is-warn">{t('botExecPicker.noDevicesShort')}</span>
            ) : (
              <span className="bot-line-tags">
                <span className="bot-line-tag-chip is-strong">{activeDevice.name}</span>
                {activeAgentLabel ? (
                  <span className="bot-line-tag-chip">{activeAgentLabel}</span>
                ) : (
                  <span className="bot-line-tag-chip is-warn">{t('botExecPicker.noAgentShort')}</span>
                )}
              </span>
            )}
          </span>
          {!inactiveSummary && (
            <span className="bot-line-picker-act">
              <span>{expanded ? t('botExecPicker.collapse') : t('botExecPicker.change')}</span>
              {expanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            </span>
          )}
        </button>
        {trailing}
      </div>

      {expanded && (
        <div className="bot-line-picker-body" data-testid={`${testId}-body`}>
          {model.devices.length === 0 ? (
            <div className="bot-line-empty" data-testid={`${testId}-empty`}>
              <span>{t('botExecPicker.noDevicesEmpty')}</span>
              {onOpenDevices && (
                <Button type="button" size="sm" variant="secondary" onClick={onOpenDevices}>
                  {t('botExecPicker.openDevices')}
                </Button>
              )}
            </div>
          ) : (
            <>
              {/* Row 1: Equal-footed paired devices */}
              <div className="bot-line-group">
                <div className="bot-line-pills" role="radiogroup" aria-label={t('botExecPicker.devicesAria')}>
                  {model.devices.map((dev) => {
                    const selected = activeDevice?.deviceId === dev.deviceId
                    const empty = dev.selectableCount === 0
                    const dotCls = !dev.online ? 'is-off' : empty ? 'is-warn' : 'is-ok'
                    return (
                      <button
                        key={dev.deviceId}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={disabled}
                        data-testid={`${testId}-device-${dev.deviceId}`}
                        className={cx('bot-line-pill', selected && 'is-active', !dev.online && 'is-muted')}
                        onClick={() => handleSelectDevice(dev)}
                      >
                        <span className={cx('bot-line-dot', dotCls)} aria-hidden />
                        <DeviceIcon device={dev} size={12} />
                        <span>{dev.name}</span>
                        {isChief && dev.isServer && (
                          <span className="bot-line-tag is-rec">{t('botExecPicker.chiefRecTag')}</span>
                        )}
                        {dev.isProjectDevice && (
                          <span className="bot-line-tag is-same">{t('botExecPicker.sameDeviceTag')}</span>
                        )}
                        {empty && dev.online && (
                          <span className="bot-line-tag is-empty">{t('botExecPicker.zeroTag')}</span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Non-blocking Chief advisory when picking a non-server device */}
              {showChiefWarn && (
                <div className="bot-line-advisory" role="status" data-testid={`${testId}-chief-advisory`}>
                  <AlertTriangle size={13} aria-hidden />
                  <span>{t('botExecPicker.chiefNonServerWarn', { device: activeDevice?.name ?? '' })}</span>
                </div>
              )}

              {/* Row 2: Agents on selected device (or explicit empty state) */}
              {activeDevice && (
                <div className="bot-line-group">
                  {isEmptyDevice ? (
                    <div className="bot-line-empty" role="status" data-testid={`${testId}-empty`}>
                      <div className="bot-line-empty-copy">
                        <AlertTriangle size={14} aria-hidden />
                        <span>{t('botExecPicker.emptyDevice', { device: activeDevice.name })}</span>
                      </div>
                      <div className="bot-line-empty-acts">
                        {onOpenDevices && (
                          <Button type="button" size="sm" variant="secondary" onClick={onOpenDevices}>
                            {t('botExecPicker.openDevices')}
                          </Button>
                        )}
                        {canSwitchBack && (
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            onClick={() => onChange(fallbackSelection)}
                          >
                            {t('botExecPicker.switchAvailable')}
                          </Button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="bot-line-pills" role="radiogroup" aria-label={t('botExecPicker.agentsAria')}>
                      {activeDevice.agents.map((ag) => {
                        const selected = activeAgent?.key === ag.key
                        const canClick = ag.selectable || ag.isCurrent || allowSelectUnavailable
                        return (
                          <button
                            key={ag.key}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            disabled={disabled || !canClick}
                            title={ag.loginHint || undefined}
                            data-testid={`${testId}-agent-${ag.executorEngine}-${ag.executionMode}`}
                            data-selectable={ag.selectable ? 'true' : 'false'}
                            className={cx(
                              'bot-line-pill',
                              selected && 'is-active',
                              !ag.selectable && !ag.isCurrent && 'is-locked',
                            )}
                            onClick={() => {
                              if (!canClick) return
                              onChange({ deviceId: activeDevice.deviceId, agentKey: ag.key })
                            }}
                          >
                            <span>{agentDisplayLabel(ag, t)}</span>
                            {ag.isCurrent && (
                              <span className="bot-line-tag is-cur">{t('settings.botExec.badge.current')}</span>
                            )}
                            {!ag.selectable && !ag.isCurrent && (
                              <span className="bot-line-sub">{unavailableLabel(ag, t)}</span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {expandedExtra}
            </>
          )}
        </div>
      )}
    </div>
  )
}
