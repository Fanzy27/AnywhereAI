/** Sources: configured connections on the left, monitoring and connection settings on the right. Own work. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, FileUp, Mail, Webhook } from 'lucide-react'
import { Copy, Mic, Plus, Radio, RefreshCw, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useT, useLang, type TFn } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getHub, useHub, hubKey } from '../../lib/api/hub'
import { isApiError } from '../../lib/api/client'
import {
  sourcesApi,
  type CreateSourceInput,
  type InfoSource,
  type ImportResult,
  type MonitorTarget,
  type SourceEvent,
  type SourceKind,
  type SourceSubject,
  type SubjectKind,
} from '../../lib/api/sources'
import { BrandIcon, Button, EmptyState, Overlay, ConfirmDialog, cx, type IconComponent } from '../../ui'
import { SourceAnalysis } from '../../features/extraction/ExtractionAnalysis'
import { chatMetadata, scopeImport } from './importScope'
import { MonitorCard } from '../../features/extraction/MonitorCard'
import './sources.css'
const KINDS: SourceKind[] = ['wechat', 'feishu', 'meeting', 'email', 'webhook']
/** WeChat and Feishu show their own marks (ui/brands.tsx). */
const WeChatMark: IconComponent = ({ size = 16, className }) => <BrandIcon brand="wechat" variant="mono" size={size} className={className} />
const FeishuMark: IconComponent = ({ size = 16, className }) => <BrandIcon brand="feishu" variant="mono" size={size} className={className} />
const ICONS: Record<string, IconComponent> = {
  wechat: WeChatMark,
  feishu: FeishuMark,
  meeting: Mic,
  email: Mail,
  webhook: Webhook,
}
const SUBJECTS: SubjectKind[] = [
  'person',
  'group',
  'channel',
  'meeting',
  'mailbox',
  'feed',
]
const errorCode = (e: unknown) =>
  isApiError(e)
    ? e.code
    : e instanceof Error && /^E_[A-Z0-9_]+$/.test(e.message)
      ? e.message
      : 'E_NETWORK'
const targetOf = (s: SourceSubject, enabled = true): MonitorTarget => ({
  ...s,
  enabled,
  note: '',
})
const mergeTargets = (
  a: MonitorTarget[],
  subjects: SourceSubject[],
  enabled: boolean,
) => [
  ...a,
  ...subjects
    .filter((s) => !a.some((t) => t.id === s.id))
    .map((s) => targetOf(s, enabled)),
]
const imported = (t: TFn, r: ImportResult) =>
  t('sources.importResult', {
    n: r.accepted,
    d: r.duplicates,
    f: r.filtered ?? 0,
  })
