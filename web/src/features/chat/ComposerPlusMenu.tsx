/**
 * Bot Composer bottom-left "+" action popover menu:
 * Clean grouped list (Add attachment + MCP) anchored above the "+" trigger,
 * wiring the existing MCP catalog / binding / OAuth modals directly into Bot chats.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, Paperclip, Plug, Plus } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { cx } from '../../ui'
import type { McpServerSummary } from '../../data/types'
import { getMcpStore, useBotMcpBindings, useMcpServers } from '../mcp/mcpStore'
import { McpAddModal } from '../../components/mcp/McpAddModal'
import { McpAppIcon } from '../../components/mcp/McpAppIcon'
import { McpOAuthModal } from '../../components/mcp/McpOAuthModal'
import '../../components/mcp/mcp.css'

export interface BotPlusMenuConfig {
  /** Raw wire agent ID for MCP bindings (e.g. `chief` or `bot_xxx`). */
  agentId: string
  /** Display name of the Bot (for MCP modal context & aria labels). */
  agentName: string
  /** Whether live Hub MCP actions are available (`false` in demo/disconnected mode). */
  mcpEnabled: boolean
  /** Optional shortcut to Settings › MCP servers. */
  onOpenMcpSettings?: () => void
}

export function ComposerPlusMenu({
  config,
  phone = false,
  attachUnavailable,
  attachReason,
  onPickFiles,
  onAttachUnavailable,
  initialOpen = false,
}: {
  config: BotPlusMenuConfig
  phone?: boolean
  attachUnavailable: boolean
  attachReason?: string
  onPickFiles: () => void
  onAttachUnavailable: () => void
  /** Test/SSR helper to render the menu expanded on initial pass. */
  initialOpen?: boolean
}) {
  const t = useT()
  const { toast } = useStore()
  const { servers } = useMcpServers(config.mcpEnabled)
  const { bindings } = useBotMcpBindings(config.mcpEnabled ? config.agentId : null, config.mcpEnabled)

  const [open, setOpen] = useState(initialOpen)
  const [mcpModalOpen, setMcpModalOpen] = useState(false)
  const [oauthTarget, setOauthTarget] = useState<{ id: string; name: string } | null>(null)
  const [menuPos, setMenuPos] = useState<{ left: number; bottomGap: number }>({ left: 0, bottomGap: 10 })

  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const prevAgentIdRef = useRef(config.agentId)

  const closeMenu = useCallback((returnFocus = false) => {
    setOpen(false)
    if (returnFocus) triggerRef.current?.focus()
  }, [])

  // Reset popover/modal state when switching between Bots.
  useEffect(() => {
    if (prevAgentIdRef.current !== config.agentId) {
      prevAgentIdRef.current = config.agentId
      setOpen(false)
      setMcpModalOpen(false)
      setOauthTarget(null)
    }
  }, [config.agentId])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) closeMenu()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeMenu(true)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, closeMenu])

  // Anchor popover cleanly above the composer box (never covering the textarea) and clamp inside narrow viewports.
  useLayoutEffect(() => {
    if (!open) { setMenuPos({ left: 0, bottomGap: 10 }); return }
    const position = () => {
      const wrap = wrapRef.current
      const menu = menuRef.current
      if (!wrap || !menu) return
      const wrapRect = wrap.getBoundingClientRect()
      const box = wrap.closest('.chat-box')
      const boxRect = box ? box.getBoundingClientRect() : null
      const menuW = menu.offsetWidth || 280
      const desiredLeft = boxRect ? Math.round(boxRect.left - wrapRect.left) : 0
      const screenLeft = wrapRect.left + desiredLeft
      const overflowRight = Math.max(0, screenLeft + menuW - (window.innerWidth - 12))
      const maxLeftShift = Math.max(0, screenLeft - 12)
      const left = desiredLeft - Math.round(Math.min(overflowRight, maxLeftShift))
      const bottomGap = boxRect ? Math.max(10, Math.round(wrapRect.top - boxRect.top) + 8) : 10
      setMenuPos({ left, bottomGap })
    }
    position()
    window.addEventListener('resize', position)
    return () => window.removeEventListener('resize', position)
  }, [open])

  const boundServerIds = useMemo(
    () => new Set(bindings.filter((b) => b.enabled).map((b) => b.serverId)),
    [bindings],
  )

  const activeServers = useMemo(
    () => (config.mcpEnabled ? servers.filter((s) => s.enabled && boundServerIds.has(s.id)) : []),
    [boundServerIds, config.mcpEnabled, servers],
  )

  const handleToggleBinding = async (server: McpServerSummary, nextEnabled: boolean) => {
    const st = getMcpStore().getState()
    if (nextEnabled) {
      await st.upsertBinding(server.id, config.agentId, { enabled: true })
    } else {
      await st.deleteBinding(server.id, config.agentId)
    }
  }

  const handleAttachClick = () => {
    closeMenu()
    if (attachUnavailable) {
      onAttachUnavailable()
      return
    }
    // Must execute synchronously within the click gesture so browsers/WebViews allow the file picker.
    onPickFiles()
  }

  const handleMcpClick = () => {
    closeMenu()
    if (!config.mcpEnabled) {
      toast(t('mcp.offline.body'))
      return
    }
    setMcpModalOpen(true)
  }

  const mcpSub = !config.mcpEnabled
    ? t('cx.plus.mcpOfflineSub')
    : activeServers.length > 0
      ? t('cx.plus.mcpConnected', { n: activeServers.length })
      : t('cx.plus.mcpSub')

  const attachSub = attachUnavailable ? (attachReason || t('cx.att.unavailableOffline')) : t('cx.plus.attachSub')

  return (
    <div className={cx('cx-plus-wrap', phone && 'is-phone')} ref={wrapRef}>
      {phone ? (
        <button
          ref={triggerRef}
          type="button"
          className={cx('ph-tool-btn ph-attach-btn cx-plus-trigger', open && 'is-open')}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('cx.plus.triggerAria')}
          title={t('cx.plus.triggerHint')}
          data-testid="composer-plus-trigger"
          onClick={() => setOpen((v) => !v)}
        >
          <Plus size={20} strokeWidth={1.9} aria-hidden />
        </button>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className={cx('icon-btn cx-attach-btn cx-plus-trigger', open && 'is-open')}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('cx.plus.triggerAria')}
          title={t('cx.plus.triggerHint')}
          data-testid="composer-plus-trigger"
          onClick={() => setOpen((v) => !v)}
        >
          <Plus size={19} strokeWidth={1.75} aria-hidden />
        </button>
      )}

      {open && (
        <div
          ref={menuRef}
          className={cx('cx-plus-menu', phone && 'is-phone')}
          style={{
            ...(menuPos.left !== 0 ? { left: `${menuPos.left}px` } : {}),
            bottom: `calc(100% + ${menuPos.bottomGap}px)`,
          }}
          role="menu"
          aria-label={t('cx.plus.menuLabel')}
          data-testid="composer-plus-menu"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
              e.preventDefault()
              const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[data-plus-item]') ?? [])]
              if (!items.length) return
              if (e.key === 'Home') { items[0]?.focus(); return }
              if (e.key === 'End') { items[items.length - 1]?.focus(); return }
              const idx = items.indexOf(document.activeElement as HTMLButtonElement)
              const next = idx < 0
                ? (e.key === 'ArrowDown' ? 0 : items.length - 1)
                : (idx + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length
              items[next]?.focus()
            }
          }}
        >
          <div className="cx-plus-sec" role="presentation">{t('cx.plus.sectionAdd')}</div>

          <button
            type="button"
            role="menuitem"
            data-plus-item="attach"
            className={cx('cx-plus-item', attachUnavailable && 'is-disabled')}
            aria-disabled={attachUnavailable || undefined}
            title={attachReason || t('cx.att.addHint')}
            onClick={handleAttachClick}
          >
            <span className="cx-plus-ic" aria-hidden>
              <Paperclip size={16} strokeWidth={1.75} />
            </span>
            <span className="cx-plus-copy">
              <span className="cx-plus-label">{t('cx.plus.attach')}</span>
              <span className="cx-plus-sub">{attachSub}</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            data-plus-item="mcp"
            className={cx('cx-plus-item', !config.mcpEnabled && 'is-disabled')}
            aria-disabled={!config.mcpEnabled || undefined}
            title={config.mcpEnabled ? t('mcp.chat.appsAria', { name: config.agentName }) : t('mcp.offline.body')}
            onClick={handleMcpClick}
          >
            <span className="cx-plus-ic" aria-hidden>
              <Plug size={16} strokeWidth={1.75} />
            </span>
            <span className="cx-plus-copy">
              <span className="cx-plus-label">{t('cx.plus.mcp')}</span>
              <span className="cx-plus-sub">{mcpSub}</span>
            </span>
            <span className="cx-plus-tail" aria-hidden>
              {activeServers.length > 0 && (
                <span className="cx-plus-mcp-icons">
                  {activeServers.slice(0, 3).map((srv) => (
                    <McpAppIcon key={srv.id} item={srv} size="xs" />
                  ))}
                </span>
              )}
              {config.mcpEnabled && <ChevronRight size={14} strokeWidth={1.8} className="cx-plus-chev" />}
            </span>
          </button>
        </div>
      )}

      {config.mcpEnabled && (
        <>
          <McpAddModal
            open={mcpModalOpen}
            servers={servers}
            targetAgentId={config.agentId}
            targetAgentName={config.agentName}
            boundServerIds={boundServerIds}
            onToggleAgentBinding={handleToggleBinding}
            onClose={() => setMcpModalOpen(false)}
            onOpenSettings={config.onOpenMcpSettings}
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
      )}
    </div>
  )
}
