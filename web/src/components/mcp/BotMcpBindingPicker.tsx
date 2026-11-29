import { useState } from 'react'
import { ChevronDown } from '../../ui/icons'
import { Button, Pill, Switch, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { toggleAllowedTool, toggleBotDraftServer } from '../../lib/api/mcp'
import { getMcpStore, useBotMcpBindings, useMcpServers } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import './mcp.css'

export function BotMcpBindingPicker(
  props:
    | {
        mode: 'draft'
        selectedServerIds: readonly string[]
        disabled?: boolean
        onChange: (nextIds: string[]) => void
      }
    | {
        mode: 'live'
        agentId: string
      },
) {
  const t = useT()
  const { toast } = useStore()
  const { servers, loading: serversLoading } = useMcpServers()
  const liveBindings = useBotMcpBindings(
    props.mode === 'live' ? props.agentId : null,
    props.mode === 'live',
  )
  const [busyServerId, setBusyServerId] = useState<string | null>(null)
  const [expandedToolsId, setExpandedToolsId] = useState<string | null>(null)

  if (serversLoading && servers.length === 0) {
    return <p className="settings-hint">{t('common.loading')}</p>
  }

  if (servers.length === 0) {
    return <p className="settings-hint">{t('mcp.botPicker.empty')}</p>
  }

  if (props.mode === 'draft') {
    const enabledServers = servers.filter((s) => s.enabled)
    if (enabledServers.length === 0) {
      return <p className="settings-hint">{t('mcp.botPicker.empty')}</p>
    }
    return (
      <div className="mcp-bot-picker">
        {enabledServers.map((srv) => {
          const checked = props.selectedServerIds.includes(srv.id)
          return (
            <div key={srv.id} className="mcp-bot-picker-row">
              <label className="mcp-check-row grow">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={props.disabled}
                  onChange={() => props.onChange(toggleBotDraftServer(props.selectedServerIds, srv.id))}
                />
                <span className="stack">
                  <span className="row gap-2 wrap">
                    <strong>{srv.name}</strong>
                    <code className="mcp-server-slug">{srv.slug}</code>
                  </span>
                  <span className="settings-hint">
                    {t(`mcp.transport.${srv.transport}`)} · {t(`mcp.auth.${srv.authType}`)}
                  </span>
                </span>
              </label>
              {srv.toolCount > 0 && <Pill tone="info">{t('mcp.toolsCount', { n: srv.toolCount })}</Pill>}
            </div>
          )
        })}
      </div>
    )
  }

  const bindingMap = new Map(liveBindings.bindings.map((b) => [b.serverId, b]))

  const toggleLiveServer = async (serverId: string, nextEnabled: boolean) => {
    setBusyServerId(serverId)
    try {
      const st = getMcpStore().getState()
      if (nextEnabled) {
        await st.upsertBinding(serverId, props.agentId, { enabled: true })
      } else {
        await st.deleteBinding(serverId, props.agentId)
      }
      toast(t('mcp.bindings.saved'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details) : t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setBusyServerId(null)
    }
  }

  const updateAllowed = async (serverId: string, allowedTools: string[] | null) => {
    setBusyServerId(serverId)
    try {
      await getMcpStore().getState().upsertBinding(serverId, props.agentId, {
        enabled: true,
        allowedTools,
      })
      toast(t('mcp.bindings.saved'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details) : t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setBusyServerId(null)
    }
  }

  return (
    <div className="mcp-bot-picker">
      {liveBindings.loading && liveBindings.bindings.length === 0 ? (
        <p className="settings-hint">{t('common.loading')}</p>
      ) : (
        servers.map((srv) => {
          const binding = bindingMap.get(srv.id)
          const isBound = binding?.enabled === true
          const allToolNames = (srv.cachedTools ?? []).map((x) => x.name)
          const allowedTools = binding?.allowedTools ?? null
          const expanded = expandedToolsId === srv.id && isBound

          return (
            <div key={srv.id} className="stack gap-2">
              <div className="mcp-bot-picker-row">
                <div className="grow stack">
                  <div className="row gap-2 wrap">
                    <strong>{srv.name}</strong>
                    <code className="mcp-server-slug">{srv.slug}</code>
                    <Pill tone="info">{t(`mcp.transport.${srv.transport}`)}</Pill>
                    {!srv.enabled && <Pill tone="warn">{t('mcp.disabled')}</Pill>}
                  </div>
                  <span className="settings-hint">
                    {t(`mcp.auth.${srv.authType}`)} · {t('mcp.toolsCount', { n: srv.toolCount })}
                  </span>
                </div>

                {isBound && allToolNames.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setExpandedToolsId(expanded ? null : srv.id)}
                  >
                    <span>
                      {allowedTools === null
                        ? t('mcp.bindings.toolsAll', { n: allToolNames.length })
                        : t('mcp.bindings.toolsSubset', { k: allowedTools.length, n: allToolNames.length })}
                    </span>
                    <ChevronDown size={14} aria-hidden className={cx('settings-chev', expanded && 'is-open')} />
                  </Button>
                )}

                <Switch
                  checked={isBound}
                  label={t('mcp.enableLabel', { name: srv.name })}
                  onChange={(next) => {
                    if (busyServerId === null) void toggleLiveServer(srv.id, next)
                  }}
                />
              </div>

              {expanded && (
                <div className="mcp-bind-tools">
                  <label className="mcp-check-row">
                    <input
                      type="checkbox"
                      checked={allowedTools === null}
                      disabled={busyServerId !== null}
                      onChange={(e) => {
                        if (e.target.checked) void updateAllowed(srv.id, null)
                        else void updateAllowed(srv.id, allToolNames)
                      }}
                    />
                    <span>{t('mcp.bindings.toolsAllToggle')}</span>
                  </label>
                  <div className="mcp-bind-tool-grid">
                    {allToolNames.map((toolName) => {
                      const checked = allowedTools === null || allowedTools.includes(toolName)
                      return (
                        <label key={toolName} className="mcp-check-row">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busyServerId !== null}
                            onChange={() => {
                              const next = toggleAllowedTool(allowedTools, allToolNames, toolName)
                              void updateAllowed(srv.id, next)
                            }}
                          />
                          <span className="clamp-1">{toolName}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )
        })
      )}
    </div>
  )
}