export default function Sources({ param, go }: PageProps) {
  const t = useT(),
    hub = useHub(),
    { toast } = useStore()
  const [sources, setSources] = useState<InfoSource[]>([]),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('')
  const [adding, setAdding] = useState(false),
    [credential, setCredential] = useState<{
      source: InfoSource
      token: string
    } | null>(null)
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    if (!hub) return
    const g = ++generation.current
    setLoading(true)
    try {
      const out = await sourcesApi.list()
      if (g === generation.current) {
        setSources(out.sources)
        setError('')
      }
    } catch (e) {
      if (g === generation.current) setError(errorCode(e))
    } finally {
      if (g === generation.current) setLoading(false)
    }
  }, [hub])
  useEffect(() => {
    setSources([])
    setCredential(null)
    setAdding(false)
    void refresh()
    const timer = setInterval(() => void refresh(), 15000)
    return () => {
      generation.current++
      clearInterval(timer)
    }
  }, [refresh])
  const selected = sources.find((s) => s.id === param) ?? sources[0]
  if (!hub)
    return (
      <div className="page">
        <EmptyState
          icon={Radio}
          title={t('sources.title')}
          body={t('sources.connectFirst')}
          action={
            <Button onClick={() => go('settings', 'server')}>
              {t('sources.server')}
            </Button>
          }
        />
      </div>
    )
  return (
    <div className="sources-page sources-workspace">
      <aside className="sources-sidebar" aria-label={t('sources.connected')}>
        <div className="sources-sidebar-head">
          <h1>{t('sources.title')}</h1>
          <Button
            variant="ghost"
            icon={RefreshCw}
            aria-label={t('sources.refresh')}
            disabled={loading}
            onClick={() => void refresh()}
          />
        </div>
        <MonitorCard />
        <Button
          className="sources-add"
          variant={adding ? 'primary' : 'secondary'}
          icon={Plus}
          onClick={() => {
            setAdding(true)
            setError('')
          }}
        >
          {t('sources.add')}
        </Button>
        <nav className="sources-connections">
          {sources.map((s) => {
            const Icon = ICONS[s.kind]
            return (
              <button
                key={s.id}
                className={cx(
                  'sources-connection',
                  !adding && selected?.id === s.id && 'active',
                )}
                aria-current={
                  !adding && selected?.id === s.id ? 'page' : undefined
                }
                onClick={() => {
                  setAdding(false)
                  go('sources', s.id)
                }}
              >
                <Icon size={20} />
                <span>
                  <strong>{s.name}</strong>
                  <small className={'source-state is-' + s.state}>
                    {t('sources.state.' + s.state)}
                  </small>
                </span>
              </button>
            )
          })}
        </nav>
        {!loading && sources.length === 0 && (
          <p className="sources-sidebar-empty">{t('sources.onlyConfigured')}</p>
        )}
        <p className="sources-sidebar-note">{t('sources.sidebarHint')}</p>
      </aside>
      <section
        className="sources-content"
        aria-label={t('sources.configuration')}
      >
        {error && (
          <div className="sources-error" role="alert">
            {t('sources.error', { code: error })}
          </div>
        )}
        {adding ? (
          <SourceSetup
            key={hubKey(hub)}
            sources={sources}
            onCancel={() => setAdding(false)}
            onCreated={async (source, token, results) => {
              if (getHub() !== hub) return
              await refresh()
              if (getHub() !== hub) return
              setAdding(false)
              go('sources', source.id)
              if (source.connectionMode === 'bridge')
                setCredential({ source, token })
              if (results) toast(imported(t, results))
            }}
          />
        ) : selected ? (
          <SourceDetails
            key={hubKey(hub) + ':' + selected.id}
            source={selected}
            onChanged={refresh}
            onCredential={(token) => setCredential({ source: selected, token })}
            onDeleted={async () => {
              await refresh()
              go('sources')
            }}
          />
        ) : (
          <EmptyState
            icon={Radio}
            title={loading ? t('common.loading') : t('sources.empty')}
            body={t('sources.emptyConfigured')}
            action={
              <Button onClick={() => setAdding(true)}>
                {t('sources.add')}
              </Button>
            }
          />
        )}
      </section>
      <CredentialDialog
        value={credential}
        onClose={() => setCredential(null)}
      />
    </div>
  )
}

