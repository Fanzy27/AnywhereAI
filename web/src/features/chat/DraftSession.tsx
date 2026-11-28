/**
 * Unsaved "new session" composer page (`#/chat/new~<agent>`).
 *
 * Clicking `+` opens this page instead of creating a row: nothing exists on the hub yet, the device is not asked to open an
 * engine session, and the left list stays untouched. The page can still choose the workspace (device-local), permission,
 * model/effort. The session is created only when the first message is sent — then we create it with those choices, deliver
 * the message, and the page hands the new session back to the chat page. While this page is shown, `+` does nothing
 * (the shared window bar focuses this draft instead of creating another; switching agents opens that agent's own draft).
 */
import { useMemo, useState } from 'react'
import { Send } from 'lucide-react'
import type { Agent } from '../../data/types'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { hubClient } from '../../lib/api'
import { errText } from '../live/errors'
import { useAgentCatalog } from '../../lib/api/catalog'
import { Composer } from './Composer'
import { PermissionControl, WorkspaceControl } from './WorkspaceControl'
import { defaultPrefs } from './useChatRuns'
import { Dot, cx, platformIcon } from '../../ui'
import './chat-draft.css'

/** What the user chose on the draft page; the chat page turns it into a real session in the background. */
export interface DraftStart { cwd?: string; permissionMode: 'read' | 'write' | 'full'; model?: string; effort?: string }

export function DraftSession({ agent, initialText, onStart }: {
  agent: Agent
  /** A first message whose session failed to open: handed back so it is not lost. */
  initialText?: string
  /** Send pressed: the chat page enters the conversation at once, then creates the session and delivers the message. */
  onStart: (start: DraftStart, firstMessage: string) => void
}) {
  const t = useT()
  const { devices, toast, online } = useStore()
  const device = devices.find((d) => d.id === agent.deviceId)
  const deviceOnline = online && device?.state !== 'offline' && agent.state !== 'offline'
  const catalog = useAgentCatalog(deviceOnline && agent.deviceId ? agent.id : undefined, agent.deviceId ?? undefined)
  const [draft, setDraft] = useState({ text: initialText ?? '', attachments: [] as never[] })
  const [cwd, setCwd] = useState<string | undefined>(undefined)
  const [mode, setMode] = useState<'read' | 'write' | 'full'>(agent.defaultPermission ?? 'write')
  const [model, setModel] = useState<string | undefined>(undefined)
  const [effort, setEffort] = useState<string | undefined>(undefined)

  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const DevIcon = device ? platformIcon[device.platform] : undefined
  const presence = agent.state === 'offline' ? 'offline' : device?.state === 'intermittent' ? 'intermittent' : 'online'
  const presenceLabel = t(`status.device.${presence}`)
  const liveModel = model ?? catalog.data?.model ?? agent.model
  const prefs = useMemo(() => ({ ...defaultPrefs(mode !== 'read'), permission: mode, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }), [mode, model, effort])

  const submit = (text: string, attachments: { name: string }[]) => {
    const body = (text || attachments.map((a) => a.name).join(', ')).trim()
    if (!body) return
    if (!agent.deviceId) { toast(t('live.chat.noDevice'), { tone: 'danger' }); return }
    // No waiting here: the chat page opens the conversation immediately, so there is no intermediate "opening" screen.
    onStart({ ...(cwd && !cwd.startsWith('~') ? { cwd } : {}), permissionMode: mode, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, body)
  }

  const notes = deviceOnline ? [] : [t('live.chat.offline', { name: agent.name })]

  return (
    <section className="chat-draft" aria-label={t('chat.draft.label', { name: agent.name })}>
      <div className="chat-draft-body">
        <div className="chat-draft-hero">
          <span className={cx('chat-draft-icon')} aria-hidden><Send size={18} /></span>
          <h1>{t('chat.draft.title')}</h1>
          <p>{t('chat.draft.body', { name: agent.name })}</p>
          {(device || agent.deviceName) && <span className={cx('chat-draft-device', agent.state === 'offline' && 'is-offline')} title={`${device?.name ?? agent.deviceName ?? ''} · ${presenceLabel} · ${t(`status.agent.${agent.state}`)}`}>
            <Dot state={presence} />{DevIcon && <DevIcon size={12} aria-hidden />}<span className="chat-draft-device-name">{device?.name ?? agent.deviceName}</span>
          </span>}
        </div>
        <Composer
          name={agent.name}
          cli={cli}
          draft={draft as never}
          onDraft={(d) => setDraft({ text: d.text, attachments: (d.attachments ?? []) as never[] })}
          prefs={prefs as never}
          onPrefs={() => undefined}
          busy={false}
          canSteer={false}
          disabled={!deviceOnline}
          notes={notes}
          onSend={submit}
          onStop={() => undefined}
          onCommand={() => undefined}
          catalog={catalog.data ? { ...catalog.data, loading: catalog.loading } : undefined}
          catalogNote={!deviceOnline ? t('pick.offline') : catalog.error ? errText(t, catalog.error.code) : undefined}
          onConfigure={(patch) => { if (patch.model !== undefined) setModel(patch.model); if (patch.effort !== undefined) setEffort(patch.effort) }}
          runtime={{
            model: liveModel,
            permission: t('cx.perm.' + mode),
            hint: t('cx.model.current'),
          }}
          permissionControl={<PermissionControl mode={mode} disabled={false} onChange={setMode} />}
          footerControls={agent.deviceId ? <WorkspaceControl deviceId={agent.deviceId} cwd={cwd} disabled={false} onChange={setCwd} /> : undefined}
          attachDisabled={t('live.att.unavailable')}
          allowNew={false}
        />
        <p className="chat-draft-note" role="note">{t('chat.draft.notCreated')}</p>
      </div>
    </section>
  )
}
