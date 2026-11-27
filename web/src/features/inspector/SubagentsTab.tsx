/**
 * Subagents tab (contract §2): runtime list with event-derived read-only fallback, status dots, mode badges, depth
 * indent; click a row to read that lane's transcript and (only when the runtime says `continuable`) continue it.
 *
 * Interaction/layout adapted from deepseek-harness (MIT) ui-subagent SubagentCatalog/SubagentReadOnlyComposer; see
 * NOTICE. The data contract and visual language are this platform's own (quiet rows, no cards).
 */
import { useMemo, useState } from 'react'
import { Send } from 'lucide-react'
import { ChevronLeft, RefreshCw } from '../../ui/icons'
import type { PageProps } from '../../App'
import type { AgentEvent } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { cx, IconButton, Skeleton } from '../../ui'
import { errText } from '../live/errors'
import { Transcript } from '../chat/Transcript'
import { entryStatus, laneTranscript, shortId, type SubagentEntry } from './model'
import type { InspectorStore } from './useInspector'

const noop = () => {}

/** Status dot: running pulses, inactive is grey, failed is red. Always paired with an accessible label. */
export function StatusDot({ status, label }: { status: 'running' | 'inactive' | 'failed'; label: string }) {
  return <span className={cx('cx-sub-dot', `is-${status}`)} role="img" aria-label={label} title={label} />
}

function ModeBadge({ mode }: { mode: SubagentEntry['mode'] }) {
  const t = useT()
  return <span className={cx('cx-sub-mode', `is-${mode}`)}>{t(`insp.sub.mode.${mode}`)}</span>
}

export function SubagentsTab({ store, sessionId, events, go }: {
  store: InspectorStore
  sessionId: string
  events: AgentEvent[]
  go: PageProps['go']
}) {
  const t = useT()
  const selected = store.selectedId ? store.subagents.find((entry) => entry.id === store.selectedId) : undefined
  if (selected) {
    return <SubagentDetail entry={selected} store={store} sessionId={sessionId} events={events} go={go} />
  }
  return (
    <div className="cx-sub-list">
      <div className="cx-inspector-listhead">
        <span className="cx-inspector-note grow">{t('insp.sub.hint')}</span>
        <IconButton icon={RefreshCw} size={14} label={t('insp.sub.refresh')} onClick={() => { void store.refresh() }} />
      </div>
      {store.subagents.length === 0 ? (
        store.loading ? <div className="cx-sub-skeletons"><Skeleton w="80%" h={28} /><Skeleton w="66%" h={28} /></div>
          : <div className="cx-inspector-empty">{t('insp.sub.empty')}</div>
      ) : (
        <ul className="cx-sub-rows" role="list">
          {store.subagents.map((entry) => {
            const status = entryStatus(entry)
            const name = entry.name || entry.label || t('insp.sub.nameFallback', { id: shortId(entry.id) })
            const depth = Math.max(1, entry.depth ?? 1)
            return (
              <li key={entry.id}>
                <button type="button" className="cx-sub-row" aria-label={t('insp.sub.openAria', { name })} title={entry.id}
                  style={{ paddingLeft: 10 + (depth - 1) * 14 }} onClick={() => store.selectSubagent(entry.id)}>
                  <StatusDot status={status} label={t(`insp.sub.status.${status}`)} />
                  <span className="cx-sub-name">{name}</span>
                  <ModeBadge mode={entry.mode} />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {store.loading && store.subagents.length > 0 && <div className="cx-inspector-note">{t('insp.loading')}</div>}
      {store.supported === false && <div className="cx-inspector-note">{t('insp.sub.unsupported')}</div>}
      {store.supported === null && store.error !== null && <div className="cx-inspector-note is-error">{errText(t, store.error)}</div>}
      {store.supported === false && store.subagents.length > 0 && <div className="cx-inspector-note">{t('insp.sub.fallback')}</div>}
    </div>
  )
}

function SubagentDetail({ entry, store, sessionId, events, go }: {
  entry: SubagentEntry
  store: InspectorStore
  sessionId: string
  events: AgentEvent[]
  go: PageProps['go']
}) {
  const t = useT()
  const status = entryStatus(entry)
  const transcript = useMemo(() => laneTranscript(events, entry.id), [events, entry.id])
  const name = entry.name || entry.label || t('insp.sub.nameFallback', { id: shortId(entry.id) })
  const canContinue = store.supported === true && entry.mode === 'continuable'
  return (
    <div className="cx-sub-detail">
      <header className="cx-sub-detail-head">
        <IconButton icon={ChevronLeft} size={16} label={t('insp.sub.back')} onClick={() => store.selectSubagent(null)} />
        <span className="cx-sub-detail-name" title={entry.id}>{name}</span>
        <ModeBadge mode={entry.mode} />
        <StatusDot status={status} label={t(`insp.sub.status.${status}`)} />
      </header>
      <div className="cx-sub-transcript">
        <Transcript nodes={transcript.nodes} turns={transcript.turns} running={status === 'running'} chiefSession={false}
          canResult={false} onResult={noop} go={go} onOpenFile={store.openFile}
          empty={<div className="cx-inspector-empty">{t('insp.sub.detail.empty')}</div>} loading={null} />
      </div>
      {canContinue
        ? <SubagentComposer entry={entry} sessionId={sessionId} store={store} />
        : <div className="cx-inspector-readonly" role="status">
            {store.supported === false
              ? t('insp.sub.unsupported')
              : entry.mode === 'one-shot'
                ? t('insp.sub.readonly.oneShot')
                : entry.mode === 'external'
                  ? t('insp.sub.readonly.external')
                  : t('insp.sub.readonly.unknown')}
          </div>}
    </div>
  )
}

function SubagentComposer({ entry, sessionId, store }: { entry: SubagentEntry; sessionId: string; store: InspectorStore }) {
  const t = useT()
  const { toast } = useStore()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const send = () => {
    const value = text.trim()
    if (!value || sending) return
    setSending(true)
    setError(null)
    void hubClient.post(`/api/v1/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(entry.id)}/messages`, { text: value })
      .then(() => {
        setText('')
        toast(t('insp.sub.sent'))
        void store.refresh()
      })
      .catch((e: unknown) => {
        const code = isApiError(e) ? e.code : 'E_NETWORK'
        setError(code === 'E_SUBAGENT_NOT_RESUMABLE'
          ? t('insp.sub.err.notResumable')
          : code === 'E_DEVICE_OFFLINE'
            ? t('insp.sub.err.offline')
            : code === 'E_SUBAGENT_UNAVAILABLE'
              ? t('insp.sub.err.unavailable')
              : t('insp.sub.err.code', { code }))
      })
      .finally(() => setSending(false))
  }
  return (
    <div className="cx-sub-composer">
      {error !== null && <div className="cx-sub-composer-error" role="alert">{error}</div>}
      <textarea className="cx-sub-input" rows={2} value={text} aria-label={t('insp.sub.composer.label')}
        placeholder={t('insp.sub.composer.ph')} disabled={sending}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() }
        }} />
      <div className="cx-sub-composer-row">
        <span className="cx-inspector-note grow">{t('insp.sub.composer.hint')}</span>
        <button type="button" className="cx-sub-send" disabled={sending || !text.trim()} onClick={send}>
          {sending ? <RefreshCw size={13} className="cx-spin" aria-hidden /> : <Send size={13} aria-hidden />}
          {sending ? t('insp.sub.sending') : t('insp.sub.send')}
        </button>
      </div>
    </div>
  )
}

