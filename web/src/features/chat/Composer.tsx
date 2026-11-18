/** Composer: draft that survives reload, attachments (picker / paste / drop), slash commands, per-session model/effort/permission, queue-while-busy. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Paperclip, Send, Square, X, FileText } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { EFFORTS, PERMISSIONS, ENGINES, type Effort, type PermissionMode } from '../../lib/agentAdapter'
import type { UserAttachment } from '../../lib/agentEvents'
import { Button, IconButton, Overlay, cx } from '../../ui'
import type { Draft, SessionPrefs } from './useChatRuns'
import './chat-ext.css'

const MAX_FILE = 256 * 1024
const PASTE_AS_ATTACHMENT = 2000
let seq = 0
const aid = () => `at_${Date.now().toString(36)}_${seq++}`

export interface SlashCmd { id: 'plan' | 'compact'; labelKey: string }
const COMMANDS: SlashCmd[] = [{ id: 'plan', labelKey: 'cx.cmd.plan' }, { id: 'compact', labelKey: 'cx.cmd.compact' }]

export function Composer({ name, cli, engineId, draft, onDraft, prefs, onPrefs, busy, canSteer, disabled, notes, suggestions, onSend, onStop, onCommand, usage }: {
  name: string; cli: boolean; engineId?: string; draft: Draft; onDraft: (d: Draft) => void
  prefs: SessionPrefs; onPrefs: (p: Partial<SessionPrefs>) => void
  busy: boolean; canSteer: boolean; disabled: boolean; notes: string[]; suggestions?: string[]
  onSend: (text: string, attachments: UserAttachment[]) => void; onStop: () => void; onCommand: (c: SlashCmd['id']) => void
  usage?: { used: number; window: number }
}) {
  const t = useT()
  const { toast } = useStore()
  const ta = useRef<HTMLTextAreaElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const [drag, setDrag] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [confirmFull, setConfirmFull] = useState(false)
  const { text, attachments } = draft
  const engine = ENGINES.find((e) => e.id === engineId) ?? ENGINES[0]
  const set = (p: Partial<Draft>) => onDraft({ text, attachments, ...p })

  const fit = () => { const el = ta.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 180)}px` }
  useEffect(fit, [text])

  const slash = useMemo(() => (text.startsWith('/') && !text.includes(' ') ? COMMANDS.filter((c) => c.id.startsWith(text.slice(1).toLowerCase())) : []), [text])
  useEffect(() => setSlashIdx(0), [text])

  const addFiles = async (files: FileList | File[]) => {
    const next: UserAttachment[] = []
    for (const f of Array.from(files)) {
      const isImg = f.type.startsWith('image/')
      if (isImg) { next.push({ id: aid(), name: f.name || 'image', kind: 'image', size: f.size, preview: URL.createObjectURL(f) }); continue }
      if (f.size > MAX_FILE) { toast(t('cx.att.tooBig', { name: f.name })); continue }
      next.push({ id: aid(), name: f.name, kind: 'file', size: f.size, content: await f.text().catch(() => '') })
    }
    if (next.length) onDraft({ text, attachments: [...attachments, ...next] })
  }

  const run = (id: SlashCmd['id']) => { set({ text: '' }); if (id === 'plan') onPrefs({ plan: !prefs.plan }); else onCommand(id) }
  const submit = () => {
    const v = text.trim()
    if (slash.length && !disabled) { run(slash[slashIdx]?.id ?? slash[0].id); return }
    if ((!v && !attachments.length) || disabled) return
    onSend(v, attachments); onDraft({ text: '', attachments: [] })
  }
  const canSend = !disabled && (!!text.trim() || attachments.length > 0)

  return (
    <div className="chat-composer cx-composer" onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true) } }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files) }}>
      {!text && !attachments.length && suggestions?.length ? <div className="chat-suggest" role="group" aria-label={t('chat.suggest')}>{suggestions.map((c) => <button key={c} onClick={() => { set({ text: c }); ta.current?.focus() }}>{c}</button>)}</div> : null}
      {notes.map((n) => <div key={n} className="chat-note" role="status">{n}</div>)}
      {slash.length > 0 && <ul className="cx-slash" role="listbox" aria-label={t('cx.cmd.label')}>{slash.map((c, i) => <li key={c.id} role="option" aria-selected={i === slashIdx}><button type="button" className={cx(i === slashIdx && 'is-on')} onMouseDown={(e) => { e.preventDefault(); run(c.id) }}><code>/{c.id}</code><span>{t(c.labelKey)}</span></button></li>)}</ul>}
      <div className={cx('chat-box', text && 'has-text', drag && 'cx-drop')}>
        {attachments.length > 0 && (
          <div className="cx-att-row cx-att-draft">{attachments.map((a) => <span key={a.id} className="cx-att-chip">{a.preview ? <img src={a.preview} alt="" /> : <FileText size={13} aria-hidden />}<span className="clamp-1">{a.name}</span><button type="button" aria-label={t('cx.att.remove', { name: a.name })} onClick={() => onDraft({ text, attachments: attachments.filter((x) => x.id !== a.id) })}><X size={12} aria-hidden /></button></span>)}</div>
        )}
        <textarea ref={ta} className="chat-input" rows={1} value={text} disabled={disabled} aria-label={t('chat.input.label', { name })} placeholder={busy ? t('cx.input.busy') : t('chat.input.ph2', { name })}
          onChange={(e) => set({ text: e.target.value })}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files); if (files.length) { e.preventDefault(); void addFiles(files); return }
            const s = e.clipboardData.getData('text'); if (s.length > PASTE_AS_ATTACHMENT) { e.preventDefault(); onDraft({ text, attachments: [...attachments, { id: aid(), name: t('cx.att.pasted', { n: s.length }), kind: 'paste', size: s.length, content: s }] }) }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (slash.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setSlashIdx((i) => (i + (e.key === 'ArrowDown' ? 1 : slash.length - 1)) % slash.length); return }
            if (e.key === 'Escape' && slash.length) { set({ text: '' }); return }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
          }} />
        <div className="chat-box-row cx-box-row">
          <input ref={file} type="file" multiple hidden onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = '' }} />
          <IconButton icon={Paperclip} label={t('cx.att.add')} onClick={() => file.current?.click()} disabled={disabled} />
          {cli && <>
            <select className="cx-select" aria-label={t('cx.pref.model')} value={prefs.model ?? engine.models[0].id} onChange={(e) => onPrefs({ model: e.target.value })}>{engine.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
            {engine.efforts && <select className="cx-select" aria-label={t('cx.pref.effort')} value={prefs.effort} onChange={(e) => onPrefs({ effort: e.target.value as Effort })}>{EFFORTS.map((x) => <option key={x} value={x}>{t(`cx.effort.${x}`)}</option>)}</select>}
            <select className="cx-select" aria-label={t('cx.pref.permission')} value={prefs.permission} onChange={(e) => { const v = e.target.value as PermissionMode; if (v === 'full' && prefs.permission !== 'full') setConfirmFull(true); else onPrefs({ permission: v }) }}>{PERMISSIONS.map((x) => <option key={x} value={x}>{t(`cx.perm.${x}`)}</option>)}</select>
            <button type="button" className={cx('cx-toggle', prefs.plan && 'is-on')} aria-pressed={prefs.plan} onClick={() => onPrefs({ plan: !prefs.plan })}>{t('cx.pref.plan')}</button>
          </>}
          <span className="grow" />
          {usage && usage.window > 0 && <span className={cx('cx-usage', usage.used / usage.window > 0.8 && 'is-hot')} role="img" aria-label={t('cx.usage', { pct: Math.round((usage.used / usage.window) * 100) })} title={t('cx.usage', { pct: Math.round((usage.used / usage.window) * 100) })}>{Math.round((usage.used / usage.window) * 100)}%</span>}
          {busy && <IconButton className="chat-submit" icon={Square} label={t('chat.stop')} onClick={onStop} />}
          {(!busy || canSend) && <IconButton className={cx('chat-submit', canSend && 'is-ready')} icon={Send} label={busy ? t('cx.queue.add') : t('chat.send')} disabled={!canSend && !slash.length} onClick={submit} title={t('chat.enterHint')} />}
        </div>
      </div>
      <Overlay open={confirmFull} onClose={() => setConfirmFull(false)} title={t('cx.perm.confirm.title')}>
        <div className="stack gap-4">
          <p style={{ margin: 0 }}>{t('cx.perm.confirm.body')}</p>
          <div className="cx-confirm-actions"><Button variant="ghost" data-autofocus onClick={() => setConfirmFull(false)}>{t('common.cancel')}</Button><Button variant="primary" onClick={() => { onPrefs({ permission: 'full' }); setConfirmFull(false) }}>{t('cx.perm.confirm.ok')}</Button></div>
        </div>
      </Overlay>
    </div>
  )
}
