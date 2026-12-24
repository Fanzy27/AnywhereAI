/**
 * Personal Computer as Server (Mobile Remote Access) configuration panel.
 *
 * Design decisions (user-approved for 0.2.0):
 * 1. All 3 modes delivered together, with primary prominence on HTTPS modes:
 *    - Mode 1: Tailscale Private HTTPS (Recommended · Personal Free: 6 users / unlimited personal devices, `tailscale serve` only)
 *    - Mode 2: Custom Domain / Tunnel (Cloudflare Tunnel / Caddy / Nginx — does not occupy the phone's single VPN slot)
 *    - Mode 3: Same-Wi-Fi LAN Direct (Issue #25 · Explicit Opt-In) tucked inside a deeper collapsible "Advanced" section
 *      so ordinary mobile-app users are not misled into unencrypted HTTP.
 * 2. Strict HTTPS baseline preserved on native iOS/Android mobile apps (LAN HTTP targets mobile browser & LAN Desktop).
 * 3. Instant local boot stays unblocked; this panel lives in Settings › Server (local mode) and Onboarding server sheet.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ExternalLink,
  Globe,
  Info,
  Link2,
  Loader2,
  Lock,
  Power,
  ShieldCheck,
  Smartphone,
  Wifi,
} from 'lucide-react'
import { Check, ChevronDown, Copy, RefreshCw } from '../../ui/icons'
import { Button, Pill, QrCode, Segmented, Switch, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { isLoopbackUrl } from '../../lib/api/join'
import { copyText } from '../../lib/clipboard'
import {
  SetupActionError,
  setupValue,
  type CustomTunnelVerifyResult,
  type LanInterfaceInfo,
  type PersonalServerStatus,
  type TailscaleHttpsPort,
  type TailscaleProbeResult,
} from '../../lib/setup'
import { errText } from '../../features/live/errors'

type PrimaryMode = 'tailscale' | 'custom_tunnel'
type SnippetKind = 'cloudflare' | 'caddy' | 'nginx'
type PairScope = 'full' | 'write' | 'read'

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const VALID_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/
const NUMERIC_OR_HEX_LABEL_RE = /^(?:\d+|0x[0-9a-f]+)$/i
const CTRL_OR_WS_RE = /[\u0000-\u0020\u007f]/

export type ClientTunnelValidation =
  | { ok: true; url: string; host: string; hostname: string }
  | { ok: false; reasonKey: string }

/** Synchronous client-side validator mirroring `@anywhereai/protocol` & Desktop main-process rules. */
export function validatePersonalTunnelInput(raw: string): ClientTunnelValidation {
  const s = raw.trim()
  if (!s) return { ok: false, reasonKey: 'personalServer.custom.errEmpty' }
  if (s.length > 300 || CTRL_OR_WS_RE.test(s) || s.includes('\\')) return { ok: false, reasonKey: 'personalServer.custom.errChars' }
  if (s.includes('*')) return { ok: false, reasonKey: 'personalServer.custom.errWildcard' }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { ok: false, reasonKey: 'personalServer.custom.errUrl' }
  }
  if (u.protocol !== 'https:') return { ok: false, reasonKey: 'personalServer.custom.errHttps' }
  if (u.username || u.password) return { ok: false, reasonKey: 'personalServer.custom.errCreds' }
  if (u.search || u.hash || (u.pathname !== '' && u.pathname !== '/')) {
    return { ok: false, reasonKey: 'personalServer.custom.errRootOnly' }
  }
  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const hostNoTrailDot = hostname.replace(/\.$/, '')
  const labels = hostname.split('.')
  if (
    !hostname ||
    hostNoTrailDot === 'localhost' ||
    hostNoTrailDot.endsWith('.localhost') ||
    hostNoTrailDot.endsWith('.local') ||
    hostNoTrailDot.endsWith('.internal') ||
    hostNoTrailDot.endsWith('.arpa') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) ||
    hostname.includes(':') ||
    labels.every((l) => NUMERIC_OR_HEX_LABEL_RE.test(l))
  ) {
    return { ok: false, reasonKey: 'personalServer.custom.errLocalOrIp' }
  }
  if (labels.length < 2 || labels.some((l) => !DNS_LABEL_RE.test(l)) || !VALID_TLD_RE.test(labels[labels.length - 1]!)) {
    return { ok: false, reasonKey: 'personalServer.custom.errFqdn' }
  }
  const port = u.port && u.port !== '443' ? `:${u.port}` : ''
  const host = `${hostname}${port}`
  return { ok: true, url: `https://${host}`, host, hostname }
}

function isAllowedTailscaleLink(raw: string | undefined): boolean {
  if (!raw) return false
  try {
    const u = new URL(raw)
    return (
      u.protocol === 'https:' &&
      u.hostname.toLowerCase() === 'login.tailscale.com' &&
      (!u.port || u.port === '443') &&
      !u.username &&
      !u.password
    )
  } catch {
    return false
  }
}

function buildReverseProxySnippet(kind: SnippetKind, host: string, gatewayPort: number): string {
  const safeHost = host || 'mac-hub.example.com'
  const port = gatewayPort || 47921
  if (kind === 'cloudflare') {
    return [
      '# 1. Create a Cloudflare Named Tunnel (free)',
      'cloudflared tunnel login',
      'cloudflared tunnel create anywhereai-mac',
      '',
      '# 2. ~/.cloudflared/config.yml',
      'ingress:',
      `  - hostname: ${safeHost}`,
      `    service: http://127.0.0.1:${port}`,
      '  - service: http_status:404',
      '',
      '# 3. Run tunnel',
      'cloudflared tunnel run anywhereai-mac',
    ].join('\n')
  }
  if (kind === 'caddy') {
    return [
      `${safeHost} {`,
      `  reverse_proxy 127.0.0.1:${port} {`,
      '    header_up Host {http.request.host}',
      '    flush_interval -1',
      '  }',
      '}',
    ].join('\n')
  }
  return [
    'location / {',
    `  proxy_pass http://127.0.0.1:${port};`,
    '  proxy_http_version 1.1;',
    '  proxy_set_header Host $host;',
    '  proxy_set_header Upgrade $http_upgrade;',
    '  proxy_set_header Connection "upgrade";',
    '  proxy_buffering off;',
    '  proxy_read_timeout 3600s;',
    '}',
  ].join('\n')
}

