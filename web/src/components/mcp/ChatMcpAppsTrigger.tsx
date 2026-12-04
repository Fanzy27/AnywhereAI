/**
 * Lightweight Chat Composer trigger for connecting & toggling MCP apps directly from a Super Agent / Bot conversation.
 * Opens the airy GrokBot-style `McpAddModal` right over the active chat and handles OAuth popups inline.
 */
import { useMemo, useState } from 'react'
import { Plug } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import type { PageProps } from '../../App'
import type { McpServerSummary } from '../../data/types'
import { getMcpStore, useBotMcpBindings, useMcpServers } from '../../features/mcp/mcpStore'
import { McpAddModal } from './McpAddModal'
import { McpAppIcon } from './McpAppIcon'
import { McpOAuthModal } from './McpOAuthModal'
import './mcp.css'

export function ChatMcpAppsTrigger({
  agentId,
  agentName,
  go,
}: {
  agentId: string
  agentName: string
  go: PageProps['go']
}) {
  const t = useT()
  const { servers } = useMcpServers(true)
  const { bindings } = useBotMcpBindings(agentId, true)
  const [open, setOpen] = useState(false)
  const [oauthTarget, setOauthTarget] = useState<{ id: string; name: string } | null>(null)

  const boundServerIds = useMemo(
    () => new Set(bindings.filter((b) => b.enabled).map((b) => b.serverId)),
    [bindings],
  )

  const activeServers = useMemo(
    () => servers.filter((s) => s.enabled && boundServerIds.has(s.id)),
    [boundServerIds, servers],
  )

  const handleToggleBinding = async (server: McpServerSummary, nextEnabled: boolean) => {
    const st = getMcpStore().getState()
    if (nextEnabled) {
      await st.upsertBinding(server.id, agentId, { enabled: true })
    } else {
      await st.deleteBinding(server.id, agentId)
    }
  }

  return (
    <>
      <button
        type="button"
        className="mcp-chat-apps-btn"
        aria-label={t('mcp.chat.appsAria', { name: agentName })}
        title={t('mcp.chat.appsAria', { name: agentName })}
        onClick={() => setOpen(true)}
      >
        {activeServers.length > 0 ? (
          <>
            <span className="mcp-chat-apps-icons" aria-hidden>
              {activeServers.slice(0, 3).map((srv) => (
                <McpAppIcon key={srv.id} item={srv} size="xs" />
              ))}
            </span>
            <span className="mcp-chat-apps-label">{t('mcp.chat.appsCount', { n: activeServers.length })}</span>
          </>
        ) : (
          <>
            <Plug size={13} strokeWidth={1.9} aria-hidden />
            <span className="mcp-chat-apps-label">{t('mcp.chat.appsBtn')}</span>
          </>
        )}
      </button>

      <McpAddModal
        open={open}
        servers={servers}
        targetAgentId={agentId}
        targetAgentName={agentName}
        boundServerIds={boundServerIds}
        onToggleAgentBinding={handleToggleBinding}
        onClose={() => setOpen(false)}
        onOpenSettings={() => go('settings', 'mcp')}
        onCreated={(created, opts) => {
          if (opts?.startOAuth) {
            setOauthTarget({ id: created.id, name: created.name })
          }
        }}
      />

      <McpOAuthModal
        open={oauthTarget !== null}
        serverId={oauthTarget?.id ?? null}
        serverName={oauthTarget?.name ?? ''}
        onClose={() => setOauthTarget(null)}
      />
    </>
  )
}
