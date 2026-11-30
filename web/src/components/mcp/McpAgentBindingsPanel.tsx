import { useMemo, useState } from 'react'
import { ChevronDown } from '../../ui/icons'
import { AgentTile, Button, Pill, Switch, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { useMonitor } from '../../lib/api/monitor'
import type { McpAgentBinding, McpEligibleAgent, McpServerView } from '../../data/types'
import { toggleAllowedTool } from '../../lib/api/mcp'
import { getMcpStore, useMcpEligibleAgents } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import './mcp.css'

export function McpAgentBindingsPanel({
  server,
  bindings,
}: {
  server: McpServerView
  bindings: readonly McpAgentBinding[]
}) {
  const t = useT()
  const { toast } = useStore()
  const monitorAgentId = useMonitor().data?.agentId ?? null
  const { agents, loading } = useMcpEligibleAgents(monitorAgentId)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null)

  const bindingMap = useMemo(
    () => new Map(bindings.map((b) => [b.agentId, b])),
    [bindings],
  )
  const allToolNames = useMemo(
    () => (server.cachedTools ?? []).map((x) => x.name),
    [server.cachedTools],
  )

  const setAgentEnabled = async (agent: McpEligibleAgent, enabled: boolean) => {
    setBusyId(agent.id)
    try {
      if (enabled) {
        await getMcpStore().getState().upsertBinding(server.id, agent.id, { enabled: true })
      } else {
        await getMcpStore().getState().deleteBinding(server.id, agent.id)
      }
      toast(t('mcp.bindings.saved'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const bulkToggle = async (enableAll: boolean) => {
    setBusyId('__all__')
    try {
      const store = getMcpStore().getState()
      for (const agent of agents) {
        const cur = bindingMap.get(agent.id)?.enabled === true
        if (enableAll && !cur) await store.upsertBinding(server.id, agent.id, { enabled: true })
        else if (!enableAll && cur) await store.deleteBinding(server.id, agent.id)
      }
      toast(t('mcp.bindings.saved'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const updateAllowedTools = async (agentId: string, nextAllowed: string[] | null) => {
    setBusyId(agentId)
    try {
      await getMcpStore().getState().upsertBinding(server.id, agentId, {
        enabled: true,
        allowedTools: nextAllowed,
      })
      toast(t('mcp.bindings.saved'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="settings-panel">
      <div className="row between gap-3 wrap">
        <div className="stack gap-1">
          <strong>{t('mcp.bindings.title')}</strong>
          <span className="settings-hint">{t('mcp.bindings.sub')}</span>
        </div>
        {agents.length > 0 && (
          <div className="row gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busyId !== null} onClick={() => void bulkToggle(true)}>
              {t('mcp.bindings.enableAll')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busyId !== null} onClick={() => void bulkToggle(false)}>
              {t('mcp.bindings.disableAll')}
            </Button>
          </div>
        )}
      </div>

      {loading && agents.length === 0 ? (
        <p className="settings-hint">{t('common.loading')}</p>
      ) : agents.length === 0 ? (
        <p className="settings-hint">{t('mcp.bindings.empty')}</p>
      ) : (
        <div className="mcp-bind-list">
          {agents.map((agent) => {
            const binding = bindingMap.get(agent.id)
            const isBound = binding?.enabled === true
            const allowedTools = binding?.allowedTools ?? null
            const isExpanded = expandedAgentId === agent.id && isBound
            const allowedCount =
              allowedTools === null ? allToolNames.length : allowedTools.length

            const isProjectBot =
              Boolean(agent.projectId) || agent.role === 'project-bot' || agent.role === '项目管家'

            return (
              <div key={agent.id} className="mcp-bind-row">
                <div className="mcp-bind-top">
                  <AgentTile agent={{ id: agent.uiId, kind: agent.kind, name: agent.name }} size="sm" />
                  <div className="grow stack">
                    <div className="row gap-2 wrap">
                      <span className="clamp-1">{agent.name}</span>
                      <Pill tone={agent.kind === 'super' ? 'accent' : isProjectBot ? 'ok' : 'info'}>
                        {agent.kind === 'super'
                          ? t('mcp.bindings.kindSuper')
                          : isProjectBot
                            ? t('mcp.bindings.kindProjectBot')
                            : t('mcp.bindings.kindBot')}
                      </Pill>
                      {agent.deviceName && <span className="settings-hint">{agent.deviceName}</span>}
                    </div>
                  </div>
                  {isBound && allToolNames.length > 0 && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setExpandedAgentId(isExpanded ? null : agent.id)}
                    >
                      <span>
                        {allowedTools === null
                          ? t('mcp.bindings.toolsAll', { n: allToolNames.length })
                          : t('mcp.bindings.toolsSubset', { k: allowedCount, n: allToolNames.length })}
                      </span>
                      <ChevronDown size={14} aria-hidden className={cx('settings-chev', isExpanded && 'is-open')} />
                    </Button>
                  )}
                  <Switch
                    checked={isBound}
                    label={t('mcp.bindings.toggleAria', { agent: agent.name, server: server.name })}
                    onChange={(next) => {
                      if (busyId === null) void setAgentEnabled(agent, next)
                    }}
                  />
                </div>

                {isExpanded && (
                  <div className="mcp-bind-tools">
                    <div className="row between gap-2 wrap">
                      <label className="mcp-check-row">
                        <input
                          type="checkbox"
                          checked={allowedTools === null}
                          disabled={busyId !== null}
                          onChange={(e) => {
                            if (e.target.checked) void updateAllowedTools(agent.id, null)
                            else void updateAllowedTools(agent.id, allToolNames)
                          }}
                        />
                        <span>{t('mcp.bindings.toolsAllToggle')}</span>
                      </label>
                    </div>
                    {allToolNames.length === 0 ? (
                      <span className="settings-hint">{t('mcp.bindings.toolsHint')}</span>
                    ) : (
                      <div className="mcp-bind-tool-grid">
                        {allToolNames.map((toolName) => {
                          const checked = allowedTools === null || allowedTools.includes(toolName)
                          return (
                            <label key={toolName} className="mcp-check-row">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={busyId !== null}
                                onChange={() => {
                                  const next = toggleAllowedTool(allowedTools, allToolNames, toolName)
                                  void updateAllowedTools(agent.id, next)
                                }}
                              />
                              <span className="clamp-1">{toolName}</span>
                            </label>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