export interface PersonalServerPanelProps {
  initialStatus?: PersonalServerStatus | null
  initialTailscale?: TailscaleProbeResult | null
  initialLanInterfaces?: LanInterfaceInfo[]
  /** Initial state of the deep/advanced LAN collapsible section (defaults to false unless LAN mode is active). */
  defaultLanOpen?: boolean
  compact?: boolean
  /** Optional local-edition readiness indicator (used by Onboarding when auto-local may still be booting). */
  localReady?: boolean
  /** Optional hook to await or start Local Edition before enabling/verifying Personal Server. */
  ensureLocalMode?: () => Promise<boolean>
  onStatusChange?: (status: PersonalServerStatus) => void
}

export function PersonalServerPanel({
  initialStatus = null,
  initialTailscale = null,
  initialLanInterfaces,
  defaultLanOpen,
  compact = false,
  localReady = true,
  ensureLocalMode,
  onStatusChange,
}: PersonalServerPanelProps) {
  const t = useT()
  const { toast } = useStore()
  const bridge = window.aaSetup

  const [status, setStatus] = useState<PersonalServerStatus | null>(initialStatus)
  const [tailscale, setTailscale] = useState<TailscaleProbeResult | null>(
    initialTailscale ?? initialStatus?.tailscale ?? null,
  )
  const [primaryMode, setPrimaryMode] = useState<PrimaryMode>(() =>
    initialStatus?.mode === 'custom_tunnel' ? 'custom_tunnel' : 'tailscale',
  )
  const [tsPort, setTsPort] = useState<TailscaleHttpsPort>(initialStatus?.tailscaleHttpsPort ?? 443)

  const [customUrl, setCustomUrl] = useState(initialStatus?.customUrl ?? '')
  const [snippetKind, setSnippetKind] = useState<SnippetKind>('cloudflare')
  const [verifyBusy, setVerifyBusy] = useState(false)
  const [verifyResult, setVerifyResult] = useState<CustomTunnelVerifyResult | null>(null)

  const [lanOpen, setLanOpen] = useState<boolean>(() =>
    defaultLanOpen !== undefined
      ? defaultLanOpen
      : Boolean(initialStatus?.mode === 'lan' && initialStatus?.active),
  )
  const [lanNics, setLanNics] = useState<LanInterfaceInfo[]>(initialLanInterfaces ?? [])
  const [lanIp, setLanIp] = useState(initialStatus?.lanIp ?? initialLanInterfaces?.[0]?.address ?? '')
  const [lanPort, setLanPort] = useState(String(initialStatus?.lanPort ?? 47929))
  const [lanConfirmed, setLanConfirmed] = useState(Boolean(initialStatus?.lanConfirmed && initialStatus?.active))

  const [probingTs, setProbingTs] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionErr, setActionErr] = useState<string>('')
  const [actionErrCode, setActionErrCode] = useState<string>('')
  const [authUrl, setAuthUrl] = useState<string | undefined>(initialStatus?.authUrl ?? initialTailscale?.authUrl)

  // Live inline mobile pairing QR state (when active)
  const [pairScope, setPairScope] = useState<PairScope>('full')
  const [pairBusy, setPairBusy] = useState(false)
  const [pairErr, setPairErr] = useState('')
  const [pairCode, setPairCode] = useState<{ pairingCode: string; expiresAt: number; serverUrl?: string } | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const mountedRef = useRef(true)
  const pairSeqRef = useRef(0)
  const probeSeqRef = useRef(0)
  const verifySeqRef = useRef(0)
  const primaryModeTouchedRef = useRef(false)
  const customUrlRef = useRef(customUrl)
  customUrlRef.current = customUrl
  const onStatusChangeRef = useRef(onStatusChange)
  onStatusChangeRef.current = onStatusChange
  const ensureLocalModeRef = useRef(ensureLocalMode)
  ensureLocalModeRef.current = ensureLocalMode
  const hasInitialStatus = initialStatus !== null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const syncAuthUrlForProbe = useCallback((probe: TailscaleProbeResult | null | undefined) => {
    if (!probe) return
    if (probe.state === 'running' || probe.state === 'ready' || probe.state === 'not_installed' || probe.state === 'https_off' || probe.state === 'port_conflict') {
      setAuthUrl(undefined)
    } else if (probe.authUrl && isAllowedTailscaleLink(probe.authUrl)) {
      setAuthUrl(probe.authUrl)
    }
  }, [])

  const applyStatus = useCallback((next: PersonalServerStatus, opts?: { syncPrimaryMode?: boolean }) => {
    if (!mountedRef.current) return
    setStatus(next)
    if (next.tailscale) setTailscale(next.tailscale)
    if (next.tailscaleHttpsPort === 443 || next.tailscaleHttpsPort === 8443) setTsPort(next.tailscaleHttpsPort)
    if (next.customUrl) setCustomUrl((cur) => (cur ? cur : next.customUrl!))
    if (next.lanIp) setLanIp((cur) => (cur ? cur : next.lanIp!))
    if (next.lanPort) setLanPort(String(next.lanPort))
    if (opts?.syncPrimaryMode) {
      if (next.mode === 'custom_tunnel') setPrimaryMode('custom_tunnel')
      else if (next.mode === 'tailscale') setPrimaryMode('tailscale')
    }
    if (next.mode === 'lan' && next.active) setLanOpen(true)
    if (next.active || next.tailscale?.state === 'running' || next.tailscale?.state === 'ready') {
      setAuthUrl(undefined)
    } else if (next.authUrl && isAllowedTailscaleLink(next.authUrl)) {
      setAuthUrl(next.authUrl)
    }
    onStatusChangeRef.current?.(next)
  }, [])

  const loadInitial = useCallback(async () => {
    if (!bridge?.personalServerStatus) return
    try {
      const st = await setupValue(bridge.personalServerStatus())
      if (!mountedRef.current) return
      applyStatus(st, { syncPrimaryMode: !primaryModeTouchedRef.current })
      if (bridge.personalServerListLanInterfaces) {
        const nics = await setupValue(bridge.personalServerListLanInterfaces()).catch(() => [])
        if (!mountedRef.current) return
        setLanNics(nics)
        if (!st.lanIp && nics[0]?.address) setLanIp((cur) => cur || nics[0]!.address)
      }
      if (bridge.personalServerProbeTailscale) {
        const seq = ++probeSeqRef.current
        setProbingTs(true)
        try {
          const probe = await setupValue(bridge.personalServerProbeTailscale({ httpsPort: st.tailscaleHttpsPort }))
          if (!mountedRef.current || seq !== probeSeqRef.current) return
          setTailscale(probe)
          syncAuthUrlForProbe(probe)
        } finally {
          if (mountedRef.current && seq === probeSeqRef.current) setProbingTs(false)
        }
      }
    } catch { /* ignore initial load error in non-desktop/test stubs */ }
  }, [bridge, applyStatus, syncAuthUrlForProbe])

  useEffect(() => {
    if (!hasInitialStatus && bridge?.personalServerStatus) {
      void loadInitial()
    }
    const off = bridge?.onPersonalServerChanged?.((st) => applyStatus(st))
    return () => { off?.() }
  }, [bridge, hasInitialStatus, loadInitial, applyStatus])

  useEffect(() => {
    if (!pairCode) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [pairCode])

  const issuePairing = useCallback(async (scope: PairScope) => {
    const seq = ++pairSeqRef.current
    setPairBusy(true)
    setPairErr('')
    try {
      const res = await hubClient.post<{ pairingCode: string; expiresAt: number; serverUrl?: string }>(
        '/api/v1/pairing',
        { role: 'client', scope, ttlSeconds: 600 },
      )
      if (!mountedRef.current || seq !== pairSeqRef.current) return
      if (!res || typeof res.pairingCode !== 'string' || !res.pairingCode.trim() || !Number.isFinite(res.expiresAt)) {
        setPairCode(null)
        setPairErr(errText(t, 'E_NETWORK'))
        return
      }
      setPairCode(res)
      setNow(Date.now())
    } catch (e) {
      if (!mountedRef.current || seq !== pairSeqRef.current) return
      setPairErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'))
    } finally {
      if (mountedRef.current && seq === pairSeqRef.current) setPairBusy(false)
    }
  }, [t])

  const activePublicUrl = status?.active && status.publicUrl ? status.publicUrl : ''
  useEffect(() => {
    if (!activePublicUrl) {
      pairSeqRef.current += 1
      setPairCode(null)
      setPairErr('')
      return
    }
    void issuePairing(pairScope)
  }, [activePublicUrl, pairScope, issuePairing])

  const formatPersonalErr = (e: unknown): { code: string; msg: string } => {
    if (e instanceof SetupActionError) {
      if (e.authUrl && isAllowedTailscaleLink(e.authUrl)) setAuthUrl(e.authUrl)
      const key = `personalServer.err.${e.code}`
      const translated = t(key)
      const msg = translated !== key ? (e.detail ? `${translated} (${e.detail})` : translated) : (e.detail || errText(t, e.code))
      return { code: e.code, msg }
    }
    return { code: 'E_NETWORK', msg: errText(t, 'E_NETWORK') }
  }

  const ensureReadyForLocalAction = async (): Promise<boolean> => {
    if (localReady) return true
    if (ensureLocalModeRef.current) {
      return await ensureLocalModeRef.current()
    }
    if (bridge?.startLocal) {
      await setupValue(bridge.startLocal())
      return true
    }
    return false
  }

  const startLocalFromPanel = async () => {
    if (busyAction) return
    setBusyAction('start-local')
    setActionErr('')
    setActionErrCode('')
    try {
      if (ensureLocalModeRef.current) {
        await ensureLocalModeRef.current()
      } else if (bridge?.startLocal) {
        await setupValue(bridge.startLocal())
      }
      if (!mountedRef.current) return
      await loadInitial()
    } catch (e) {
      if (!mountedRef.current) return
      const { code, msg } = formatPersonalErr(e)
      setActionErr(msg)
      setActionErrCode(code)
      toast(msg, { tone: 'danger' })
    } finally {
      if (mountedRef.current) setBusyAction(null)
    }
  }

  const probeTailscaleNow = async (overridePort?: TailscaleHttpsPort) => {
    if (!bridge?.personalServerProbeTailscale) return
    const seq = ++probeSeqRef.current
    setProbingTs(true)
    setActionErr('')
    setActionErrCode('')
    try {
      const probe = await setupValue(bridge.personalServerProbeTailscale({ httpsPort: overridePort ?? tsPort }))
      if (!mountedRef.current || seq !== probeSeqRef.current) return
      setTailscale(probe)
      syncAuthUrlForProbe(probe)
    } catch (e) {
      if (!mountedRef.current || seq !== probeSeqRef.current) return
      const { code, msg } = formatPersonalErr(e)
      setActionErr(msg)
      setActionErrCode(code)
    } finally {
      if (mountedRef.current && seq === probeSeqRef.current) setProbingTs(false)
    }
  }

  const enableTailscale = async (portOverride?: TailscaleHttpsPort) => {
    if (!bridge?.personalServerEnable || busyAction) return
    const targetPort = portOverride ?? tsPort
    setBusyAction('enable-ts')
    setActionErr('')
    setActionErrCode('')
    try {
      await ensureReadyForLocalAction()
      if (!mountedRef.current) return
      const next = await setupValue(bridge.personalServerEnable({ mode: 'tailscale', httpsPort: targetPort }))
      if (!mountedRef.current) return
      primaryModeTouchedRef.current = false
      setAuthUrl(undefined)
      applyStatus(next, { syncPrimaryMode: true })
      toast(t('personalServer.toast.enabled'), { tone: 'ok' })
    } catch (e) {
      if (!mountedRef.current) return
      const { code, msg } = formatPersonalErr(e)
      setActionErr(msg)
      setActionErrCode(code)
      toast(msg, { tone: 'danger' })
      if (code === 'E_TAILSCALE_SERVE_AUTH_REQUIRED') {
        setTailscale((cur) => (cur ? { ...cur, state: 'serve_auth_required' } : cur))
      } else {
        void probeTailscaleNow(targetPort)
      }
    } finally {
      if (mountedRef.current) setBusyAction(null)
    }
  }

  const verifyTunnelNow = async () => {
    if (!bridge?.personalServerVerifyTunnel) return
    const targetUrl = customUrlRef.current.trim()
    const seq = ++verifySeqRef.current
    setVerifyBusy(true)
    setActionErr('')
    setActionErrCode('')
    setVerifyResult(null)
    try {
      await ensureReadyForLocalAction()
      if (!mountedRef.current || seq !== verifySeqRef.current) return
      const res = await setupValue(bridge.personalServerVerifyTunnel({ url: targetUrl }))
      if (!mountedRef.current || seq !== verifySeqRef.current || customUrlRef.current.trim() !== targetUrl) return
      setVerifyResult(res)
      if (res.ok) toast(t('personalServer.custom.verifiedToast'), { tone: 'ok' })
    } catch (e) {
      if (!mountedRef.current || seq !== verifySeqRef.current || customUrlRef.current.trim() !== targetUrl) return
      const { code, msg } = formatPersonalErr(e)
      setVerifyResult({ ok: false, code, detail: msg })
    } finally {
      if (mountedRef.current && seq === verifySeqRef.current) setVerifyBusy(false)
    }
  }

  const enableCustomTunnel = async () => {
    if (!bridge?.personalServerEnable || busyAction) return
    const targetUrl = customUrlRef.current.trim()
    setBusyAction('enable-custom')
    setActionErr('')
    setActionErrCode('')
    try {
      await ensureReadyForLocalAction()
      if (!mountedRef.current) return
      const next = await setupValue(bridge.personalServerEnable({ mode: 'custom_tunnel', customUrl: targetUrl }))
      if (!mountedRef.current) return
      primaryModeTouchedRef.current = false
      setAuthUrl(undefined)
      applyStatus(next, { syncPrimaryMode: true })
      toast(t('personalServer.toast.enabled'), { tone: 'ok' })
    } catch (e) {
      if (!mountedRef.current) return
      const { code, msg } = formatPersonalErr(e)
      setActionErr(msg)
      setActionErrCode(code)
      toast(msg, { tone: 'danger' })
    } finally {
      if (mountedRef.current) setBusyAction(null)
    }
  }

  const refreshLanInterfaces = async () => {
    if (!bridge?.personalServerListLanInterfaces) return
    try {
      const nics = await setupValue(bridge.personalServerListLanInterfaces())
      if (!mountedRef.current) return
      setLanNics(nics)
      if (nics.length > 0 && !nics.some((n) => n.address === lanIp)) {
        setLanIp(nics[0]!.address)
      }
    } catch { /* ignore */ }
  }

  const enableLan = async () => {
    if (!bridge?.personalServerEnable || busyAction || !lanConfirmed) return
    const parsedPort = Number(lanPort)
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      setActionErr(t('personalServer.lan.errPort'))
      setActionErrCode('E_VALIDATION')
      return
    }
    setBusyAction('enable-lan')
    setActionErr('')
    setActionErrCode('')
    try {
      await ensureReadyForLocalAction()
      if (!mountedRef.current) return
      const next = await setupValue(
        bridge.personalServerEnable({
          mode: 'lan',
          lanIp: lanIp || lanNics[0]?.address,
          lanPort: parsedPort,
          confirmed: true,
        }),
      )
      if (!mountedRef.current) return
      setAuthUrl(undefined)
      applyStatus(next)
      toast(t('personalServer.toast.lanEnabled'), { tone: 'ok' })
    } catch (e) {
      if (!mountedRef.current) return
      const { code, msg } = formatPersonalErr(e)
      setActionErr(msg)
      setActionErrCode(code)
      toast(msg, { tone: 'danger' })
    } finally {
      if (mountedRef.current) setBusyAction(null)
    }
  }

  const disableAll = async () => {
    if (!bridge?.personalServerDisable || busyAction) return
    setBusyAction('disable')
    setActionErr('')
    setActionErrCode('')
    try {
      const next = await setupValue(bridge.personalServerDisable())
      if (!mountedRef.current) return
      setAuthUrl(undefined)
      applyStatus(next)
      toast(t('personalServer.toast.disabled'))
    } catch (e) {
      if (!mountedRef.current) return
      const { code, msg } = formatPersonalErr(e)
      setActionErr(msg)
      setActionErrCode(code)
      toast(msg, { tone: 'danger' })
    } finally {
      if (mountedRef.current) setBusyAction(null)
    }
  }

  const updatePrefs = async (patch: { preventSleep?: boolean; autoRestore?: boolean }) => {
    if (!bridge?.personalServerSetPrefs) return
    try {
      const next = await setupValue(bridge.personalServerSetPrefs(patch))
      if (!mountedRef.current) return
      applyStatus(next)
    } catch (e) {
      if (!mountedRef.current) return
      toast(formatPersonalErr(e).msg, { tone: 'danger' })
    }
  }

  const copyValue = async (text: string) => {
    const ok = await copyText(text)
    toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }

  const openExternalSafe = (url: string) => {
    if (!url.startsWith('https://')) return
    if (window.aaNative?.openExternal) {
      window.aaNative.openExternal(url)
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  const tunnelCheck = useMemo(() => validatePersonalTunnelInput(customUrl), [customUrl])
  const gwPort = status?.gatewayPort || 47921
  const isActive = Boolean(status?.active && status.publicUrl)
  const isLanActive = Boolean(isActive && status?.mode === 'lan')
  const pairUrl = (pairCode?.serverUrl && !isLoopbackUrl(pairCode.serverUrl) ? pairCode.serverUrl : '') || activePublicUrl
  const pairLeft = pairCode ? Math.max(0, Math.round((pairCode.expiresAt - now) / 1000)) : 0
  const pairExpired = Boolean(pairCode && pairLeft <= 0)
  const pairPayload = !pairExpired && pairCode && pairUrl ? `${pairUrl}|${pairCode.pairingCode}` : ''
  const pairDeepLink = !pairExpired && pairCode && pairUrl
    ? `anywhereai://connect?url=${encodeURIComponent(pairUrl)}&code=${encodeURIComponent(pairCode.pairingCode)}`
    : ''

  const tsState = tailscale?.state ?? (status?.active && status.mode === 'tailscale' ? 'running' : 'not_installed')
  const snippetText = buildReverseProxySnippet(snippetKind, tunnelCheck.ok ? tunnelCheck.host : 'mac-hub.example.com', gwPort)

  return (
    <section className={cx('ps-panel stack gap-4', compact && 'is-compact')} data-testid="personal-server-panel">
      {/* 1. Calm status hero */}
      <div className={cx('ps-hero', isActive && (isLanActive ? 'is-warn' : 'is-ok'), status?.paused && 'is-warn')}>
        <div className="ps-hero-main">
          <span
            className={cx('settings-conn-dot', isActive && !isLanActive && 'is-on', (isLanActive || status?.paused) && 'is-warn')}
            aria-hidden
          />
          <div className="grow stack gap-1" style={{ minWidth: 0 }}>
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong>
                {isActive
                  ? t('personalServer.hero.activeTitle')
                  : status?.paused
                    ? t('personalServer.hero.pausedTitle')
                    : t('personalServer.hero.localOnlyTitle')}
              </strong>
              {isActive && status?.mode === 'tailscale' && (
                <Pill tone="ok">
                  {status.derpRegion
                    ? t('personalServer.hero.tsDerpBadge', { region: status.derpRegion })
                    : t('personalServer.hero.tsBadge')}
                </Pill>
              )}
              {isActive && status?.mode === 'custom_tunnel' && (
                <Pill tone="ok">{t('personalServer.hero.customBadge')}</Pill>
              )}
              {isLanActive && (
                <Pill tone="warn">{t('personalServer.hero.lanBadge')}</Pill>
              )}
              {!isActive && !status?.paused && (
                <Pill>{t('personalServer.hero.loopbackBadge')}</Pill>
              )}
            </div>
            <div className="ps-hero-meta">
              <span className="settings-hint">
                {t('personalServer.hero.localGateway')} <code>http://127.0.0.1:{gwPort}</code>
              </span>
              {isActive && status?.publicUrl && (
                <span className="settings-hint">
                  {t('personalServer.hero.externalEntry')} <code>{status.publicUrl}</code>
                </span>
              )}
            </div>
          </div>
          {isActive && status?.publicUrl && (
            <div className="row gap-2 wrap" style={{ flexShrink: 0 }}>
              <Button size="sm" icon={Copy} onClick={() => void copyValue(status.publicUrl!)}>
                {t('personalServer.action.copyUrl')}
              </Button>
              <Button size="sm" variant="danger" icon={Power} disabled={busyAction !== null} onClick={() => void disableAll()}>
                {busyAction === 'disable' ? t('first.busy') : t('personalServer.action.disable')}
              </Button>
            </div>
          )}
        </div>
        {status?.paused && status.errorDetail && (
          <div className="ps-callout is-warn" role="alert">
            <AlertTriangle size={14} aria-hidden />
            <span>{status.errorDetail}</span>
          </div>
        )}
      </div>

      {/* 2. Primary 2 HTTPS Modes (Tailscale Recommended + Custom Domain / Tunnel) */}
      <div className="stack gap-2">
        <div className="row between gap-2 wrap" style={{ alignItems: 'baseline' }}>
          <span className="eyebrow">{t('personalServer.modes.eyebrow')}</span>
          <span className="settings-hint">{t('personalServer.modes.httpsNote')}</span>
        </div>

        <div className="ps-mode-grid" role="radiogroup" aria-label={t('personalServer.modes.eyebrow')}>
          <button
            type="button"
            role="radio"
            aria-checked={primaryMode === 'tailscale'}
            data-testid="ps-mode-tailscale"
            className={cx('ps-mode-card', primaryMode === 'tailscale' && 'is-selected')}
            onClick={() => { primaryModeTouchedRef.current = true; setPrimaryMode('tailscale'); setActionErr(''); setActionErrCode('') }}
          >
            <div className="row between gap-2" style={{ width: '100%', alignItems: 'center' }}>
              <span className="ps-mode-ico" aria-hidden><ShieldCheck size={16} /></span>
              <Pill tone="ok">{t('personalServer.mode.tailscale.badge')}</Pill>
            </div>
            <strong className="ps-mode-title">{t('personalServer.mode.tailscale.title')}</strong>
            <span className="settings-hint">{t('personalServer.mode.tailscale.sub')}</span>
            <span className="ps-mode-foot">{t('personalServer.mode.tailscale.foot')}</span>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={primaryMode === 'custom_tunnel'}
            data-testid="ps-mode-custom"
            className={cx('ps-mode-card', primaryMode === 'custom_tunnel' && 'is-selected')}
            onClick={() => { primaryModeTouchedRef.current = true; setPrimaryMode('custom_tunnel'); setActionErr(''); setActionErrCode('') }}
          >
            <div className="row between gap-2" style={{ width: '100%', alignItems: 'center' }}>
              <span className="ps-mode-ico" aria-hidden><Globe size={16} /></span>
              <Pill>{t('personalServer.mode.custom.badge')}</Pill>
            </div>
            <strong className="ps-mode-title">{t('personalServer.mode.custom.title')}</strong>
            <span className="settings-hint">{t('personalServer.mode.custom.sub')}</span>
            <span className="ps-mode-foot">{t('personalServer.mode.custom.foot')}</span>
          </button>
        </div>
      </div>

      {/* 3. Active Primary Mode Panel */}
      {primaryMode === 'tailscale' ? (
        <div className="ps-card stack gap-3" data-testid="ps-tailscale-panel">
          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong>{t(`personalServer.ts.state.${tsState}`)}</strong>
              {tailscale?.dnsName && <code className="ps-code-pill">{tailscale.dnsName}</code>}
            </div>
            <Button size="sm" variant="ghost" icon={RefreshCw} disabled={probingTs} onClick={() => void probeTailscaleNow()}>
              {probingTs ? t('personalServer.ts.probing') : t('personalServer.ts.recheck')}
            </Button>
          </div>

          {tsState === 'not_installed' && (
            <div className="stack gap-2">
              <p className="settings-hint" style={{ margin: 0 }}>{t('personalServer.ts.notInstalledBody')}</p>
              <ol className="ps-steps">
                <li>{t('personalServer.ts.installStep1')}</li>
                <li>{t('personalServer.ts.installStep2')}</li>
                <li>{t('personalServer.ts.installStep3')}</li>
              </ol>
              <div className="row gap-2 wrap">
                <Button size="sm" variant="secondary" icon={ExternalLink} onClick={() => openExternalSafe('https://tailscale.com/download')}>
                  {t('personalServer.ts.downloadBtn')}
                </Button>
                <Button size="sm" variant="primary" icon={RefreshCw} disabled={probingTs} onClick={() => void probeTailscaleNow()}>
                  {t('personalServer.ts.recheckAfterInstall')}
                </Button>
              </div>
            </div>
          )}

          {(tsState === 'needs_login' || tsState === 'stopped') && (
            <div className="stack gap-2">
              <p className="settings-hint" style={{ margin: 0 }}>{t('personalServer.ts.needsLoginBody')}</p>
              <div className="row gap-2 wrap">
                {isAllowedTailscaleLink(authUrl) && (
                  <Button size="sm" variant="secondary" icon={ExternalLink} onClick={() => openExternalSafe(authUrl!)}>
                    {t('personalServer.ts.openAuthBtn')}
                  </Button>
                )}
                <Button size="sm" variant="primary" icon={RefreshCw} disabled={probingTs} onClick={() => void probeTailscaleNow()}>
                  {t('personalServer.ts.recheck')}
                </Button>
              </div>
            </div>
          )}

          {tsState === 'https_off' && (
            <div className="stack gap-2">
              <p className="settings-hint" style={{ margin: 0 }}>{t('personalServer.ts.httpsOffBody')}</p>
              <ol className="ps-steps">
                <li>{t('personalServer.ts.httpsStep1')}</li>
                <li>{t('personalServer.ts.httpsStep2')}</li>
              </ol>
              <div className="row gap-2 wrap">
                <Button size="sm" variant="secondary" icon={ExternalLink} onClick={() => openExternalSafe('https://login.tailscale.com/admin/dns')}>
                  {t('personalServer.ts.openDnsConsole')}
                </Button>
                <Button size="sm" variant="primary" icon={RefreshCw} disabled={probingTs} onClick={() => void probeTailscaleNow()}>
                  {t('personalServer.ts.recheck')}
                </Button>
              </div>
            </div>
          )}

          {tsState === 'port_conflict' && (() => {
            const conflictPort = tailscale?.conflictPort ?? tsPort
            const altPort: TailscaleHttpsPort = conflictPort === 8443 ? 443 : 8443
            return (
              <div className="stack gap-3">
                <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                  <span className="settings-hint">{t('personalServer.ts.portLabel')}</span>
                  <Segmented<'443' | '8443'>
                    label={t('personalServer.ts.portLabel')}
                    value={String(tsPort) as '443' | '8443'}
                    onChange={(p) => { const n = p === '8443' ? 8443 : 443; setTsPort(n); void probeTailscaleNow(n) }}
                    options={[
                      { value: '443', label: '443' },
                      { value: '8443', label: '8443' },
                    ]}
                  />
                </div>
                <div className="ps-callout is-danger" role="alert">
                  <AlertTriangle size={15} aria-hidden />
                  <div className="stack gap-2 grow">
                    <span>
                      {t('personalServer.ts.portConflictBody', {
                        port: conflictPort,
                        target: tailscale?.conflictTarget ?? 'unknown',
                      })}
                    </span>
                    <div>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busyAction !== null}
                        onClick={() => { setTsPort(altPort); void enableTailscale(altPort) }}
                      >
                        {altPort === 8443 ? t('personalServer.ts.usePort8443Btn') : `${t('personalServer.ts.enableBtn')} (443)`}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            )
          })()}

          {(tsState === 'ready' || tsState === 'running' || tsState === 'serve_auth_required') && (
            <div className="stack gap-3">
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <span className="settings-hint">{t('personalServer.ts.portLabel')}</span>
                <Segmented<'443' | '8443'>
                  label={t('personalServer.ts.portLabel')}
                  value={String(tsPort) as '443' | '8443'}
                  onChange={(p) => { const n = p === '8443' ? 8443 : 443; setTsPort(n); void probeTailscaleNow(n) }}
                  options={[
                    { value: '443', label: '443' },
                    { value: '8443', label: '8443' },
                  ]}
                />
              </div>
              {!(status?.active && status.mode === 'tailscale' && status.tailscaleHttpsPort === tsPort) && (
                <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                  <span className="settings-hint">
                    <code>tailscale serve --bg --https={tsPort} http://127.0.0.1:{gwPort}</code>
                  </span>
                  <Button
                    variant="primary"
                    icon={Power}
                    disabled={busyAction !== null}
                    data-testid="ps-enable-tailscale-btn"
                    onClick={() => void enableTailscale(tsPort)}
                  >
                    {busyAction === 'enable-ts' ? t('first.busy') : t('personalServer.ts.enableBtn')}
                  </Button>
                </div>
              )}
            </div>
          )}

          {isAllowedTailscaleLink(authUrl) && (actionErr || tsState === 'serve_auth_required') && (
            <div className="ps-callout is-warn" role="alert">
              <AlertTriangle size={15} aria-hidden />
              <div className="stack gap-1 grow">
                <strong>{t('personalServer.ts.serveConsentTitle')}</strong>
                <span className="settings-hint">{t('personalServer.ts.serveConsentBody')}</span>
                <div className="row gap-2 wrap" style={{ marginTop: 4 }}>
                  <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => openExternalSafe(authUrl!)}>
                    {t('personalServer.ts.openAuthBtn')}
                  </Button>
                  <Button size="sm" variant="secondary" disabled={busyAction !== null} onClick={() => void enableTailscale(tsPort)}>
                    {t('personalServer.ts.retryEnableBtn')}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Honest practical notices: VPN slot conflict + DERP relay latency */}
          <div className="ps-callout is-info">
            <Info size={14} aria-hidden />
            <div className="stack gap-1 grow">
              <span>{t('personalServer.ts.vpnSlotNotice')}</span>
              <span className="settings-hint">{t('personalServer.ts.derpNotice')}</span>
              <div>
                <button
                  type="button"
                  className="ps-inline-link"
                  onClick={() => { primaryModeTouchedRef.current = true; setPrimaryMode('custom_tunnel'); setActionErr(''); setActionErrCode('') }}
                >
                  {t('personalServer.ts.switchCustomLink')}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="ps-card stack gap-3" data-testid="ps-custom-panel">
          <div className="stack gap-1">
            <strong>{t('personalServer.custom.title')}</strong>
            <p className="settings-hint" style={{ margin: 0 }}>{t('personalServer.custom.lead', { port: gwPort })}</p>
          </div>

          <div className="stack gap-2">
            <label className="field-label" htmlFor="ps-custom-url">{t('personalServer.custom.urlLabel')}</label>
            <div className="row gap-2 wrap">
              <input
                id="ps-custom-url"
                data-testid="ps-custom-url-input"
                className="input grow"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://mac-hub.example.com"
                value={customUrl}
                aria-invalid={customUrl.trim() !== '' && !tunnelCheck.ok}
                onChange={(e) => {
                  verifySeqRef.current += 1
                  setVerifyBusy(false)
                  setCustomUrl(e.target.value)
                  setVerifyResult(null)
                  setActionErr('')
                  setActionErrCode('')
                }}
              />
              <Button
                size="sm"
                icon={RefreshCw}
                disabled={!tunnelCheck.ok || verifyBusy || busyAction !== null}
                data-testid="ps-custom-verify-btn"
                onClick={() => void verifyTunnelNow()}
              >
                {verifyBusy ? t('first.busy') : t('personalServer.custom.verifyBtn')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon={Check}
                disabled={!tunnelCheck.ok || busyAction !== null}
                data-testid="ps-custom-enable-btn"
                onClick={() => void enableCustomTunnel()}
              >
                {busyAction === 'enable-custom' ? t('first.busy') : t('personalServer.custom.enableBtn')}
              </Button>
            </div>
            {customUrl.trim() !== '' && !tunnelCheck.ok && (
              <span className="settings-err" role="alert" data-testid="ps-custom-validation-err">
                {t(tunnelCheck.reasonKey)}
              </span>
            )}
            {verifyResult && (
              <div className={cx('ps-callout', verifyResult.ok ? 'is-ok' : 'is-danger')} role="status">
                {verifyResult.ok ? <Check size={14} aria-hidden /> : <AlertTriangle size={14} aria-hidden />}
                <span>
                  {verifyResult.ok
                    ? t('personalServer.custom.verifyOk', { ms: verifyResult.latencyMs ?? 1 })
                    : (verifyResult.detail || t('personalServer.custom.verifyFail'))}
                </span>
              </div>
            )}
          </div>

          <div className="stack gap-2">
            <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
              <span className="settings-hint">{t('personalServer.custom.snippetLead', { port: gwPort })}</span>
              <Segmented<SnippetKind>
                label={t('personalServer.custom.snippetLabel')}
                value={snippetKind}
                onChange={setSnippetKind}
                options={[
                  { value: 'cloudflare', label: 'Cloudflare Tunnel' },
                  { value: 'caddy', label: 'Caddy' },
                  { value: 'nginx', label: 'Nginx' },
                ]}
              />
            </div>
            <div className="ps-snippet-box">
              <div className="row between gap-2" style={{ alignItems: 'center', marginBottom: 6 }}>
                <span className="settings-hint">{snippetKind}</span>
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => void copyValue(snippetText)}>
                  {t('common.copy')}
                </Button>
              </div>
              <pre className="ps-snippet-pre"><code>{snippetText}</code></pre>
            </div>
          </div>
        </div>
      )}

      {(!localReady || actionErrCode === 'E_LOCAL_MODE_REQUIRED') && (ensureLocalMode || bridge?.startLocal) && (
        <div className="ps-callout is-warn" role="status" data-testid="ps-local-required-callout">
          <AlertTriangle size={15} aria-hidden />
          <div className="row between gap-2 wrap grow" style={{ alignItems: 'center' }}>
            <span>{t('personalServer.err.E_LOCAL_MODE_REQUIRED')}</span>
            <Button
              size="sm"
              variant="primary"
              disabled={busyAction !== null}
              data-testid="ps-start-local-btn"
              onClick={() => void startLocalFromPanel()}
            >
              {busyAction === 'start-local' ? t('first.busy') : t('first.localSheet.startBtn')}
            </Button>
          </div>
        </div>
      )}

      {actionErr !== '' && (
        <p className="settings-err" role="alert" data-testid="ps-action-error">{actionErr}</p>
      )}

      {/* 4. Live Mobile QR Pairing Card (rendered whenever any mode is active) */}
      {isActive && activePublicUrl && (
        <div className="ps-card ps-qr-card stack gap-3" data-testid="ps-pairing-card">
          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <Smartphone size={15} aria-hidden />
              <strong>{t('personalServer.pair.title')}</strong>
              {pairCode && !pairExpired && (
                <Pill tone="ok">
                  {t('live.pair.expires', { m: Math.floor(pairLeft / 60), s: String(pairLeft % 60).padStart(2, '0') })}
                </Pill>
              )}
            </div>
            <Segmented<PairScope>
              label={t('settings.pair.scopeLabel')}
              value={pairScope}
              onChange={setPairScope}
              options={[
                { value: 'full', label: t('settings.pair.scope.full') },
                { value: 'write', label: t('settings.pair.scope.write') },
                { value: 'read', label: t('settings.pair.scope.read') },
              ]}
            />
          </div>

          {isLanActive && (
            <div className="ps-callout is-warn" role="note" data-testid="ps-lan-http-note">
              <AlertTriangle size={14} aria-hidden />
              <span>{t('personalServer.lan.mobileHttpNotice')}</span>
            </div>
          )}

          {pairBusy && !pairCode ? (
            <div className="row gap-2" style={{ alignItems: 'center' }}>
              <Loader2 size={14} className="spin" aria-hidden />
              <span className="settings-hint">{t('settings.pair.generating')}</span>
            </div>
          ) : pairErr ? (
            <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
              <span className="settings-err">{pairErr}</span>
              <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => void issuePairing(pairScope)}>
                {t('personalServer.pair.retry')}
              </Button>
            </div>
          ) : pairPayload ? (
            <div className="ps-qr-layout">
              <QrCode value={pairPayload} size={160} label={t('live.pair.qr')} />
              <div className="stack gap-2 grow" style={{ minWidth: 200 }}>
                <span className="settings-hint">{t(isLanActive ? 'personalServer.pair.lanHint' : 'live.pair.instruction.client')}</span>
                <div className="ps-code-row">
                  <code className="ps-code-line">{pairPayload}</code>
                  <Button size="sm" variant="secondary" icon={Copy} onClick={() => void copyValue(pairPayload)}>
                    {t('live.pair.copy.link')}
                  </Button>
                </div>
                <div className="row gap-2 wrap">
                  <Button size="sm" variant="ghost" icon={Link2} onClick={() => void copyValue(pairDeepLink)}>
                    {t('devicesModal.add.copyDeepLink')}
                  </Button>
                  <Button size="sm" variant="ghost" icon={RefreshCw} disabled={pairBusy} onClick={() => void issuePairing(pairScope)}>
                    {t('devicesModal.add.regen')}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
              <span className="settings-hint">{t('live.pair.expired')}</span>
              <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => void issuePairing(pairScope)}>
                {t('devicesModal.add.regen')}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 5. Deeper Secondary Collapsible Section: Mode 3 Same-Wi-Fi LAN Direct (Issue #25 · Explicit Opt-In) */}
      <div className="settings-collapse" data-testid="ps-lan-advanced">
        <button
          type="button"
          className="settings-collapse-head"
          aria-expanded={lanOpen}
          data-testid="ps-lan-toggle-btn"
          onClick={() => {
            const next = !lanOpen
            setLanOpen(next)
            if (next && lanNics.length === 0) void refreshLanInterfaces()
          }}
        >
          <span className="settings-panel-icon" aria-hidden><Wifi size={16} /></span>
          <span className="grow stack gap-1">
            <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <b>{t('personalServer.lan.advancedTitle')}</b>
              <Pill tone={isLanActive ? 'warn' : undefined}>
                {t(isLanActive ? 'personalServer.lan.badgeActive' : 'personalServer.lan.badgeOptIn')}
              </Pill>
            </span>
            <span className="settings-hint">{t('personalServer.lan.advancedSub')}</span>
          </span>
          <ChevronDown size={16} aria-hidden className={cx('settings-chev', lanOpen && 'is-open')} />
        </button>

        {lanOpen && (
          <div className="settings-collapse-body stack gap-3" data-testid="ps-lan-body">
            <div className="ps-callout is-info">
              <Info size={14} aria-hidden />
              <span>{t('personalServer.lan.httpsBoundaryNote')}</span>
            </div>

            <div className="ps-lan-fields">
              <label className="agent-setup-field grow">
                <span className="field-label">{t('personalServer.lan.nicLabel')}</span>
                <div className="row gap-2">
                  <select
                    className="input grow"
                    value={lanIp}
                    disabled={isLanActive}
                    data-testid="ps-lan-nic-select"
                    onChange={(e) => setLanIp(e.target.value)}
                  >
                    {lanNics.length === 0 ? (
                      <option value="">{t('personalServer.lan.noNic')}</option>
                    ) : lanNics.map((nic) => (
                      <option key={nic.address} value={nic.address}>
                        {nic.name} — {nic.address}
                      </option>
                    ))}
                  </select>
                  <Button size="sm" variant="ghost" icon={RefreshCw} disabled={isLanActive} onClick={() => void refreshLanInterfaces()}>
                    {t('common.refresh')}
                  </Button>
                </div>
              </label>

              <label className="agent-setup-field" style={{ width: 136 }}>
                <span className="field-label">{t('personalServer.lan.portLabel')}</span>
                <input
                  className="input"
                  value={lanPort}
                  maxLength={5}
                  disabled={isLanActive}
                  data-testid="ps-lan-port-input"
                  onChange={(e) => setLanPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5))}
                />
              </label>
            </div>

            {!isLanActive ? (
              <>
                <label className="server-confirm-check" data-testid="ps-lan-confirm-label">
                  <input
                    type="checkbox"
                    checked={lanConfirmed}
                    data-testid="ps-lan-confirm-checkbox"
                    onChange={(e) => setLanConfirmed(e.target.checked)}
                  />
                  <span>{t('personalServer.lan.confirmText')}</span>
                </label>
                <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                  <span className="settings-hint">
                    {lanIp ? <code>http://{lanIp}:{lanPort || '47929'}</code> : t('personalServer.lan.noNic')}
                  </span>
                  <Button
                    variant="primary"
                    size="sm"
                    icon={Wifi}
                    disabled={!lanConfirmed || !lanIp || busyAction !== null}
                    data-testid="ps-lan-enable-btn"
                    onClick={() => void enableLan()}
                  >
                    {busyAction === 'enable-lan' ? t('first.busy') : t('personalServer.lan.enableBtn')}
                  </Button>
                </div>
              </>
            ) : (
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <span className="settings-hint">
                  {t('personalServer.lan.listeningAt')} <code>{status?.publicUrl}</code>
                </span>
                <Button size="sm" variant="danger" icon={Power} disabled={busyAction !== null} onClick={() => void disableAll()}>
                  {t('personalServer.lan.disableBtn')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 6. Hairline Power & Security Boundary Preferences (Settings v2 Scheme C) */}
      {!compact && (
        <div className="ps-hairline-list">
          <div className="ps-hairline-row">
            <div className="stack gap-1 grow">
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <strong style={{ fontSize: 13.5 }}>{t('personalServer.sleep.title')}</strong>
                {status?.preventSleepActive && <Pill tone="ok">{t('personalServer.sleep.activeTag')}</Pill>}
              </div>
              <span className="settings-hint">{t('personalServer.sleep.hint')}</span>
            </div>
            <Switch
              checked={Boolean(status?.preventSleep)}
              onChange={(v) => void updatePrefs({ preventSleep: v })}
              label={t('personalServer.sleep.title')}
            />
          </div>

          <div className="ps-hairline-row">
            <div className="stack gap-1 grow">
              <strong style={{ fontSize: 13.5 }}>{t('personalServer.autoRestore.title')}</strong>
              <span className="settings-hint">{t('personalServer.autoRestore.hint')}</span>
            </div>
            <Switch
              checked={status?.autoRestore !== false}
              onChange={(v) => void updatePrefs({ autoRestore: v })}
              label={t('personalServer.autoRestore.title')}
            />
          </div>

          <div className="ps-hairline-row">
            <div className="stack gap-1 grow">
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <Lock size={13} aria-hidden />
                <strong style={{ fontSize: 13.5 }}>{t('personalServer.security.title')}</strong>
              </div>
              <span className="settings-hint">{t('personalServer.security.hint', { port: gwPort })}</span>
            </div>
            <code className="ps-code-pill">{status?.allowedHost || `127.0.0.1:${gwPort}`}</code>
          </div>
        </div>
      )}
    </section>
  )
}