interface ExportFile {
  name: string
  data: unknown
  input: unknown
}
function SourceSetup({
  sources,
  onCancel,
  onCreated,
}: {
  sources: InfoSource[]
  onCancel(): void
  onCreated(
    source: InfoSource,
    token: string,
    result: ImportResult | null,
  ): Promise<void>
}) {
  const t = useT(),
    hub = useHub()
  const [kind, setKind] = useState<SourceKind>('wechat'),
    [mode, setMode] = useState<'file' | 'bridge'>('bridge'),
    [account, setAccount] = useState(''),
    [targets, setTargets] = useState<MonitorTarget[]>([])
  const [files, setFiles] = useState<ExportFile[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [retention, setRetention] = useState(30)
  const [format, setFormat] = useState('chatlab')
  const [created, setCreated] = useState<{
    source: InfoSource
    token: string
  } | null>(null)
  const input = useRef<HTMLInputElement>(null),
    alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const changeKind = (k: SourceKind) => {
    setKind(k)
    setTargets([])
    setFiles([])
    setFormat(k === 'wechat' ? 'chatlab' : 'text')
    setError('')
  }
  const readFiles = async (list: FileList | null) => {
    if (!list) return
    setBusy(true)
    setError('')
    try {
      const next: ExportFile[] = [],
        subjects: SourceSubject[] = []
      if (files.length + list.length > 10)
        throw new Error('E_EXPORT_SIZE_LIMIT')
      for (const f of Array.from(list)) {
        if (f.size > 1500000) throw new Error('E_EXPORT_SIZE_LIMIT')
        const raw = await f.text()
        if (format === 'text') {
          const subject = {
            id: 'manual-' + crypto.randomUUID(),
            kind:
              kind === 'email'
                ? 'mailbox'
                : kind === 'meeting'
                  ? 'meeting'
                  : 'feed',
            label: f.name,
          } as SourceSubject
          subjects.push(subject)
          next.push({
            name: f.name,
            data: raw,
            input: {
              format: 'normalized',
              events: [
                {
                  externalId: 'manual-' + crypto.randomUUID(),
                  occurredAt: new Date().toISOString(),
                  kind:
                    kind === 'email'
                      ? 'email'
                      : kind === 'meeting'
                        ? 'meeting'
                        : 'note',
                  title: f.name,
                  text: raw,
                  subject,
                },
              ],
            },
          })
          continue
        }
        let data: unknown
        try {
          data = JSON.parse(raw)
        } catch {
          throw new Error('E_EXPORT_JSON')
        }
        if (format === 'chatlab')
          subjects.push(
            ...(await sourcesApi.preview(chatMetadata(data))).subjects,
          )
        else {
          const events = Array.isArray(data)
            ? data
            : (data as { events?: unknown[] })?.events
          if (!Array.isArray(events) || !events.length)
            throw new Error('E_VALIDATION')
          for (const event of events) {
            const s = event?.subject as SourceSubject | undefined
            if (!s?.id || !SUBJECTS.includes(s.kind) || !s.label)
              throw new Error('E_SUBJECT_REQUIRED')
            subjects.push(s)
          }
        }
        next.push({
          name: f.name,
          data,
          input:
            format === 'chatlab'
              ? { format, data }
              : {
                  format: 'normalized',
                  events: Array.isArray(data)
                    ? data
                    : (data as { events: unknown[] }).events,
                },
        })
      }
      if (!alive.current || getHub() !== hub) return
      setFiles((cur) => [...cur, ...next])
      setTargets((cur) => mergeTargets(cur, subjects, true))
    } catch (e) {
      if (alive.current) setError(errorCode(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  const create = async () => {
    if (busy || !targets.some((s) => s.enabled)) return
    setBusy(true)
    setError('')
    try {
      let out = created
      if (!out) {
        const same = sources.filter((s) => s.kind === kind).length
        const name =
          t('sources.kind.' + kind) +
          (account.trim()
            ? ' · ' + account.trim()
            : same
              ? ' ' + (same + 1)
              : '')
        const config: CreateSourceInput = {
          kind,
          name,
          retentionDays: retention,
          staleAfterMinutes: 60,
          cloudAnalysis: false,
          connectionMode: mode,
          monitoring: { mode: 'selected', targets },
        }
        out = await sourcesApi.create(config)
        if (!alive.current || getHub() !== hub) return
        setCreated(out)
      }
      const result: ImportResult = { accepted: 0, duplicates: 0, filtered: 0 }
      for (const f of files) {
        const scoped = scopeImport(f.input, targets)
        result.filtered = (result.filtered ?? 0) + scoped.filtered
        if (!scoped.input) continue
        const r = await sourcesApi.import(out.source.id, scoped.input)
        result.accepted += r.accepted
        result.duplicates += r.duplicates
        result.filtered = (result.filtered ?? 0) + (r.filtered ?? 0)
      }
      if (alive.current && getHub() === hub)
        await onCreated(out.source, out.token, result)
    } catch (e) {
      if (alive.current) setError(errorCode(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  return (
    <div className="sources-setup">
      <header className="sources-detail-header">
        <div>
          <h2>{t('sources.add')}</h2>
          <p>{t('sources.setupIntro')}</p>
        </div>
        <Button
          variant="ghost"
          icon={X}
          aria-label={t('common.cancel')}
          onClick={onCancel}
          disabled={busy}
        />
      </header>
      {error && (
        <div className="sources-error" role="alert">
          {t('sources.error', { code: error })}
        </div>
      )}
      <fieldset disabled={busy || !!created} className="sources-form">
        <legend>{t('sources.chooseService')}</legend>
        <div className="sources-service-picker">
          {KINDS.map((k) => {
            const Icon = ICONS[k]
            return (
              <button
                key={k}
                aria-pressed={kind === k}
                onClick={() => changeKind(k)}
              >
                <Icon size={21} />
                {t('sources.kind.' + k)}
              </button>
            )
          })}
        </div>
        <label>
          {t('sources.accountOptional')}
          <input
            className="input"
            value={account}
            maxLength={100}
            onChange={(e) => setAccount(e.target.value)}
            placeholder={t('sources.accountExample')}
          />
        </label>
        <h3>{t('sources.chooseConnection')}</h3>
        <div className="sources-method-picker">
          <button
            aria-pressed={mode === 'file'}
            onClick={() => {
              setMode('file')
              setTargets([])
              setFiles([])
            }}
          >
            <strong>{t('sources.fileMode')}</strong>
            <span>{t('sources.fileModeHint')}</span>
          </button>
          <button
            aria-pressed={mode === 'bridge'}
            onClick={() => {
              setMode('bridge')
              setTargets([])
              setFiles([])
            }}
          >
            <strong>{t('sources.bridgeMode')}</strong>
            <span>{t('sources.bridgeModeHint')}</span>
          </button>
        </div>
        <ConnectionSteps kind={kind} mode={mode} />
        {mode === 'file' && (
          <div className="sources-file-select">
            <select
              className="input"
              aria-label={t('sources.format')}
              value={format}
              onChange={(e) => {
                setFormat(e.target.value)
                setFiles([])
                setTargets([])
              }}
            >
              <option value="chatlab">ChatLab JSON</option>
              <option value="normalized">{t('sources.normalized')}</option>
              {kind !== 'wechat' && (
                <option value="text">{t('sources.text')}</option>
              )}
            </select>
            <input
              type="file"
              hidden
              ref={input}
              multiple
              accept=".json,.txt,.md"
              onChange={(e) => {
                void readFiles(e.target.files)
                e.target.value = ''
              }}
            />
            <Button icon={FileUp} onClick={() => input.current?.click()}>
              {t('sources.chooseFiles')}
            </Button>
            {files.length > 0 && (
              <ul>
                {files.map((f, i) => (
                  <li key={i}>{f.name}</li>
                ))}
              </ul>
            )}
            <p>{t('sources.filePreviewPrivacy')}</p>
          </div>
        )}
        <h3>{t('sources.monitorTargets')}</h3>
        <p className="muted">
          {t(kind === 'wechat' ? 'sources.wechatScope' : 'sources.scopeHint')}
        </p>
        <TargetEditor
          value={targets}
          onChange={setTargets}
          manual={mode === 'bridge'}
          kind={kind}
        />
        {mode === 'file' && !targets.length && (
          <p className="sources-inline-empty">
            {t('sources.fileDiscoverHint')}
          </p>
        )}
        <label>
          {t('sources.retention')}
          <select
            className="input"
            value={retention}
            onChange={(e) => setRetention(Number(e.target.value))}
          >
            {[7, 30, 90, 365].map((n) => (
              <option key={n} value={n}>
                {t('sources.days', { n })}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      <p className="sources-privacy-note">{t('sources.notesBoundary')}</p>
      <div className="sources-actions">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button
          variant="primary"
          disabled={
            busy ||
            !targets.some((s) => s.enabled) ||
            (mode === 'file' && !files.length)
          }
          onClick={() => void create()}
        >
          {busy
            ? t('common.loading')
            : created
              ? t('sources.retrySetup')
              : t('sources.finishSetup')}
        </Button>
      </div>
      {created && <p>{t('sources.createdRetryHint')}</p>}
    </div>
  )
}

function TargetEditor({
  value,
  onChange,
  manual = true,
  kind,
}: {
  value: MonitorTarget[]
  onChange(value: MonitorTarget[]): void
  manual?: boolean
  kind: SourceKind
}) {
  const t = useT(),
    [show, setShow] = useState(false),
    [id, setId] = useState(''),
    [label, setLabel] = useState(''),
    [subjectKind, setSubjectKind] = useState<SubjectKind>(
      kind === 'wechat'
        ? 'person'
        : kind === 'feishu'
          ? 'channel'
          : kind === 'email'
            ? 'mailbox'
            : kind === 'meeting'
              ? 'meeting'
              : 'feed',
    )
  const change = (index: number, patch: Partial<MonitorTarget>) =>
    onChange(value.map((v, i) => (i === index ? { ...v, ...patch } : v)))
  return (
    <div className="sources-target-editor">
      <div className="sources-target-list">
        {value.map((v, i) => (
          <article
            className={cx('sources-target', !v.enabled && 'disabled')}
            key={v.id}
          >
            <label className="sources-target-check">
              <input
                type="checkbox"
                checked={v.enabled}
                onChange={(e) => change(i, { enabled: e.target.checked })}
              />
              <span>
                <strong>{v.label}</strong>
                <small>{t('sources.subject.' + v.kind)}</small>
              </span>
            </label>
            <code className="sources-target-id">{v.id}</code>
            <label className="sources-target-note-label">
              {t('sources.targetNote')}
              <textarea
                className="input sources-target-note"
                value={v.note}
                maxLength={2000}
                onChange={(e) => change(i, { note: e.target.value })}
                placeholder={t('sources.noteExample')}
              />
            </label>
          </article>
        ))}
      </div>
      {manual && (
        <>
          <Button variant="ghost" icon={Plus} onClick={() => setShow(!show)}>
            {t('sources.addTarget')}
          </Button>
          {show && (
            <div className="sources-manual-target">
              <p>{t('sources.manualTargetHint')}</p>
              <label>
                {t('sources.targetType')}
                <select
                  className="input"
                  value={subjectKind}
                  onChange={(e) =>
                    setSubjectKind(e.target.value as SubjectKind)
                  }
                >
                  {SUBJECTS.map((k) => (
                    <option key={k} value={k}>
                      {t('sources.subject.' + k)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('sources.targetLabel')}
                <input
                  className="input"
                  value={label}
                  maxLength={200}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </label>
              <label>
                {t('sources.targetId')}
                <input
                  className="input"
                  value={id}
                  maxLength={300}
                  onChange={(e) => setId(e.target.value)}
                  placeholder={kind === 'wechat' ? 'wechat:group:…' : ''}
                />
              </label>
              <Button
                disabled={
                  !id.trim() ||
                  !label.trim() ||
                  value.some((v) => v.id === id.trim())
                }
                onClick={() => {
                  onChange([
                    ...value,
                    {
                      id: id.trim(),
                      label: label.trim(),
                      kind: subjectKind,
                      enabled: true,
                      note: '',
                    },
                  ])
                  setId('')
                  setLabel('')
                  setShow(false)
                }}
              >
                {t('sources.addTarget')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function ConnectionSteps({
  kind,
  mode,
}: {
  kind: SourceKind
  mode: 'file' | 'bridge'
}) {
  const t = useT()
  return (
    <div className="sources-connection-steps">
      <p>{t('sources.guide.' + kind)}</p>
      <ol>
        {mode === 'file' ? (
          <>
            <li>
              {t(
                kind === 'wechat'
                  ? 'sources.wechatExportStep'
                  : 'sources.exportStep',
              )}
            </li>
            <li>{t('sources.fileSelectStep')}</li>
            <li>{t('sources.selectTargetsStep')}</li>
          </>
        ) : (
          <>
            <li>{t('sources.adapterStep')}</li>
            <li>{t('sources.configureTargetsStep')}</li>
            <li>{t('sources.connectorConfigStep')}</li>
          </>
        )}
      </ol>
      {kind === 'wechat' && (
        <p>
          <a
            href="https://github.com/hicccc77/WeFlow"
            target="_blank"
            rel="noreferrer"
          >
            WeFlow ↗
          </a>{' '}
          · {t('sources.weflowVersion')}
        </p>
      )}
      {mode === 'bridge' && <p>{t('sources.bridgeLimit')}</p>}
    </div>
  )
}

function SourceDetails({
  source,
  onChanged,
  onCredential,
  onDeleted,
}: {
  source: InfoSource
  onChanged(): Promise<void>
  onCredential(token: string): void
  onDeleted(): Promise<void>
}) {
  const t = useT(),
    lang = useLang(),
    hub = useHub(),
    { toast } = useStore()
  const [tab, setTab] = useState<'monitor' | 'analysis' | 'connect' | 'events' | 'settings'>(
      'monitor',
    ),
    [targets, setTargets] = useState(source.monitoring?.targets ?? []),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [catalog, setCatalog] = useState<SourceSubject[]>([]),
    [events, setEvents] = useState<SourceEvent[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [remove, setRemove] = useState(false),
    [rotate, setRotate] = useState(false)
  const [text, setText] = useState(''),
    [format, setFormat] = useState(
      source.kind === 'wechat' ? 'chatlab' : 'text',
    ),
    [manualSubject, setManualSubject] = useState('')
  const [dirty, setDirty] = useState(false)
  const input = useRef<HTMLInputElement>(null),
    alive = useRef(true),
    draft = useRef<{ key: string; input: unknown } | null>(null)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    if (!dirty) setTargets(source.monitoring?.targets ?? [])
  }, [source.monitoring, dirty])
  const run = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      if (alive.current && getHub() === hub) setError(errorCode(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  const valid = () => alive.current && getHub() === hub
  const loadEvents = async (before?: string) => {
    const out = await sourcesApi.events(source.id, before)
    if (valid()) {
      setEvents((cur) => (before ? [...cur, ...out.events] : out.events))
      setCursor(out.nextCursor)
    }
  }
  const loadCatalog = async () => {
    const out = await sourcesApi.catalog(source.id)
    if (valid()) setCatalog(out.subjects)
  }
  useEffect(() => {
    void run(async () => {
      await loadCatalog()
      await loadEvents()
    })
  }, [])
  const saveTargets = async () =>
    run(async () => {
      await sourcesApi.patch(source.id, {
        monitoring: { mode: 'selected', targets },
      })
      if (valid()) {
        setDirty(false)
        await onChanged()
        toast(t('sources.savedTargets'))
      }
    })
  const importRecords = async () =>
    run(async () => {
      let payload: unknown
      if (format === 'text') {
        const subject = targets.find((v) => v.id === manualSubject && v.enabled)
        if (!subject || !text.trim()) throw new Error('E_SUBJECT_REQUIRED')
        const key = JSON.stringify([subject.id, text])
        if (draft.current?.key !== key)
          draft.current = {
            key,
            input: {
              format: 'normalized',
              events: [
                {
                  externalId: 'manual-' + crypto.randomUUID(),
                  occurredAt: new Date().toISOString(),
                  kind:
                    source.kind === 'email'
                      ? 'email'
                      : source.kind === 'meeting'
                        ? 'meeting'
                        : 'note',
                  text: text.trim(),
                  subject: {
                    id: subject.id,
                    kind: subject.kind,
                    label: subject.label,
                  },
                },
              ],
            },
          }
        payload = draft.current.input
      } else {
        let data
        try {
          data = JSON.parse(text)
        } catch {
          throw new Error('E_EXPORT_JSON')
        }
        payload =
          format === 'chatlab'
            ? { format, data }
            : {
                format: 'normalized',
                events: Array.isArray(data) ? data : data.events,
              }
      }
      const scoped = scopeImport(payload, source.monitoring?.targets ?? [])
      const out = scoped.input
        ? await sourcesApi.import(source.id, scoped.input)
        : { accepted: 0, duplicates: 0, filtered: 0 }
      out.filtered = (out.filtered ?? 0) + scoped.filtered
      if (valid()) {
        toast(imported(t, out))
        setText('')
        draft.current = null
        await loadEvents()
        await onChanged()
      }
    })
  const when = (n: number | null) =>
    n
      ? new Date(n).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')
      : t('sources.never')
  return (
    <div className="sources-details">
      <header className="sources-detail-header">
        <div>
          <h2>{source.name}</h2>
          <p>
            {t('sources.kind.' + source.kind)} ·{' '}
            <span className={'source-state is-' + source.state}>
              {t('sources.state.' + source.state)}
            </span>
          </p>
        </div>
        <Button
          variant="ghost"
          icon={RefreshCw}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await onChanged()
              await loadCatalog()
              if (tab === 'events') await loadEvents()
            })
          }
        >
          {t('sources.refresh')}
        </Button>
      </header>
      {error && (
        <div className="sources-error" role="alert">
          {t('sources.error', { code: error })}
        </div>
      )}
      <nav className="sources-tabs" aria-label={t('sources.views')}>
        {(['monitor', 'analysis', 'connect', 'events', 'settings'] as const).map((v) => (
          <button
            key={v}
            aria-current={tab === v ? 'page' : undefined}
            onClick={() => setTab(v)}
          >
            {t('sources.tab.' + v)}
          </button>
        ))}
      </nav>
      {tab === 'monitor' ? (
        <>
          <h3>{t('sources.monitorTargets')}</h3>
          <p className="muted">
            {t(
              source.kind === 'wechat'
                ? 'sources.wechatScope'
                : 'sources.scopeHint',
            )}
          </p>
          {source.monitoring?.mode === 'all' && (
            <div className="sources-warning">{t('sources.legacyScope')}</div>
          )}
          <fieldset className="sources-form" disabled={busy}>
            <TargetEditor
              value={targets}
              kind={source.kind}
              onChange={(value) => {
                setTargets(value)
                setDirty(true)
              }}
            />
            {catalog.some((s) => !targets.some((v) => v.id === s.id)) && (
              <section className="sources-catalog">
                <h3>{t('sources.discoveredTargets')}</h3>
                <p>{t('sources.discoveredHint')}</p>
                {catalog
                  .filter((s) => !targets.some((v) => v.id === s.id))
                  .map((s) => (
                    <Button
                      variant="ghost"
                      key={s.id}
                      icon={Plus}
                      onClick={() => {
                        setTargets((cur) => mergeTargets(cur, [s], true))
                        setDirty(true)
                      }}
                    >
                      {s.label} · {t('sources.subject.' + s.kind)}
                    </Button>
                  ))}
              </section>
            )}
            <div className="sources-actions">
              <Button variant="ghost" onClick={() => void run(loadCatalog)}>
                {t('sources.refreshCatalog')}
              </Button>
              <Button
                variant="primary"
                disabled={!targets.length || !dirty}
                onClick={() => void saveTargets()}
              >
                {t('sources.saveTargets')}
              </Button>
            </div>
          </fieldset>
          <p>{t('sources.notesBoundary')}</p>
        </>
      ) : tab === 'analysis' ? (
        <SourceAnalysis key={source.id} sourceId={source.id} />
      ) : tab === 'connect' ? (
        <>
          <h3>{t('sources.connectionCurrent')}</h3>
          <p>
            {t(
              source.connectionMode === 'bridge'
                ? 'sources.bridgeMode'
                : 'sources.fileMode',
            )}
          </p>
          <ConnectionSteps
            kind={source.kind}
            mode={source.connectionMode ?? 'file'}
          />
          <div className="sources-protocol">
            <h3>{t('sources.protocolTitle')}</h3>
            <p>{t('sources.protocolHint')}</p>
            <code>GET /api/v1/ingest/config</code>
            <code>POST /api/v1/ingest/catalog</code>
            <code>POST /api/v1/ingest/events</code>
            <code>POST /api/v1/ingest/import</code>
            <code>POST /api/v1/ingest/heartbeat</code>
            <p>{t('sources.tokenScope')}</p>
            <Button onClick={() => setRotate(true)} disabled={busy}>
              {t('sources.configureBridge')}
            </Button>
          </div>
          <p>{t('sources.fileBridge')}</p>
        </>
      ) : tab === 'events' ? (
        <>
          <div className="sources-summary">
            <span>
              {t('sources.last', { time: when(source.lastReceivedAt) })}
            </span>
            <span>
              {t('sources.heartbeat', { time: when(source.lastHeartbeatAt) })}
            </span>
            <span>
              {source.eventCount} {t('sources.records')}
            </span>
          </div>
          <div className="sources-import">
            <h3>{t('sources.import')}</h3>
            <p>{t('sources.importScopeHint')}</p>
            <div className="sources-file-select">
              <select
                className="input"
                aria-label={t('sources.format')}
                value={format}
                onChange={(e) => setFormat(e.target.value)}
              >
                <option value="chatlab">ChatLab JSON</option>
                <option value="normalized">{t('sources.normalized')}</option>
                <option value="text">{t('sources.text')}</option>
              </select>
              <input
                type="file"
                hidden
                ref={input}
                accept=".json,.txt,.md"
                onChange={async (e) => {
                  const f = e.target.files?.[0]
                  e.target.value = ''
                  if (!f) return
                  if (f.size > 1500000) {
                    setError('E_EXPORT_SIZE_LIMIT')
                    return
                  }
                  try {
                    const value = await f.text()
                    if (valid()) setText(value)
                  } catch {
                    setError('E_EXPORT_READ')
                  }
                }}
              />
              <Button
                variant="ghost"
                icon={FileUp}
                onClick={() => input.current?.click()}
              >
                {t('sources.pickFile')}
              </Button>
            </div>
            {format === 'text' && (
              <select
                className="input"
                aria-label={t('sources.recordTarget')}
                value={manualSubject}
                onChange={(e) => setManualSubject(e.target.value)}
              >
                <option value="">{t('sources.chooseTarget')}</option>
                {targets
                  .filter((v) => v.enabled)
                  .map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
              </select>
            )}
            <textarea
              className="input sources-paste"
              aria-label={t('sources.paste')}
              placeholder={t('sources.paste')}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <Button
              disabled={
                busy ||
                source.paused ||
                !text.trim() ||
                (format === 'text' && !manualSubject)
              }
              onClick={() => void importRecords()}
            >
              {t('sources.importNow')}
            </Button>
          </div>
          <h3>{t('sources.received')}</h3>
          {!events.length ? (
            <p className="muted">{t('sources.noEvents')}</p>
          ) : (
            <ol className="sources-events">
              {events.map((e) => (
                <li key={e.id}>
                  <div>
                    <strong>{e.title || e.actor || e.conversation}</strong>
                    <time>
                      {new Date(e.occurredAt).toLocaleString(
                        lang === 'zh' ? 'zh-CN' : 'en-US',
                      )}
                    </time>
                  </div>
                  {e.conversation && <small>{e.conversation}</small>}
                  <p>{e.text}</p>
                  {e.monitorNote && <blockquote>{e.monitorNote}</blockquote>}
                  <small>
                    {t('sources.receivedAt', { time: when(e.receivedAt) })}
                  </small>
                </li>
              ))}
            </ol>
          )}
          {cursor && (
            <Button
              disabled={busy}
              onClick={() => void run(() => loadEvents(cursor))}
            >
              {t('sources.older')}
            </Button>
          )}
        </>
      ) : (
        <div className="sources-settings">
          <h3>{t('sources.settingsTitle')}</h3>
          <label>
            {t('sources.retention')}
            <select
              className="input"
              value={source.retentionDays}
              disabled={busy}
              onChange={(e) =>
                void run(async () => {
                  await sourcesApi.patch(source.id, {
                    retentionDays: Number(e.target.value),
                  })
                  await onChanged()
                })
              }
            >
              {[7, 30, 90, 365].map((n) => (
                <option key={n} value={n}>
                  {t('sources.days', { n })}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('sources.silence')}
            <select
              className="input"
              value={source.staleAfterMinutes}
              disabled={busy}
              onChange={(e) =>
                void run(async () => {
                  await sourcesApi.patch(source.id, {
                    staleAfterMinutes: Number(e.target.value),
                  })
                  await onChanged()
                })
              }
            >
              {[15, 60, 360, 1440, 10080].map((n) => (
                <option key={n} value={n}>
                  {t('sources.minutes', { n })}
                </option>
              ))}
            </select>
          </label>
          <p>{t('sources.settingsAnalysisHint')}</p>
          <p>{t('sources.retentionHint')}</p>
          <div className="sources-actions">
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await sourcesApi.patch(source.id, { paused: !source.paused })
                  await onChanged()
                })
              }
            >
              {t(source.paused ? 'sources.resume' : 'sources.pause')}
            </Button>
            <Button
              disabled={busy}
              variant="danger"
              onClick={() => setRemove(true)}
            >
              {t('sources.remove')}
            </Button>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={remove}
        title={t('sources.remove')}
        body={t('sources.removeHint')}
        confirmLabel={t('sources.remove')}
        danger
        onClose={() => setRemove(false)}
        onConfirm={() =>
          void run(async () => {
            await sourcesApi.remove(source.id)
            if (valid()) await onDeleted()
          })
        }
      />
      <ConfirmDialog
        open={rotate}
        title={t('sources.configureBridge')}
        body={t('sources.rotateHint')}
        confirmLabel={t('sources.rotate')}
        onClose={() => setRotate(false)}
        onConfirm={() =>
          void run(async () => {
            const out = await sourcesApi.rotate(source.id)
            if (valid()) onCredential(out.token)
          })
        }
      />
    </div>
  )
}

function CredentialDialog({
  value,
  onClose,
}: {
  value: { source: InfoSource; token: string } | null
  onClose(): void
}) {
  const t = useT(),
    hub = useHub(),
    { toast } = useStore()
  if (!value || !hub) return null
  const config = JSON.stringify(
    {
      protocolVersion: '1',
      hubUrl: hub.url || location.origin,
      sourceId: value.source.id,
      token: value.token,
      format: value.source.kind === 'wechat' ? 'chatlab' : 'normalized',
    },
    null,
    2,
  )
  const copy = () =>
    void navigator.clipboard
      .writeText(config)
      .then(() => toast(t('sources.copied')))
      .catch(() => toast(t('sources.copyFailed')))
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([config], { type: 'application/json' }),
    )
    const a = document.createElement('a')
    a.href = url
    a.download = 'anywhereai-source.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <Overlay open onClose={onClose} title={t('sources.connectorReady')} wide>
      <div className="sources-credential">
        <p>{t('sources.connectorReadyHint')}</p>
        <dl>
          <dt>{t('sources.receiver')}</dt>
          <dd>{hub.url || location.origin}/api/v1/ingest/import</dd>
          <dt>{t('sources.protocolTitle')}</dt>
          <dd>anywhere.sources/1</dd>
        </dl>
        <p>{t('sources.tokenOnce')}</p>
        <pre className="sources-token">{config}</pre>
        <div className="sources-actions">
          <Button icon={Copy} onClick={copy}>
            {t('sources.copyConfig')}
          </Button>
          <Button icon={Download} onClick={download}>
            {t('sources.downloadConfig')}
          </Button>
          <Button variant="primary" onClick={onClose}>
            {t('common.done')}
          </Button>
        </div>
        <p>{t('sources.configSecret')}</p>
        <p>{t('sources.tokenScope')}</p>
      </div>
    </Overlay>
  )
}
