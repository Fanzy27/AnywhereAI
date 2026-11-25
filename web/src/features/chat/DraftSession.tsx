/**
 * Unsaved "new session" composer page (`#/chat/new~<agent>`).
 *
 * Clicking `+` opens this page instead of creating a row: nothing exists on the hub yet, the device is not asked to open an
 * engine session, and the left list stays untouched. The page can still choose the workspace (device-local), permission,
 * model/effort. The session is created only when the first message is sent — then we create it with those choices, deliver
 * the message, and the page hands the real session id back to the chat page. While this page is shown, `+` does nothing
 * (the shared window bar focuses this draft instead of creating another; switching agents opens that agent's own draft).
 */
import { useMemo, useRef, useState } from 'react'
import { Send } from 'lucide-react'
import type { Agent, Session } from '../../data/types'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import { useAgentCatalog } from '../../lib/api/catalog'
import { openLiveSession } from '../live/useLive'
import { Composer } from './Composer'
import { OptimisticSend } from './OptimisticSend'
import { PermissionControl, WorkspaceControl } from './WorkspaceControl'
import { defaultPrefs } from './useChatRuns'
import { Dot, cx, platformIcon } from '../../ui'
import './chat-draft.css'

export function DraftSession({ agent, onCreated }: {
  agent: Agent
  /** The real session now exists: the chat page routes to it, sends the first message and refreshes the list. */
  onCreated: (session: Session, firstMessage: string, sentAt: number) => void
}) {
  const t = useT()
  const { devices, toast, online } = useStore()
  const device = devices.find((d) => d.id === agent.deviceId)
  const deviceOnline = online && device?.state !== 'offline' && agent.state !== 'offline'
  const catalog = useAgentCatalog(agent.deviceId ? agent.id : undefined, agent.deviceId ?? undefined)
  const [draft, setDraft] = useState({ text: '', attachments: [] as never[] })
  const [cwd, setCwd] = useState<string | undefined>(undefined)
  const [mode, setMode] = useState<'read' | 'write' | 'full'>(agent.defaultPermission ?? 'write')
  const [model, setModel] = useState<string | undefined>(undefined)
  const [effort, setEffort] = useState<string | undefined>(undefined)
  const [sending, setSending] = useState(false)
  /** What the user already sent: painted immediately so this page never sits on the "new session" hero while Codex opens. */
  const [sent, setSent] = useState<{ text: string; at: number } | null>(null)
  const sendingRef = useRef(false)

  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const DevIcon = device ? platformIcon[device.platform] : undefined
  const presence = agent.state === 'offline' ? 'offline' : device?.state === 'intermittent' ? 'intermittent' : 'online'
  const presenceLabel = t(`status.device.${presence}`)
  const liveModel = model ?? catalog.data?.model ?? agent.model
  const prefs = useMemo(() => ({ ...defaultPrefs(mode !== 'read'), permission: mode, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }), [mode, model, effort])

  const submit = async (text: string, attachments: { name: string }[]) => {
    const body = (text || attachments.map((a) => a.name).join(', ')).trim()
    if (!body || sendingRef.current) return
    if (!agent.deviceId) { toast(t('live.chat.noDevice'), { tone: 'danger' }); return }
    const sentAt = Date.now()
    sendingRef.current = true; setSending(true); setSent({ text: body, at: sentAt })
    try {
      const session = await openLiveSession({
        deviceId: agent.deviceId, agentId: agent.id,
        ...(cwd && !cwd.startsWith('~') ? { cwd } : {}),
        permissionMode: mode,
        ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      })
      // Navigate into the real session immediately; the chat page delivers the first message. Waiting for the send round trip
      // here used to leave the user on the draft page with no feedback while Codex was opening its engine session.
      onCreated(session, body, sentAt)
    } catch (e) {
      setSent(null)
      setDraft({ text: body, attachments: [] as never[] }) // give the message back instead of losing it
      toast(errText(t, isApiError(e) ? e.code : 'E_NETWORK'), { tone: 'danger' })
    } finally {
      sendingRef.current = false; setSending(false)
    }
  }

  const notes = deviceOnline ? [] : [t('live.chat.offline', { name: agent.name })]

  return (
    <section className="chat-draft" aria-label={t('chat.draft.label', { name: agent.name })}>
      <div className="chat-draft-body">
        {sent ? (
          <div className="chat-draft-sent">
            <OptimisticSend text={sent.text} at={sent.at} />
            <p className="chat-draft-sending" role="status">{t('chat.draft.opening', { name: agent.name })}</p>
          </div>
        ) : (
        <div className="chat-draft-hero">
          <span className={cx('chat-draft-icon')} aria-hidden><Send size={18} /></span>
          <h1>{t('chat.draft.title')}</h1>
          <p>{t('chat.draft.body', { name: agent.name })}</p>
          {(device || agent.deviceName) && <span className={cx('chat-draft-device', agent.state === 'offline' && 'is-offline')} title={`${device?.name ?? agent.deviceName ?? ''} · ${presenceLabel} · ${t(`status.agent.${agent.state}`)}`}>
            <Dot state={presence} />{DevIcon && <DevIcon size={12} aria-hidden />}{device?.name ?? agent.deviceName}
          </span>}
        </div>
        )}
        {sent ? null : <Composer
          name={agent.name}
          cli={cli}
          draft={draft as never}
          onDraft={(d) => setDraft({ text: d.text, attachments: (d.attachments ?? []) as never[] })}
          prefs={prefs as never}
          onPrefs={() => undefined}
          busy={sending}
          canSteer={false}
          disabled={!deviceOnline}
          notes={notes}
          onSend={(text, attachments) => void submit(text, attachments)}
          onStop={() => undefined}
          onCommand={() => undefined}
          catalog={catalog.data ? { ...catalog.data, loading: catalog.loading } : undefined}
          catalogNote={catalog.error ? errText(t, catalog.error.code) : undefined}
          onConfigure={(patch) => { if (patch.model !== undefined) setModel(patch.model); if (patch.effort !== undefined) setEffort(patch.effort) }}
          runtime={{
            model: liveModel,
            permission: t('cx.perm.' + mode),
            hint: t('cx.model.current'),
          }}
          permissionControl={<PermissionControl mode={mode} disabled={sending} onChange={setMode} />}
          footerControls={agent.deviceId ? <WorkspaceControl deviceId={agent.deviceId} cwd={cwd} disabled={sending} onChange={setCwd} /> : undefined}
          attachDisabled={t('live.att.unavailable')}
          allowNew={false}
        />}
        {sent ? null : <p className="chat-draft-note" role="note">{t('chat.draft.notCreated')}</p>}
      </div>
    </section>
  )
}
