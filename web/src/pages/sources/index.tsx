/** Sources: configured connections on the left, monitoring & dual-placement connector settings on the right. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { BookOpen, CheckCircle2, Cloud, Download, ExternalLink, FileUp, Send } from 'lucide-react'
import { AiMark, AlertTriangle, Copy, Laptop, MessageCircle, Plus, Radio, RefreshCw } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useT, useLang, type TFn } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { getHub, useHub, hubKey } from '../../lib/api/hub'
import { isApiError } from '../../lib/api/client'
import { openLiveSession } from '../../features/live/useLive'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'
import {
  sourcesApi,
  type DeviceSummary,
  type InfoSource,
  type ImportResult,
  type SourceEvent,
  type SourceSubject,
} from '../../lib/api/sources'
import { AutoGrowTextarea, Button, EmptyState, Overlay, ConfirmDialog, SelectField, cx } from '../../ui'
import { displayLabel } from '../../lib/labels'
import { copyText } from '../../lib/clipboard'
import { SourceAnalysis } from '../../features/extraction/ExtractionAnalysis'
import { MonitorCard } from '../../features/extraction/MonitorCard'
import {
  buildTextImportPayload,
  extractDocumentTitle,
  scopeImport,
  subjectForTextDocument,
} from './importScope'
import { SourceSetup, KIND_ICONS } from './SourceSetup'
import { SecretInput } from './SourceSetupModal'
import { TargetEditor, mergeTargets } from './TargetEditor'
import { ClawbotQrCard } from './ClawbotQrCard'
import {
  buildFolderBridgeCommand,
  buildQuickPushCurl,
  buildQuickPushNode,
  buildQuickPushPython,
  buildSourceConfigJson,
  buildWeflowCliCommand,
  canResumeSourceScope,
  canSaveMonitoringScope,
  customSourcesDocUrl,
  isBridgeSource,
  isInboxSubject,
  isLegacyOAuthProvider,
  isMailSource,
  secretUpdateLabelKey,
  supportsAllMode,
} from './sourceGuidance'
import './sources.css'

const errorCode = (e: unknown) =>
  isApiError(e)
    ? e.code
    : e instanceof Error && /^E_[A-Z0-9_]+$/.test(e.message)
      ? e.message
      : 'E_NETWORK'

const imported = (t: TFn, r: ImportResult) =>
  t('sources.importResult', {
    n: r.accepted,
    d: r.duplicates,
    f: r.filtered ?? 0,
  })

export default function Sources({ param, go }: PageProps) {
  const t = useT()
  const hub = useHub()
  const live = useLiveMode()
  const { toast, agents, sessions } = useStore()
  const askingRef = useRef(false)
  const [sources, setSources] = useState<InfoSource[]>([])
  const [loading, setLoading] = useState(false)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [credential, setCredential] = useState<{
    source: InfoSource
    token: string
  } | null>(null)
  const generation = useRef(0)
  const hubId = hub ? `${hub.url}\0${hub.token}` : ''
  const sourcesRef = useRef<InfoSource[]>([])
  const picked = useRef(false)
  const [panel, setPanel] = useState<'catalog' | 'details' | null>(null)
  const [openId, setOpenId] = useState<string | undefined>(param)

  const refresh = useCallback(async (silent = false) => {
    if (!getHub()) return
    const g = ++generation.current
    if (!silent) setLoading(true)
    try {
      const out = await sourcesApi.list()
      if (g !== generation.current) return
      setSources((cur) => {
        const next = JSON.stringify(cur) === JSON.stringify(out.sources) ? cur : out.sources
        sourcesRef.current = next
        return next
      })
      setError('')
      setReady(true)
    } catch (e) {
      if (g === generation.current) {
        setError(errorCode(e))
        setReady(true)
      }
    } finally {
      if (!silent && g === generation.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!hubId) return
    picked.current = false
    sourcesRef.current = []
    setSources([])
    setPanel(null)
    setOpenId(undefined)
    setCredential(null)
    setReady(false)
    void refresh(false)
    const timer = setInterval(() => void refresh(true), 15000)
    return () => {
      generation.current++
      clearInterval(timer)
    }
  }, [hubId, refresh])

  // Choose the main panel once. Later list changes only update the sidebar.
  useEffect(() => {
    if (!ready || picked.current) return
    picked.current = true
    const list = sourcesRef.current
    if (param && list.some((s) => s.id === param)) {
      setOpenId(param)
      setPanel('details')
      return
    }
    if (list.length > 0) {
      setOpenId(list[0].id)
      setPanel('details')
      return
    }
    setPanel('catalog')
  }, [ready, param])

  useEffect(() => {
    if (!param) return
    if (!picked.current && !sourcesRef.current.some((s) => s.id === param)) return
    setOpenId(param)
    setPanel('details')
  }, [param])

  const askChief = useCallback(async (prompt: string) => {
    if (!live) {
      prefillDraft(CHIEF_SESSION, prompt)
      go('chat', CHIEF_SESSION)
      return
    }
    const superAgent = agents.find((a) => a.kind === 'super')
    const chiefSession = superAgent
      ? sessions
          .filter((s) => s.agentId === superAgent.id && s.state !== 'archived')
          .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
      : undefined
    if (chiefSession) {
      prefillDraft(chiefSession.id, prompt)
      go('chat', chiefSession.id)
      return
    }
    if (superAgent?.deviceId && !askingRef.current) {
      askingRef.current = true
      try {
        const opened = await openLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.id })
        prefillDraft(opened.id, prompt)
        go('chat', opened.id)
        return
      } catch {
        // Fall through to agent/CHIEF_SESSION routing if opening fails
      } finally {
        askingRef.current = false
      }
    }
    prefillDraft(CHIEF_SESSION, prompt)
    go('chat', superAgent?.id ?? CHIEF_SESSION)
  }, [live, agents, sessions, go])

  const selected = sources.find((s) => s.id === openId)
  const showCatalog = panel === 'catalog'

  if (!hub) {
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
  }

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
            onClick={() => void refresh(false)}
          />
        </div>
        <MonitorCard />
        <Button
          className="sources-add"
          variant={showCatalog ? 'primary' : 'secondary'}
          icon={Plus}
          onClick={() => {
            setPanel('catalog')
            setError('')
          }}
        >
          {t('sources.add')}
        </Button>
        <nav className="sources-connections">
          {sources.map((s) => {
            const Icon = KIND_ICONS[s.kind] ?? MessageCircle
            const placement = s.placement ?? 'manual'
            return (
              <button
                key={s.id}
                className={cx(
                  'sources-connection',
                  !showCatalog && selected?.id === s.id && 'active',
                )}
                aria-current={
                  !showCatalog && selected?.id === s.id ? 'page' : undefined
                }
                onClick={() => {
                  setPanel('details')
                  setOpenId(s.id)
                  go('sources', s.id)
                }}
              >
                <Icon size={20} />
                <span>
                  <strong>{s.name}</strong>
                  <div className="sources-connection-meta">
                    <small className={'source-state is-' + s.state}>
                      {t('sources.state.' + s.state)}
                    </small>
                    <em className={cx('sources-pill-mini', 'is-' + placement)}>
                      {t('sources.placement.' + placement)}
                    </em>
                  </div>
                </span>
              </button>
            )
          })}
        </nav>
        {ready && sources.length === 0 && (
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
        {showCatalog ? (
          <SourceSetup
            key={hubKey(hub)}
            sources={sources}
            onCancel={openId ? () => setPanel('details') : undefined}
            onAskChief={(prompt) => void askChief(prompt)}
            onCreated={async (source, token, results) => {
              if (getHub() !== hub) return
              await refresh(true)
              if (getHub() !== hub) return
              setOpenId(source.id)
              setPanel('details')
              go('sources', source.id)
              if (source.connectionMode === 'bridge' || source.placement === 'bridge') {
                setCredential({ source, token })
              }
              if (results) {
                toast(imported(t, results), { tone: 'ok' })
              } else {
                toast(t('sources.createdToast', { name: source.name }), { tone: 'ok' })
              }
            }}
          />
        ) : selected ? (
          <SourceDetails
            key={hubKey(hub) + ':' + selected.id}
            source={selected}
            go={go}
            onAskChief={(prompt) => void askChief(prompt)}
            onChanged={() => refresh(true)}
            onCredential={(token) => setCredential({ source: selected, token })}
            onDeleted={async () => {
              setOpenId(undefined)
              setPanel('catalog')
              await refresh(true)
              go('sources')
            }}
          />
        ) : (
          <EmptyState
            icon={Radio}
            title={t('common.loading')}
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

function SourceDetails({
  source,
  go,
  onAskChief,
  onChanged,
  onCredential,
  onDeleted,
}: {
  source: InfoSource
  go: PageProps['go']
  onAskChief(prompt: string): void
  onChanged(): Promise<void>
  onCredential(token: string): void
  onDeleted(): Promise<void>
}) {
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const { toast } = useStore()

  const [tab, setTab] = useState<'monitor' | 'analysis' | 'connect' | 'events' | 'settings'>('monitor')
  const [monitorMode, setMonitorMode] = useState<'all' | 'selected'>(source.monitoring?.mode ?? 'selected')
  const [targets, setTargets] = useState(source.monitoring?.targets ?? [])
  const [busy, setBusy] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [testingPush, setTestingPush] = useState(false)
  const [testPushResult, setTestPushResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [error, setError] = useState('')
  const [catalog, setCatalog] = useState<SourceSubject[]>([])
  const [events, setEvents] = useState<SourceEvent[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [remove, setRemove] = useState(false)
  const [rotate, setRotate] = useState(false)
  const [text, setText] = useState('')
  const [pickedFileName, setPickedFileName] = useState('')
  const [format, setFormat] = useState(source.kind === 'wechat' ? 'chatlab' : 'text')
  const [manualSubject, setManualSubject] = useState('')
  const [dirty, setDirty] = useState(false)
  const [devices, setDevices] = useState<DeviceSummary[]>([])
  const [selectedDeviceId, setSelectedDeviceId] = useState(source.deviceId ?? '')
  const [newSecret, setNewSecret] = useState('')

  const legacyOAuth = isLegacyOAuthProvider(source.provider)

  const input = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  const draft = useRef<{ key: string; input: unknown } | null>(null)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    if (dirty) return
    const next = source.monitoring?.targets ?? []
    setTargets((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next))
    setMonitorMode(source.monitoring?.mode ?? 'selected')
  }, [source.monitoring, dirty])

  useEffect(() => {
    setSelectedDeviceId(source.deviceId ?? '')
  }, [source.deviceId])

  const valid = () => alive.current && getHub() === hub

  const run = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      if (valid()) setError(errorCode(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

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
      if (source.placement === 'local_device') {
        const devs = await sourcesApi.devices().catch(() => ({ devices: [] }))
        if (valid()) setDevices(devs.devices)
      }
    })
  }, [])

  const syncNow = async () => {
    if (syncing || busy) return
    setSyncing(true)
    setError('')
    try {
      const res = await sourcesApi.sync(source.id)
      if (!valid()) return
      toast(t('sources.syncResult', { n: res.accepted, d: res.duplicates, c: res.discovered ?? res.subjects.length }))
      await loadCatalog()
      await loadEvents()
      await onChanged()
    } catch (e) {
      if (valid()) {
        const code = errorCode(e)
        if (code !== 'E_CONNECTOR_AUTH') setError(code)
        await onChanged()
      }
    } finally {
      if (alive.current) setSyncing(false)
    }
  }

  const canAllowAll = supportsAllMode(source.kind, source.provider)
  const isMail = isMailSource(source.kind, source.provider)
  const isBridge = isBridgeSource(source.kind, source.provider, source.placement)

  const sendTestPush = async () => {
    if (testingPush || busy || source.paused) return
    setTestingPush(true)
    setTestPushResult(null)
    setError('')
    try {
      const res = await sourcesApi.testPush(source.id)
      if (!valid()) return
      const accepted = res.accepted ?? 0
      const filtered = res.filtered ?? 0
      const msg =
        accepted > 0
          ? t('sources.custom.testPushOk', { n: accepted })
          : t('sources.custom.testPushFiltered', { f: filtered })
      setTestPushResult({ ok: accepted > 0, text: msg })
      toast(msg, { tone: accepted > 0 ? 'ok' : undefined })
      await loadCatalog()
      await loadEvents()
      await onChanged()
    } catch (e) {
      if (valid()) {
        const code = errorCode(e)
        setTestPushResult({ ok: false, text: t('sources.error', { code }) })
      }
    } finally {
      if (alive.current) setTestingPush(false)
    }
  }

  const saveTargets = async () =>
    run(async () => {
      const nextMode = canAllowAll
        ? monitorMode
        : source.monitoring?.mode === 'all' && targets.length === 0
          ? 'all'
          : 'selected'
      await sourcesApi.patch(source.id, {
        monitoring: { mode: nextMode, targets },
      })
      if (valid()) {
        setDirty(false)
        await onChanged()
        toast(t('sources.savedTargets'))
      }
    })

  const saveCredentialUpdate = async () => {
    const trimmed = newSecret.trim()
    if (!trimmed) return
    const secretMap: Record<string, Record<string, string>> = {
      feishu_app: { appSecret: trimmed },
      imap: { password: trimmed },
      telegram_bot: { botToken: trimmed },
      slack_socket: { botToken: trimmed },
      discord_bot: { botToken: trimmed },
      wechat_weflow: { apiToken: trimmed },
    }
    const patchSecret = secretMap[source.provider ?? '']
    if (!patchSecret) return
    await run(async () => {
      await sourcesApi.patch(source.id, { connectorSecret: patchSecret })
      if (valid()) {
        setNewSecret('')
        await onChanged()
        toast(t('sources.credentialsSaved'), { tone: 'ok' })
      }
    })
  }

  const importRecords = async () =>
    run(async () => {
      const mode = source.monitoring?.mode ?? 'selected'
      let payload: unknown
      if (format === 'text') {
        if (!text.trim()) throw new Error('E_VALIDATION')
        const pickedTarget = targets.find((v) => v.id === manualSubject && v.enabled)
        const docTitle = extractDocumentTitle(text, pickedFileName || source.name)
        const subject =
          pickedTarget ??
          (mode === 'all' ? subjectForTextDocument(source.kind, docTitle, pickedFileName || undefined) : undefined)
        if (!subject) throw new Error('E_SUBJECT_REQUIRED')
        const key = JSON.stringify([subject.id, docTitle, text])
        if (draft.current?.key !== key) {
          draft.current = {
            key,
            input: buildTextImportPayload({
              raw: text,
              sourceKind: source.kind,
              subject: {
                id: subject.id,
                kind: subject.kind,
                label: subject.label,
              },
              title: docTitle,
            }),
          }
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
                events: Array.isArray(data)
                  ? data
                  : data && typeof data === 'object'
                    ? (data as { events?: unknown }).events
                    : undefined,
              }
      }
      const scoped = scopeImport(payload, source.monitoring?.targets ?? [], mode)
      const out = scoped.input
        ? await sourcesApi.import(source.id, scoped.input)
        : { accepted: 0, duplicates: 0, filtered: 0 }
      out.filtered = (out.filtered ?? 0) + scoped.filtered
      if (valid()) {
        toast(imported(t, out))
        setText('')
        setPickedFileName('')
        draft.current = null
        await loadEvents()
        await onChanged()
      }
    })

  const when = (n: number | null | undefined) =>
    n ? new Date(n).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US') : t('sources.never')

  const placement = source.placement ?? 'manual'
  const canSync = placement === 'cloud' || placement === 'local_device'
  const supportsSecretUpdate = Boolean(
    source.provider &&
      ['feishu_app', 'imap', 'telegram_bot', 'slack_socket', 'discord_bot', 'wechat_weflow'].includes(source.provider),
  )

  return (
    <div className="sources-details">
      <header className="sources-detail-header">
        <div>
          <h2>{source.name}</h2>
          <p className="sources-detail-meta">
            <span>{t('sources.kind.' + source.kind)}</span>
            <span className={cx('sources-pill', 'is-' + placement)}>
              {placement === 'cloud' ? <Cloud size={12} /> : placement === 'local_device' ? <Laptop size={12} /> : null}{' '}
              {t('sources.placement.' + placement)}
            </span>
            <span className={'source-state is-' + source.state}>
              {t('sources.state.' + source.state)}
            </span>
            {source.accountLabel && <span className="muted">· {displayLabel(source.accountLabel)}</span>}
          </p>
        </div>
        <div className="sources-header-actions">
          {canSync && (
            <Button
              variant="secondary"
              icon={RefreshCw}
              disabled={syncing || busy || source.paused || source.state === 'device_offline'}
              onClick={() => void syncNow()}
            >
              {syncing ? t('sources.syncing') : t('sources.syncNow')}
            </Button>
          )}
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
        </div>
      </header>

      {/* Calm status banner when local device is offline (expected behavior, not a red failure) */}
      {source.state === 'device_offline' && (
        <div className="sources-offline-banner" role="status">
          <Laptop size={18} />
          <div>
            <strong>{t('sources.deviceOfflineBannerTitle')}</strong>
            <p>{t('sources.deviceOfflineBannerBody')}</p>
          </div>
        </div>
      )}

      {/* Auth expired / re-authentication banner (with inline ClawBot QR re-scan!) */}
      {source.state === 'auth_required' && (
        <div className="sources-auth-banner" role="alert">
          <div className="sources-auth-banner-head">
            <AlertTriangle size={18} />
            <div>
              <strong>{t('sources.state.auth_required')}</strong>
              {source.connectorMessage && <p>{source.connectorMessage}</p>}
            </div>
          </div>
          {source.provider === 'wechat_clawbot' && (
            <ClawbotQrCard
              sourceId={source.id}
              baseUrl={typeof source.connectorConfig?.baseUrl === 'string' ? source.connectorConfig.baseUrl : undefined}
              onConfirmed={() => {
                toast(t('sources.clawbot.confirmed', { account: source.accountLabel || source.name }))
                void onChanged()
              }}
            />
          )}
          {legacyOAuth && (
            <p className="sources-calm-note">{t('sources.legacyOAuthNotice')}</p>
          )}
          {supportsSecretUpdate && tab !== 'connect' && (
            <div className="sources-actions">
              <Button variant="secondary" onClick={() => setTab('connect')}>
                {t('sources.authUpdateBtn')}
              </Button>
            </div>
          )}
        </div>
      )}

      {source.state === 'error' && source.connectorMessage && (
        <div className="sources-error" role="alert">
          {source.connectorMessage}
        </div>
      )}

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
            {isMail && monitorMode === 'all'
              ? t('sources.simple.allowAllMailSub')
              : isBridge && monitorMode === 'all'
                ? t('sources.custom.allowAllSub')
                : t(source.kind === 'wechat' ? 'sources.wechatScope' : 'sources.scopeHint')}
          </p>
          {!canAllowAll && source.monitoring?.mode === 'all' && (
            <div className="sources-warning">{t('sources.legacyScope')}</div>
          )}
          <fieldset className="sources-form" disabled={busy}>
            {canAllowAll && (
              <label className="sources-checkbox-row sources-analysis-opt">
                <input
                  type="checkbox"
                  checked={monitorMode === 'all'}
                  onChange={(e) => {
                    const nextAll = e.target.checked
                    setMonitorMode(nextAll ? 'all' : 'selected')
                    if (!nextAll && targets.length === 0 && catalog.length > 0) {
                      const seeded = mergeTargets([], catalog, !isMail)
                      setTargets(
                        isMail
                          ? seeded.map((x, idx) => ({
                              ...x,
                              enabled: isInboxSubject(x) || (idx === 0 && !seeded.some(isInboxSubject)),
                            }))
                          : seeded,
                      )
                    }
                    setDirty(true)
                  }}
                />
                <span>
                  <strong>
                    {t(
                      isMail
                        ? 'sources.simple.allowAllMail'
                        : isBridge
                          ? 'sources.custom.allowAll'
                          : 'sources.simple.allowAllDynamic',
                    )}
                  </strong>
                  {isMail && <small>{t('sources.simple.allowAllMailSub')}</small>}
                  {isBridge && <small>{t('sources.custom.allowAllSub')}</small>}
                </span>
              </label>
            )}

            {isMail && monitorMode === 'all' ? (
              <div className="sources-hint-box">{t('sources.simple.allowAllMailActive')}</div>
            ) : isBridge && monitorMode === 'all' ? (
              <div className="sources-hint-box">{t('sources.custom.allowAllActive')}</div>
            ) : (
              <>
                <TargetEditor
                  value={targets}
                  kind={source.kind}
                  provider={source.provider}
                  manual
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
                          {displayLabel(s.label)} · {t('sources.subject.' + s.kind)}
                        </Button>
                      ))}
                  </section>
                )}
              </>
            )}

            <div className="sources-actions">
              {!(isMail && monitorMode === 'all') && (
                <Button variant="ghost" onClick={() => void run(loadCatalog)}>
                  {t('sources.refreshCatalog')}
                </Button>
              )}
              <Button
                variant="primary"
                disabled={!dirty || !canSaveMonitoringScope({ mode: monitorMode, canAllowAll, targets })}
                onClick={() => void saveTargets()}
              >
                {t('sources.saveTargets')}
              </Button>
            </div>
          </fieldset>
          <p>{t('sources.notesBoundary')}</p>
        </>
      ) : tab === 'analysis' ? (
        <SourceAnalysis key={source.id} sourceId={source.id} go={go} />
      ) : tab === 'connect' ? (
        <div className="sources-connect-tab">
          <h3>{t('sources.connectionCurrent')}</h3>
          <div className="sources-placement-summary">
            <span className={cx('sources-pill', 'is-' + placement)}>
              {t('sources.placement.' + placement)}
            </span>
            <p>{t('sources.placementHint.' + placement)}</p>
          </div>

          {source.provider === 'wechat_clawbot' && (
            <div className="sources-provider-panel">
              <ClawbotQrCard
                sourceId={source.id}
                baseUrl={typeof source.connectorConfig?.baseUrl === 'string' ? source.connectorConfig.baseUrl : undefined}
                onConfirmed={() => {
                  toast(t('sources.clawbot.confirmed', { account: source.accountLabel || source.name }))
                  void onChanged()
                }}
              />
            </div>
          )}

          {legacyOAuth && (
            <div className="sources-provider-panel">
              <p className="sources-warn-note">{t('sources.legacyOAuthNotice')}</p>
            </div>
          )}

          {source.provider === 'imap' && source.connectorConfig && (
            <div className="sources-conn-meta">
              {typeof source.connectorConfig.username === 'string' && source.connectorConfig.username && (
                <span><strong>{t('sources.imap.username')}</strong> {source.connectorConfig.username}</span>
              )}
              {typeof source.connectorConfig.host === 'string' && source.connectorConfig.host && (
                <span>
                  <strong>IMAP</strong>{' '}
                  <code>{source.connectorConfig.host}:{String(source.connectorConfig.port ?? 993)}</code>
                </span>
              )}
            </div>
          )}

          {source.provider === 'feishu_app' && source.connectorConfig && (
            <div className="sources-conn-meta">
              <span>
                <strong>{t('sources.feishu.region')}</strong>{' '}
                {source.connectorConfig.region === 'lark' ? t('sources.feishu.regionGlobal') : t('sources.feishu.regionCn')}
              </span>
              {typeof source.connectorConfig.appId === 'string' && source.connectorConfig.appId && (
                <span><strong>App ID</strong> <code>{source.connectorConfig.appId}</code></span>
              )}
            </div>
          )}

          {placement === 'local_device' && (
            <div className="sources-provider-panel">
              <div className="sources-field">
                <span>{t('sources.weflow.deviceLabel')}</span>
                <SelectField
                  value={selectedDeviceId}
                  ariaLabel={t('sources.weflow.deviceLabel')}
                  sheetTitle={t('sources.weflow.deviceLabel')}
                  options={[
                    { value: '', label: '—' },
                    ...devices.map((d) => ({
                      value: d.id,
                      label: d.name,
                      meta: t(d.online ? 'sources.weflow.deviceOnline' : 'sources.weflow.deviceOffline'),
                    })),
                  ]}
                  onChange={(nextDev) => {
                    setSelectedDeviceId(nextDev)
                    void run(async () => {
                      await sourcesApi.patch(source.id, { deviceId: nextDev || null })
                      await onChanged()
                    })
                  }}
                />
              </div>
              <details className="sources-collapse">
                <summary>{t('sources.weflow.cliFallbackTitle')}</summary>
                <code className="sources-cmd">{t('sources.weflow.cliFallbackCmd')}</code>
              </details>
            </div>
          )}

          {supportsSecretUpdate && (
            <div className="sources-provider-panel">
              <label className="sources-field">
                {t(secretUpdateLabelKey(source.provider))}
                <div className="sources-inline-input">
                  <SecretInput
                    value={newSecret}
                    onChange={setNewSecret}
                    placeholder={source.hasSecret ? t('sources.secretUpdatePlaceholder') : ''}
                  />
                  <Button
                    variant="secondary"
                    disabled={busy || !newSecret.trim()}
                    onClick={() => void saveCredentialUpdate()}
                  >
                    {t('sources.saveCredentials')}
                  </Button>
                </div>
              </label>
              <p className="muted">{t('sources.secretEncryptedNote')}</p>
            </div>
          )}

          <div className="sources-protocol">
            <div className="sources-protocol-head">
              <div>
                <h3>{t('sources.protocolTitle')}</h3>
                <p>{t('sources.custom.quickPushSub')}</p>
              </div>
              <div className="sources-custom-callout-actions">
                <a
                  className="sources-guide-link"
                  href={customSourcesDocUrl(lang)}
                  target="_blank"
                  rel="noreferrer"
                >
                  <BookOpen size={13} aria-hidden />
                  <span>{t('sources.custom.docsBtn')}</span>
                  <ExternalLink size={12} aria-hidden />
                </a>
                <Button
                  variant="ghost"
                  icon={AiMark}
                  onClick={() => onAskChief(t('sources.custom.askChiefSource', { name: source.name }))}
                >
                  {t('sources.custom.askChiefBridgeBtn')}
                </Button>
              </div>
            </div>

            <div className="sources-snippet-block">
              <div className="sources-snippet-bar">
                <strong>{t('sources.custom.quickPushTitle')}</strong>
                <Button
                  variant="ghost"
                  icon={Copy}
                  onClick={() => {
                    const snippet = buildQuickPushCurl({
                      hubUrl: hub?.url || location.origin,
                      token: '<SOURCE_TOKEN>',
                      lang,
                      sampleSubjectId:
                        source.monitoring?.mode === 'selected'
                          ? source.monitoring.targets.find((x) => x.enabled)?.id
                          : undefined,
                    })
                    void copyText(snippet).then((ok) =>
                      toast(t(ok ? 'sources.copied' : 'sources.copyFailed')),
                    )
                  }}
                >
                  {t('sources.custom.copySnippet')}
                </Button>
              </div>
              <pre className="sources-token">
                {buildQuickPushCurl({
                  hubUrl: hub?.url || location.origin,
                  token: '<SOURCE_TOKEN>',
                  lang,
                  sampleSubjectId:
                    source.monitoring?.mode === 'selected'
                      ? source.monitoring.targets.find((x) => x.enabled)?.id
                      : undefined,
                })}
              </pre>
            </div>

            <div className="sources-actions">
              <Button
                variant="secondary"
                icon={Send}
                disabled={busy || testingPush || source.paused}
                onClick={() => void sendTestPush()}
              >
                {testingPush ? t('sources.custom.testPushing') : t('sources.custom.testPushBtn')}
              </Button>
              <Button variant="primary" onClick={() => setRotate(true)} disabled={busy}>
                {t('sources.configureBridge')}
              </Button>
            </div>

            {testPushResult && (
              <div
                className={cx('sources-test-banner', testPushResult.ok ? 'is-ok' : 'is-err')}
                role="status"
              >
                {testPushResult.ok && <CheckCircle2 size={16} />}
                <span>{testPushResult.text}</span>
              </div>
            )}

            <p className="sources-calm-note">{t('sources.tokenScope')}</p>

            <details className="sources-collapse" open={isBridge}>
              <summary>{t('sources.custom.endpointsTitle')}</summary>
              <dl className="sources-endpoint-list">
                <div>
                  <dt><code>POST /api/v1/ingest/push</code></dt>
                  <dd>{t('sources.custom.ep.push')}</dd>
                </div>
                <div>
                  <dt><code>POST /api/v1/ingest/events</code></dt>
                  <dd>{t('sources.custom.ep.events')}</dd>
                </div>
                <div>
                  <dt><code>POST /api/v1/ingest/catalog</code></dt>
                  <dd>{t('sources.custom.ep.catalog')}</dd>
                </div>
                <div>
                  <dt><code>GET /api/v1/ingest/config</code></dt>
                  <dd>{t('sources.custom.ep.config')}</dd>
                </div>
                <div>
                  <dt><code>POST /api/v1/ingest/import</code></dt>
                  <dd>{t('sources.custom.ep.import')}</dd>
                </div>
                <div>
                  <dt><code>POST /api/v1/ingest/heartbeat</code></dt>
                  <dd>{t('sources.custom.ep.heartbeat')}</dd>
                </div>
              </dl>
            </details>
          </div>
          <p className="sources-calm-note">{t('sources.fileBridge')}</p>
        </div>
      ) : tab === 'events' ? (
        <>
          <div className="sources-summary">
            <span>{t('sources.last', { time: when(source.lastReceivedAt) })}</span>
            <span>{t('sources.heartbeat', { time: when(source.lastHeartbeatAt) })}</span>
            <span>{source.eventCount} {t('sources.records')}</span>
          </div>
          <div className="sources-import">
            <h3>{t('sources.import')}</h3>
            <p>{t('sources.importScopeHint')}</p>
            <div className="sources-file-select">
              <SelectField
                ariaLabel={t('sources.format')}
                sheetTitle={t('sources.format')}
                value={format}
                options={[
                  { value: 'chatlab', label: 'ChatLab JSON' },
                  { value: 'normalized', label: t('sources.normalized') },
                  { value: 'text', label: t('sources.text') },
                ]}
                onChange={setFormat}
              />
              <input
                type="file"
                hidden
                ref={input}
                accept=".json,.txt,.md,.markdown"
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
                    if (valid()) {
                      setText(value)
                      setPickedFileName(f.name)
                      if (f.name.toLowerCase().endsWith('.md') || f.name.toLowerCase().endsWith('.markdown') || f.name.toLowerCase().endsWith('.txt')) {
                        setFormat('text')
                      }
                    }
                  } catch {
                    setError('E_EXPORT_READ')
                  }
                }}
              />
              <Button variant="ghost" icon={FileUp} onClick={() => input.current?.click()}>
                {t('sources.pickFile')}
              </Button>
            </div>
            {format === 'text' && (
              <SelectField
                ariaLabel={t('sources.recordTarget')}
                sheetTitle={t('sources.recordTarget')}
                value={manualSubject}
                options={[
                  { value: '', label: t('sources.chooseTarget') },
                  ...targets
                    .filter((v) => v.enabled)
                    .map((v) => ({ value: v.id, label: displayLabel(v.label) })),
                ]}
                onChange={setManualSubject}
              />
            )}
            <AutoGrowTextarea
              className="input sources-paste"
              minRows={3}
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
                (format === 'text' && (source.monitoring?.mode ?? 'selected') !== 'all' && !manualSubject)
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
                  <small>{t('sources.receivedAt', { time: when(e.receivedAt) })}</small>
                </li>
              ))}
            </ol>
          )}
          {cursor && (
            <Button disabled={busy} onClick={() => void run(() => loadEvents(cursor))}>
              {t('sources.older')}
            </Button>
          )}
        </>
      ) : (
        <div className="sources-settings">
          <h3>{t('sources.settingsTitle')}</h3>
          <label className="sources-checkbox-row sources-analysis-opt">
            <input
              type="checkbox"
              checked={source.cloudAnalysis}
              disabled={busy}
              onChange={(e) =>
                void run(async () => {
                  await sourcesApi.patch(source.id, { cloudAnalysis: e.target.checked })
                  await onChanged()
                })
              }
            />
            <span>
              <strong>{t('sources.cloudAnalysisToggle')}</strong>
              <small>{t('sources.cloudAnalysisHint')}</small>
            </span>
          </label>
          <div className="sources-field">
            <span>{t('sources.retention')}</span>
            <SelectField
              value={String(source.retentionDays)}
              disabled={busy}
              ariaLabel={t('sources.retention')}
              sheetTitle={t('sources.retention')}
              options={[7, 30, 90, 365].map((n) => ({ value: String(n), label: t('sources.days', { n }) }))}
              onChange={(v) =>
                void run(async () => {
                  await sourcesApi.patch(source.id, {
                    retentionDays: Number(v),
                  })
                  await onChanged()
                })
              }
            />
          </div>
          <div className="sources-field">
            <span>{t('sources.silence')}</span>
            <SelectField
              value={String(source.staleAfterMinutes)}
              disabled={busy}
              ariaLabel={t('sources.silence')}
              sheetTitle={t('sources.silence')}
              options={[15, 60, 360, 1440, 10080].map((n) => ({ value: String(n), label: t('sources.minutes', { n }) }))}
              onChange={(v) =>
                void run(async () => {
                  await sourcesApi.patch(source.id, {
                    staleAfterMinutes: Number(v),
                  })
                  await onChanged()
                })
              }
            />
          </div>
          <p>{t('sources.retentionHint')}</p>
          <div className="sources-actions">
            <Button
              disabled={busy || (source.paused && !canResumeSourceScope(source.monitoring))}
              onClick={() =>
                void run(async () => {
                  await sourcesApi.patch(source.id, { paused: !source.paused })
                  await onChanged()
                })
              }
            >
              {t(source.paused ? 'sources.resume' : 'sources.pause')}
            </Button>
            <Button disabled={busy} variant="danger" onClick={() => setRemove(true)}>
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
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const { toast } = useStore()
  const [snippetTab, setSnippetTab] = useState<'curl' | 'config' | 'python' | 'node'>('curl')

  if (!value || !hub) return null
  const baseUrl = (hub.url || location.origin).replace(/\/+$/, '')
  const sampleSubjectId =
    value.source.monitoring?.mode === 'selected'
      ? value.source.monitoring.targets.find((x) => x.enabled)?.id
      : undefined
  const config = buildSourceConfigJson({
    hubUrl: baseUrl,
    sourceId: value.source.id,
    token: value.token,
    kind: value.source.kind,
  })
  const snippets: Record<'curl' | 'config' | 'python' | 'node', string> = {
    curl: buildQuickPushCurl({ hubUrl: baseUrl, token: value.token, lang, sampleSubjectId }),
    config,
    python: buildQuickPushPython({ hubUrl: baseUrl, token: value.token, lang, sampleSubjectId }),
    node: buildQuickPushNode({ hubUrl: baseUrl, token: value.token, lang, sampleSubjectId }),
  }
  const activeSnippet = snippets[snippetTab]

  const copyActive = () =>
    void copyText(activeSnippet).then((ok) => toast(t(ok ? 'sources.copied' : 'sources.copyFailed')))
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
          <dt>{t('sources.custom.primaryEndpoint')}</dt>
          <dd><code>POST {baseUrl}/api/v1/ingest/push</code></dd>
          <dt>{t('sources.protocolTitle')}</dt>
          <dd>
            anywhere.sources/1 ·{' '}
            <a
              className="sources-guide-link"
              href={customSourcesDocUrl(lang)}
              target="_blank"
              rel="noreferrer"
            >
              {t('sources.custom.docsBtn')} <ExternalLink size={12} aria-hidden />
            </a>
          </dd>
        </dl>
        <p className="sources-warn-note">{t('sources.tokenOnce')}</p>
        <div className="sources-preset-strip" role="tablist" aria-label={t('sources.protocolTitle')}>
          {(['curl', 'config', 'python', 'node'] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={snippetTab === k}
              className={cx('sources-preset-btn', snippetTab === k && 'active')}
              onClick={() => setSnippetTab(k)}
            >
              {t('sources.custom.tab.' + k)}
            </button>
          ))}
        </div>
        <pre className="sources-token">{activeSnippet}</pre>
        {value.source.kind === 'wechat' ? (
          <div className="sources-weflow-cli-hint">
            <p className="sources-calm-note">{t('sources.custom.weflowHint')}</p>
            <code className="sources-cmd">{buildWeflowCliCommand()}</code>
          </div>
        ) : snippetTab === 'config' ? (
          <div className="sources-weflow-cli-hint">
            <p className="sources-calm-note">{t('sources.custom.folderHint')}</p>
            <code className="sources-cmd">{buildFolderBridgeCommand('./anywhereai-source.json', value.source.kind)}</code>
          </div>
        ) : null}
        <div className="sources-actions">
          <Button icon={Copy} onClick={copyActive}>
            {snippetTab === 'config' ? t('sources.copyConfig') : t('sources.custom.copySnippet')}
          </Button>
          <Button icon={Download} onClick={download}>
            {t('sources.downloadConfig')}
          </Button>
          <Button variant="primary" onClick={onClose}>
            {t('common.done')}
          </Button>
        </div>
        <p className="sources-calm-note">{t('sources.configSecret')}</p>
        <p className="sources-calm-note">{t('sources.tokenScope')}</p>
      </div>
    </Overlay>
  )
}
