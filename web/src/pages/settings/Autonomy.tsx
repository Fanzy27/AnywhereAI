/**
 * Settings > Autonomy: honest server-backed source extraction policies, Agent × Device permission matrix,
 * and 7-day calibration. No local-only autonomy stub or hardcoded percentages.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Cloud, RefreshCw, ShieldCheck } from 'lucide-react'
import { ChevronDown } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, Card, ConfirmDialog, DeviceTile, Dot, EmptyState, Pill, Progress, SectionHeader, Segmented, SelectField, Skeleton, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { hubKey, useHub } from '../../lib/api/hub'
import { errorCodeOf, policyPresetOf, type PolicyPreset } from '../../lib/api/extraction'
import {
  fetchAutonomySummary,
  fetchPermissionsMatrix,
  updateAgentDeviceTier,
  updateDeviceChiefTier,
  updateSourcePolicy,
  type AutonomyDevice,
  type AutonomySource,
  type AutonomySummary,
  type PermissionTier,
} from '../../lib/api/autonomy'
import { errText } from '../../features/live/errors'
import { registerAutonomySubCard, usePluginEnabled, useUiContributions } from '../../kernel/uiRegistry'
import { flashSaved } from './prefs'
import { Advanced, Saved } from './shared'

const PRESETS: readonly PolicyPreset[] = ['conservative', 'daily', 'hands_off']
const TIERS: readonly PermissionTier[] = ['none', 'read', 'act']

// Register the `anywhere.sources` extraction quota sub-card via the kernel UI contribution registry
// so disabling/uninstalling `anywhere.sources` leaves the kernel permission matrix completely intact.
registerAutonomySubCard({
  id: 'anywhere.sources:extraction-quotas',
  pluginId: 'anywhere.sources',
  title: { zh: '信息源提取策略', en: 'Source extraction policies' },
  order: 10,
})

export function Autonomy({ go }: { go?: PageProps['go'] }) {
  const t = useT()
  const { toast } = useStore()
  const live = useLiveMode()
  const hub = useHub()
  const activeHub = hub ? hubKey(hub) : ''
  const sourcesEnabled = usePluginEnabled('anywhere.sources')
  const uiSnap = useUiContributions()
  const hasSourcesSubCard = sourcesEnabled && uiSnap.autonomySubCards.some((c) => c.pluginId === 'anywhere.sources')

  const [summary, setSummary] = useState<AutonomySummary | null>(null)
  const [matrixDevices, setMatrixDevices] = useState<AutonomyDevice[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sourcesError, setSourcesError] = useState<string | null>(null)
  const lastHubRef = useRef<string>('')
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set())
  const busyKeysRef = useRef<Set<string>>(new Set())
  const [pendingHandsOff, setPendingHandsOff] = useState<AutonomySource | null>(null)
  const [pendingActGrant, setPendingActGrant] = useState<
    | { kind: 'device'; deviceId: string; deviceName: string }
    | { kind: 'agent'; deviceId: string; deviceName: string; agentId: string; agentName: string }
    | null
  >(null)
  const [capDrafts, setCapDrafts] = useState<Record<string, string>>({})
  const [forbiddenHint, setForbiddenHint] = useState(false)
  const [subTab, setSubTab] = useState<'sources' | 'matrix'>(() => (hasSourcesSubCard ? 'sources' : 'matrix'))
  const [pendingSubTab, setPendingSubTab] = useState<'sources' | 'matrix' | null>(null)
  useEffect(() => {
    if (!hasSourcesSubCard && subTab === 'sources') {
      setSubTab('matrix')
    }
  }, [hasSourcesSubCard, subTab])
  const [expandedDevices, setExpandedDevices] = useState<ReadonlySet<string>>(() => new Set())
  const toggleExpandDevice = (deviceId: string) => {
    setExpandedDevices((prev) => {
      const next = new Set(prev)
      if (next.has(deviceId)) next.delete(deviceId)
      else next.add(deviceId)
      return next
    })
  }
  const hasDirtyCaps = Boolean(
    summary?.sources.some((s) => {
      const draft = (capDrafts[s.sourceId] ?? String(s.policy.dailyCap)).trim()
      return draft !== String(s.policy.dailyCap)
    }),
  )
  const requestSubTab = (next: 'sources' | 'matrix') => {
    if (next === subTab) return
    if (subTab === 'sources' && hasDirtyCaps) {
      setPendingSubTab(next)
      return
    }
    setSubTab(next)
  }
  const alive = useRef(true)
  const loadReqRef = useRef(0)

  const acquireBusy = (key: string): boolean => {
    if (busyKeysRef.current.has(key)) return false
    busyKeysRef.current.add(key)
    setBusyKeys(new Set(busyKeysRef.current))
    return true
  }
  const releaseBusy = (key: string): void => {
    busyKeysRef.current.delete(key)
    if (alive.current) setBusyKeys(new Set(busyKeysRef.current))
  }

  const load = useCallback(async () => {
    const req = ++loadReqRef.current
    if (!live || !activeHub) {
      lastHubRef.current = ''
      setSummary(null)
      setMatrixDevices(null)
      setError(null)
      setSourcesError(null)
      setLoading(false)
      return
    }
    if (lastHubRef.current !== activeHub) {
      lastHubRef.current = activeHub
      setSummary(null)
      setMatrixDevices(null)
      setCapDrafts({})
    }
    setLoading(true)
    setError(null)
    setSourcesError(null)
    try {
      const [matrixRes, summaryRes] = await Promise.allSettled([
        fetchPermissionsMatrix(),
        sourcesEnabled ? fetchAutonomySummary(7) : Promise.resolve(null),
      ])
      if (!alive.current || req !== loadReqRef.current) return
      const nextSummary = summaryRes.status === 'fulfilled' ? summaryRes.value : null
      const nextDevices = matrixRes.status === 'fulfilled'
        ? matrixRes.value.devices
        : (nextSummary ? nextSummary.devices : null)
      if (!nextSummary && !nextDevices) {
        const firstErr = matrixRes.status === 'rejected'
          ? matrixRes.reason
          : (summaryRes.status === 'rejected' ? summaryRes.reason : new Error('load failed'))
        setError(errorCodeOf(firstErr))
        return
      }
      setMatrixDevices(nextDevices)
      if (nextSummary) {
        setSummary(nextSummary)
        setCapDrafts(Object.fromEntries(nextSummary.sources.map((s) => [s.sourceId, String(s.policy.dailyCap)])))
      } else {
        if (summaryRes.status === 'rejected') {
          const err = summaryRes.reason
          const code = errorCodeOf(err)
          const sourcesDisabled =
            (isApiError(err) && err.status === 404) ||
            code === 'E_NOT_FOUND' ||
            code === 'E_FEATURE_DISABLED' ||
            code === 'E_PLUGIN_DISABLED'
          setSourcesError(sourcesDisabled ? null : code)
        }
        setSummary({
          windowDays: 7,
          calibration: {
            reviewedTotal: 0,
            approvedCount: 0,
            approvalRate: null,
            autoAppliedCount: 0,
            autoUndoneCount: 0,
            acceptancesAccepted: 0,
            acceptancesRejected: 0,
          },
          sources: [],
          devices: nextDevices ?? [],
        })
        setCapDrafts({})
      }
    } catch (e) {
      if (!alive.current || req !== loadReqRef.current) return
      setError(errorCodeOf(e))
    } finally {
      if (alive.current && req === loadReqRef.current) setLoading(false)
    }
  }, [live, activeHub, sourcesEnabled])

  useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false; loadReqRef.current++ }
  }, [load])

  const saveSourcePreset = async (src: AutonomySource, preset: PolicyPreset) => {
    const lock = `src:${src.sourceId}`
    if (!acquireBusy(lock)) return
    try {
      const updated = await updateSourcePolicy(src.sourceId, { preset, dailyCap: src.policy.dailyCap })
      if (!alive.current) return
      setSummary((prev) => prev
        ? { ...prev, sources: prev.sources.map((s) => (s.sourceId === src.sourceId ? { ...s, policy: updated } : s)) }
        : prev)
      setCapDrafts((prev) => ({ ...prev, [src.sourceId]: String(updated.dailyCap) }))
      flashSaved(`auto-src-${src.sourceId}`)
      toast(t('sources.analysis.policy.saved'), { tone: 'ok' })
    } catch (e) {
      if (alive.current) toast(t('sources.analysis.policy.saveFailed', { error: errText(t, errorCodeOf(e)) }), { tone: 'danger' })
    } finally {
      releaseBusy(lock)
      if (alive.current) setPendingHandsOff(null)
    }
  }

  const commitDailyCap = async (src: AutonomySource) => {
    const raw = (capDrafts[src.sourceId] ?? '').trim()
    if (!raw) {
      setCapDrafts((prev) => ({ ...prev, [src.sourceId]: String(src.policy.dailyCap) }))
      return
    }
    if (raw === String(src.policy.dailyCap)) return
    const parsed = Math.round(Number(raw))
    if (!Number.isFinite(parsed)) {
      setCapDrafts((prev) => ({ ...prev, [src.sourceId]: String(src.policy.dailyCap) }))
      return
    }
    const cap = Math.min(500, Math.max(0, parsed))
    setCapDrafts((prev) => ({ ...prev, [src.sourceId]: String(cap) }))
    if (cap === src.policy.dailyCap) return
    const lock = `src:${src.sourceId}`
    if (!acquireBusy(lock)) return
    try {
      const updated = await updateSourcePolicy(src.sourceId, {
        defaultLevel: src.policy.defaultLevel,
        rules: src.policy.rules.map((r) => ({ ...r, dailyCap: cap })),
        dailyCap: cap,
      })
      if (!alive.current) return
      setSummary((prev) => prev
        ? { ...prev, sources: prev.sources.map((s) => (s.sourceId === src.sourceId ? { ...s, policy: updated } : s)) }
        : prev)
      flashSaved(`auto-src-${src.sourceId}`)
      toast(t('settings.auto.sources.capSaved'), { tone: 'ok' })
    } catch (e) {
      if (!alive.current) return
      setCapDrafts((prev) => ({ ...prev, [src.sourceId]: String(src.policy.dailyCap) }))
      toast(t('sources.analysis.policy.saveFailed', { error: errText(t, errorCodeOf(e)) }), { tone: 'danger' })
    } finally {
      releaseBusy(lock)
    }
  }

  const setDeviceTier = async (deviceId: string, tier: PermissionTier) => {
    const lock = `dev:${deviceId}`
    if (!acquireBusy(lock)) return
    setForbiddenHint(false)
    try {
      const res = await updateDeviceChiefTier(deviceId, tier)
      if (!alive.current) return
      const applyDevicePatch = (list: AutonomyDevice[]) =>
        list.map((d) =>
          d.deviceId !== deviceId
            ? d
            : {
                ...d,
                chiefTier: res.tier,
                agents: d.agents.map((a) => (a.inherited ? { ...a, tier: res.tier } : a)),
              },
        )
      setMatrixDevices((prev) => (prev ? applyDevicePatch(prev) : prev))
      setSummary((prev) => (prev ? { ...prev, devices: applyDevicePatch(prev.devices) } : prev))
      flashSaved(`auto-dev-${deviceId}`)
      toast(t('settings.auto.matrix.saved'), { tone: 'ok' })
    } catch (e) {
      if (!alive.current) return
      const code = errorCodeOf(e)
      if (code === 'E_FORBIDDEN' || (isApiError(e) && e.status === 403)) {
        setForbiddenHint(true)
        toast(t('settings.auto.matrix.forbidden'), { tone: 'danger' })
      } else {
        toast(t('settings.auto.matrix.saveFailed', { error: errText(t, code) }), { tone: 'danger' })
      }
    } finally {
      releaseBusy(lock)
    }
  }

  const setAgentTier = async (deviceId: string, agentId: string, pick: PermissionTier | 'inherit') => {
    const lock = `ag:${deviceId}:${agentId}`
    if (!acquireBusy(lock)) return
    setForbiddenHint(false)
    try {
      const res = await updateAgentDeviceTier(deviceId, agentId, pick === 'inherit' ? null : pick)
      if (!alive.current) return
      const applyAgentPatch = (list: AutonomyDevice[]) =>
        list.map((d) =>
          d.deviceId !== deviceId
            ? d
            : {
                ...d,
                agents: d.agents.map((a) =>
                  a.agentId !== agentId ? a : { ...a, tier: res.tier, inherited: res.inherited },
                ),
              },
        )
      setMatrixDevices((prev) => (prev ? applyAgentPatch(prev) : prev))
      setSummary((prev) => (prev ? { ...prev, devices: applyAgentPatch(prev.devices) } : prev))
      flashSaved(`auto-ag-${deviceId}-${agentId}`)
      toast(t('settings.auto.matrix.saved'), { tone: 'ok' })
    } catch (e) {
      if (!alive.current) return
      const code = errorCodeOf(e)
      if (code === 'E_FORBIDDEN' || (isApiError(e) && e.status === 403)) {
        setForbiddenHint(true)
        toast(t('settings.auto.matrix.forbidden'), { tone: 'danger' })
      } else {
        toast(t('settings.auto.matrix.saveFailed', { error: errText(t, code) }), { tone: 'danger' })
      }
    } finally {
      releaseBusy(lock)
    }
  }

  if (!live) {
    return (
      <div className="settings-stack">
        <div className="settings-banner" data-testid="autonomy-offline-banner">
          <div className="grow stack gap-1">
            <strong>{t('settings.auto.offline.title')}</strong>
            <p className="settings-hint">{t('settings.auto.offline.body')}</p>
          </div>
          {go && (
            <Button size="sm" icon={Cloud} onClick={() => go('settings', 'server')}>
              {t('settings.notif.offline.action')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  if (loading && !summary) {
    return (
      <div className="settings-stack" role="status" aria-label={t('common.loading')}>
        <Card className="settings-card">
          <Skeleton w="40%" h={18} />
          <Skeleton w="100%" h={48} />
          <Skeleton w="100%" h={48} />
        </Card>
      </div>
    )
  }

  if (error && !summary) {
    return (
      <div className="settings-stack">
        <div className="settings-banner" role="alert">
          <div className="grow stack gap-1">
            <strong>{t('settings.sec.autonomy')}</strong>
            <p className="settings-err">{t('settings.auto.loadFailed', { error: errText(t, error) })}</p>
          </div>
          <Button size="sm" icon={RefreshCw} onClick={() => void load()}>{t('live.server.browser.refresh')}</Button>
        </div>
      </div>
    )
  }

  const devices = matrixDevices ?? summary?.devices ?? []
  const cal = summary?.calibration
  const days = summary?.windowDays ?? 7
  const activeTab: 'sources' | 'matrix' = hasSourcesSubCard ? subTab : 'matrix'

  return (
    <div className="settings-stack">
      {hasSourcesSubCard && (
        <div className="settings-subtabs">
          <Segmented<'sources' | 'matrix'>
            label={t('settings.auto.tabs')}
            value={activeTab}
            onChange={requestSubTab}
            options={[
              { value: 'sources', label: t('settings.auto.tab.sources') },
              { value: 'matrix', label: t('settings.auto.tab.matrix') },
            ]}
          />
        </div>
      )}

      {/* (a) Source Extraction Autonomy (contributed by `anywhere.sources` plugin) */}
      {hasSourcesSubCard && activeTab === 'sources' && (
      <Card className="settings-card" data-testid="autonomy-sources">
        <SectionHeader
          title={t('settings.auto.sources.title')}
          sub={t('settings.auto.sources.sub')}
          action={
            <Button size="sm" variant="ghost" icon={RefreshCw} disabled={loading} onClick={() => void load()}>
              {t('live.server.browser.refresh')}
            </Button>
          }
        />
        {sourcesError ? (
          <div className="settings-banner" role="alert">
            <div className="grow stack gap-1">
              <p className="settings-err">{t('settings.auto.loadFailed', { error: errText(t, sourcesError) })}</p>
            </div>
            <Button size="sm" icon={RefreshCw} onClick={() => void load()}>{t('live.server.browser.refresh')}</Button>
          </div>
        ) : !summary || summary.sources.length === 0 ? (
          <div className="settings-panel">
            <EmptyState
              icon={ShieldCheck}
              title={t('settings.auto.sources.empty')}
              action={go ? <Button size="sm" onClick={() => go('sources')}>{t('settings.auto.sources.go')}</Button> : undefined}
            />
          </div>
        ) : (
          <ul className="settings-auto-list">
            {summary.sources.map((src) => {
              const preset = policyPresetOf(src.policy)
              const busySrc = busyKeys.has(`src:${src.sourceId}`)
              return (
                <li key={src.sourceId} className="settings-auto-row settings-auto-source-row" data-source-id={src.sourceId}>
                  <div className="settings-auto-text">
                    <div className="settings-row-label">
                      <strong>{src.name}</strong>
                      <Pill>{src.kind}</Pill>
                      {src.paused && <Pill tone="warn">{t('settings.auto.sources.paused')}</Pill>}
                      {!src.cloudAnalysis && <Pill>{t('settings.auto.sources.cloudOff')}</Pill>}
                      <Saved id={`auto-src-${src.sourceId}`} />
                    </div>
                    <div className="settings-hint">
                      {preset
                        ? t(`sources.analysis.policy.${preset === 'hands_off' ? 'handsOffHint' : `${preset}Hint`}`)
                        : t('settings.auto.sources.custom')}
                    </div>
                  </div>
                  <div className="settings-auto-source-ctls">
                    <div className="settings-rg" role="group" aria-label={src.name}>
                      {PRESETS.map((p) => {
                        const checked = preset === p
                        return (
                          <label key={p} className={cx(checked && 'is-checked')}>
                            <input
                              type="radio"
                              name={`auto-src-${src.sourceId}`}
                              checked={checked}
                              disabled={busySrc}
                              onChange={() => {
                                if (p === 'hands_off') setPendingHandsOff(src)
                                else void saveSourcePreset(src, p)
                              }}
                            />
                            <span>{t(`sources.analysis.policy.${p}`)}</span>
                          </label>
                        )
                      })}
                    </div>
                    <label className="settings-auto-cap">
                      <span className="settings-hint">{t('settings.auto.sources.cap')}</span>
                      <input
                        className="input num settings-cap-input"
                        type="number"
                        min={0}
                        max={500}
                        aria-label={`${src.name} · ${t('settings.auto.sources.cap')}`}
                        value={capDrafts[src.sourceId] ?? String(src.policy.dailyCap)}
                        disabled={busySrc}
                        onChange={(e) => setCapDrafts((prev) => ({ ...prev, [src.sourceId]: e.target.value }))}
                        onBlur={() => void commitDailyCap(src)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void commitDailyCap(src)
                            ;(e.target as HTMLInputElement).blur()
                          }
                        }}
                      />
                    </label>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </Card>
      )}

      {/* (b) Agent × Device Permission Matrix (permanent microkernel capability) */}
      {activeTab === 'matrix' && (
      <Card className="settings-card" data-testid="autonomy-matrix">
        <SectionHeader title={t('settings.auto.matrix.title')} />
        {forbiddenHint && (
          <div className="settings-banner" role="alert">
            <p className="settings-err">{t('settings.auto.matrix.forbidden')}</p>
          </div>
        )}
        {devices.length === 0 ? (
          <p className="settings-hint">{t('settings.auto.matrix.empty')}</p>
        ) : (
          <div className="stack gap-3">
            {devices.map((dev) => {
              const devBusy = busyKeys.has(`dev:${dev.deviceId}`)
              const overrideCount = dev.agents.filter((ag) => !ag.inherited).length
              const isOpen = expandedDevices.has(dev.deviceId)
              return (
                <div key={dev.deviceId} className="settings-panel stack gap-2" data-device-id={dev.deviceId}>
                  <div className="settings-auto-dev-head">
                    <DeviceTile platform={dev.platform as 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'web'} size="sm" />
                    <div className="grow stack gap-1" style={{ minWidth: 0 }}>
                      <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                        <strong>{dev.name}</strong>
                        <span title={t(dev.online ? 'settings.auto.matrix.online' : 'settings.auto.matrix.offline')}>
                          <Dot state={dev.online ? 'online' : 'offline'} />
                        </span>
                        {overrideCount > 0 && (
                          <span className="settings-meta-chip">{t('settings.auto.matrix.overrideTag')} {overrideCount}</span>
                        )}
                        <Saved id={`auto-dev-${dev.deviceId}`} />
                      </div>
                    </div>
                    <div className="row gap-2" style={{ alignItems: 'center' }}>
                      <SelectField
                        variant="compact"
                        ariaLabel={`${dev.name} ${t('settings.auto.matrix.defaultTier')}`}
                        sheetTitle={`${dev.name} ${t('settings.auto.matrix.defaultTier')}`}
                        value={dev.chiefTier}
                        disabled={devBusy}
                        options={TIERS.map((tier) => ({ value: tier, label: t(`settings.auto.matrix.${tier}`) }))}
                        onChange={(v) => {
                          const nextTier = v as PermissionTier
                          if (nextTier === 'act' && dev.chiefTier !== 'act') {
                            setPendingActGrant({ kind: 'device', deviceId: dev.deviceId, deviceName: dev.name })
                            return
                          }
                          void setDeviceTier(dev.deviceId, nextTier)
                        }}
                      />
                    </div>
                  </div>

                  {dev.agents.length > 0 && (
                    <div>
                      <button
                        type="button"
                        className="settings-auto-expand-btn"
                        aria-expanded={isOpen}
                        onClick={() => toggleExpandDevice(dev.deviceId)}
                      >
                        <ChevronDown size={14} aria-hidden className={cx(isOpen && 'is-open')} />
                        <span>{t('settings.auto.matrix.expandAgents', { n: dev.agents.length })}</span>
                      </button>
                      {isOpen && (
                        <ul className="settings-auto-list" style={{ marginTop: 6 }}>
                          {dev.agents.map((ag) => {
                            const agBusy = busyKeys.has(`ag:${dev.deviceId}:${ag.agentId}`)
                            const selectVal: PermissionTier | 'inherit' = ag.inherited ? 'inherit' : ag.tier
                            return (
                              <li key={ag.agentId} className="settings-auto-row" data-agent-id={ag.agentId}>
                                <div className="settings-auto-text">
                                  <div className="settings-row-label">
                                    <span>{ag.name}</span>
                                    {!ag.inherited && (
                                      <span className="settings-meta-chip">{t('settings.auto.matrix.overrideTag')}</span>
                                    )}
                                    <Saved id={`auto-ag-${dev.deviceId}-${ag.agentId}`} />
                                  </div>
                                </div>
                                <div className="settings-row-ctl">
                                  <SelectField
                                    variant="compact"
                                    ariaLabel={t('settings.auto.matrix.agentTier', { agent: ag.name, device: dev.name })}
                                    sheetTitle={t('settings.auto.matrix.agentTier', { agent: ag.name, device: dev.name })}
                                    value={selectVal}
                                    disabled={agBusy}
                                    options={[
                                      { value: 'inherit', label: t('settings.auto.matrix.inherit', { tier: t(`settings.auto.matrix.${dev.chiefTier}`) }) },
                                      ...TIERS.map((tier) => ({ value: tier, label: t(`settings.auto.matrix.${tier}`) })),
                                    ]}
                                    onChange={(v) => {
                                      const nextPick = v as PermissionTier | 'inherit'
                                      if (nextPick === 'act' && selectVal !== 'act') {
                                        setPendingActGrant({
                                          kind: 'agent',
                                          deviceId: dev.deviceId,
                                          deviceName: dev.name,
                                          agentId: ag.agentId,
                                          agentName: ag.name,
                                        })
                                        return
                                      }
                                      void setAgentTier(dev.deviceId, ag.agentId, nextPick)
                                    }}
                                  />
                                </div>
                              </li>
                            )
                          })}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        <Advanced title={t('settings.auto.hierarchy.title')}>
          <div className="settings-panel settings-hierarchy-box" data-testid="autonomy-hierarchy-card">
            <ul className="settings-hierarchy-list">
              <li>{t('settings.auto.hierarchy.step1')}</li>
              <li>{t('settings.auto.hierarchy.step2')}</li>
              <li>{t('settings.auto.hierarchy.step3')}</li>
            </ul>
          </div>
        </Advanced>
      </Card>
      )}

      {/* (c) 7-Day Calibration (contributed by `anywhere.sources` plugin) */}
      {hasSourcesSubCard && activeTab === 'sources' && (
      <Card className="settings-card" flat data-testid="autonomy-calibration">
        <div className="eyebrow">{t('settings.auto.calib.title')}</div>
        {!cal || cal.approvalRate === null || cal.reviewedTotal === 0 ? (
          <div className="stack gap-2">
            <p className="settings-hint">{t('settings.auto.calib.empty', { days })}</p>
            {cal && cal.autoAppliedCount > 0 && (
              <p className="settings-hint">
                {t('settings.auto.calib.autoOnly', { days, auto: cal.autoAppliedCount, undone: cal.autoUndoneCount })}
              </p>
            )}
          </div>
        ) : (
          <div className="stack gap-2">
            <p>
              {t('settings.auto.calib.body', {
                rate: cal.approvalRate,
                auto: cal.autoAppliedCount,
                undone: cal.autoUndoneCount,
              })}
            </p>
            <Progress value={cal.approvalRate / 100} tone="ok" />
            <p className="settings-hint">
              {t('settings.auto.calib.detail', {
                approved: cal.approvedCount,
                total: cal.reviewedTotal,
                accOk: cal.acceptancesAccepted,
                accNo: cal.acceptancesRejected,
              })}
            </p>
          </div>
        )}
      </Card>
      )}

      <ConfirmDialog
        open={pendingHandsOff !== null}
        title={t('sources.analysis.policy.confirmTitle')}
        body={t('sources.analysis.policy.confirmBody')}
        confirmLabel={t('sources.analysis.policy.confirmCta')}
        onClose={() => setPendingHandsOff(null)}
        onConfirm={() => { if (pendingHandsOff) void saveSourcePreset(pendingHandsOff, 'hands_off') }}
      />
      <ConfirmDialog
        open={pendingActGrant !== null}
        danger
        title={t('settings.auto.matrix.actConfirmTitle')}
        body={
          pendingActGrant?.kind === 'device'
            ? t('settings.auto.matrix.actConfirmDeviceBody', { device: pendingActGrant.deviceName })
            : pendingActGrant?.kind === 'agent'
              ? t('settings.auto.matrix.actConfirmAgentBody', { agent: pendingActGrant.agentName, device: pendingActGrant.deviceName })
              : ''
        }
        confirmLabel={t('settings.auto.matrix.actConfirmCta')}
        onClose={() => setPendingActGrant(null)}
        onConfirm={() => {
          const g = pendingActGrant
          setPendingActGrant(null)
          if (!g) return
          if (g.kind === 'device') void setDeviceTier(g.deviceId, 'act')
          else void setAgentTier(g.deviceId, g.agentId, 'act')
        }}
      />
      <ConfirmDialog
        open={pendingSubTab !== null}
        title={t('settings.unsaved.title')}
        body={t('settings.unsaved.body')}
        confirmLabel={t('settings.unsaved.discard')}
        cancelLabel={t('settings.unsaved.stay')}
        onClose={() => setPendingSubTab(null)}
        onConfirm={() => {
          const next = pendingSubTab
          setPendingSubTab(null)
          if (summary) {
            setCapDrafts(Object.fromEntries(summary.sources.map((s) => [s.sourceId, String(s.policy.dailyCap)])))
          }
          if (next) setSubTab(next)
        }}
      />
    </div>
  )
}
