// Dev only: `?aa-demo` skips first-run onboarding so a phone simulator / device can open the demo data directly.
// `VITE_AA_DEMO=force` (simulator builds of the native shell, which cannot pass a query) skips it without the query.
// Imported first by main.tsx (ES imports are hoisted; prefs are read at module load).
if (import.meta.env.VITE_AA_DEMO === 'force' || ((import.meta.env.DEV || import.meta.env.VITE_AA_DEMO === '1') && new URLSearchParams(location.search).has('aa-demo'))) {
  try {
    const cur = JSON.parse(localStorage.getItem('aa.settings.v1') ?? '{}')
    localStorage.setItem('aa.settings.v1', JSON.stringify({ ...cur, onboardingDone: true, guideDone: true, packApplied: true, lang: cur.lang ?? 'zh' }))
    if (!localStorage.getItem('aa.lang')) localStorage.setItem('aa.lang', 'zh')
  } catch { /* private mode */ }
}
export {}

// Dev only: surface runtime errors on screen (no devtools in a phone simulator).
if ((import.meta.env.DEV || import.meta.env.VITE_AA_DEMO === '1') && new URLSearchParams(location.search).has('aa-demo')) {
  const show = (msg: string) => { const d = document.createElement('pre'); d.style.cssText = 'position:fixed;inset:auto 0 0 0;z-index:99999;max-height:40vh;overflow:auto;margin:0;padding:8px;background:#300;color:#fff;font:11px/1.4 ui-monospace,monospace;white-space:pre-wrap'; d.textContent = msg; document.documentElement.appendChild(d) }
  window.addEventListener('error', (e) => show('error: ' + (e.error?.stack ?? e.message)))
  window.addEventListener('unhandledrejection', (e) => show('rejection: ' + String((e.reason as Error)?.stack ?? e.reason)))
}

// Dev only: `?aa-setup-demo` mounts an in-browser mock of Electron's `window.aaSetup` so the desktop
// onboarding flow and resizable SetupAgentModal (progress bar + stop/interrupt) can be previewed in any browser.
if (import.meta.env.DEV && new URLSearchParams(location.search).has('aa-setup-demo')) {
  try {
    const cur = JSON.parse(localStorage.getItem('aa.settings.v1') ?? '{}')
    localStorage.setItem('aa.settings.v1', JSON.stringify({ ...cur, onboardingDone: false, packApplied: false }))
    localStorage.removeItem('aa.hub.v1')
    if (!localStorage.getItem('aa.lang')) localStorage.setItem('aa.lang', 'zh')
  } catch { /* ignore */ }

  const w = window as unknown as Record<string, unknown>
  if (!w.aaSetup) {
    type DemoEvt = Record<string, unknown>
    const listeners = new Set<(e: DemoEvt) => void>()
    let timers: number[] = []
    const clearTimers = () => { timers.forEach((id) => window.clearTimeout(id)); timers = [] }
    const emit = (evt: DemoEvt) => { listeners.forEach((cb) => cb(evt)) }
    const later = (ms: number, fn: () => void) => { timers.push(window.setTimeout(fn, ms)) }

    w.aaSetup = {
      status: async () => ({
        ok: true,
        value: {
          model: { protocol: 'openai', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', configured: true },
          sshHosts: [{ alias: 'prod-vps', hostName: '203.0.113.10', user: 'root', port: 22, identityFile: '~/.ssh/id_ed25519', source: 'config' }],
          sshKeys: ['~/.ssh/id_ed25519'],
        },
      }),
      scanAgents: async () => ({
        ok: true,
        value: [
          { id: 'claude', name: 'Claude Code', installed: true, version: '2.1.0', path: '/usr/local/bin/claude', readiness: 'ready' },
          { id: 'codex', name: 'Codex CLI', installed: true, version: '0.45.0', path: '/usr/local/bin/codex', readiness: 'ready' },
        ],
      }),
      enableAgents: async () => ({ ok: true, value: {} }),
      startLocal: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:8787', token: 'demo-token' }, deviceId: 'dev_local' } }),
      disconnect: async () => ({ ok: true, value: { disconnected: true } }),
      joinRemote: async (input: { url: string }) => ({ ok: true, value: { hub: { url: input.url || 'https://203.0.113.10', token: 'demo-token' }, deviceId: 'dev_demo' } }),
      connectRemote: async (input: { url: string }) => ({ ok: true, value: { hub: { url: input.url || 'https://203.0.113.10', token: 'demo-token' }, deviceId: 'dev_demo' } }),
      syncModelToServer: async () => ({ ok: true, value: { synced: true } }),
      onProvisionProgress: () => () => {},
      onBootstrapEvent: (cb: (e: DemoEvt) => void) => {
        listeners.add(cb)
        return () => { listeners.delete(cb) }
      },
      bootstrapStart: async (input: { mode?: string; engine?: string }) => {
        clearTimers()
        const sessionId = 'bs_demo'
        later(60, () => {
          emit({ sessionId, type: 'tool_start', tool: 'scan_local_env' })
          emit({ sessionId, type: 'tool_done', tool: 'scan_local_env', ok: true })
          emit({
            sessionId,
            type: 'assistant_message',
            text: '已扫描到本机 SSH 主机 `prod-vps`（`root@203.0.113.10`）。官方一键脚本拉包返回 404，我已自动改用本机 `gh` 拉取离线包并上传安装，同时实时更新下方进度条。',
          })
          emit({
            sessionId,
            type: 'tool_start',
            tool: 'upload_file_to_server',
            detail: 'anywhereai-server-linux-x64.tar.gz → prod-vps:/tmp/',
          })
          emit({
            sessionId,
            type: 'progress',
            phase: 'install',
            step: 3,
            totalSteps: 5,
            percent: 65,
            status: 'running',
            label: '正在上传离线安装包并在服务器部署（替代路径）…',
            logLine: 'scp anywhereai-server-linux-x64.tar.gz → prod-vps:/tmp/',
          })
        })
        return { ok: true, value: { sessionId, mode: input?.mode || 'install-remote', engine: input?.engine || 'api' } }
      },
      bootstrapStop: async ({ sessionId }: { sessionId: string }) => {
        clearTimers()
        emit({ sessionId, type: 'tool_done', tool: 'upload_file_to_server', ok: false, aborted: true, error: 'E_ABORTED' })
        emit({ sessionId, type: 'progress', phase: 'install', step: 3, totalSteps: 5, percent: 65, status: 'paused', messageKey: 'setupAgent.progressInterrupted' })
        emit({ sessionId, type: 'aborted' })
        emit({ sessionId, type: 'thinking', active: false })
        return { ok: true, value: { ok: true, stopped: true } }
      },
      bootstrapSend: async ({ sessionId, text }: { sessionId: string; text: string }) => {
        clearTimers()
        emit({ sessionId, type: 'thinking', active: true })
        later(120, () => {
          emit({ sessionId, type: 'tool_start', tool: 'run_ssh_command', detail: 'prod-vps: bash /tmp/install-server.sh --bundle /tmp/anywhereai-server-linux-x64.tar.gz' })
          emit({
            sessionId,
            type: 'progress',
            phase: 'verify',
            step: 5,
            totalSteps: 5,
            percent: 90,
            status: 'running',
            label: '正在校验服务端连通性…',
            resetLogs: true,
            logLine: 'anywhereai-core active · GET https://203.0.113.10/healthz -> 200 OK',
          })
        })
        later(320, () => {
          emit({ sessionId, type: 'tool_done', tool: 'run_ssh_command', ok: true, summary: 'prod-vps (exit 0)' })
          emit({ sessionId, type: 'progress', phase: 'done', step: 5, totalSteps: 5, percent: 100, status: 'done', label: '服务器离线安装完成并已自动接入' })
          emit({ sessionId, type: 'assistant_message', text: `已按你的指示（${text}）完成离线安装并自动接入本机，手机直接扫码即可同步！` })
          emit({
            sessionId,
            type: 'connected_card',
            mode: 'remote',
            url: 'https://203.0.113.10',
            hub: { url: 'https://203.0.113.10', token: 'demo-token' },
            clientCode: 'MOB1-DEMO',
            chiefSynced: true,
          })
          emit({ sessionId, type: 'thinking', active: false })
        })
        return { ok: true, value: { ok: true } }
      },
      bootstrapClose: async () => {
        clearTimers()
        return { ok: true, value: { ok: true } }
      },
    }

    const realFetch = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (urlStr.startsWith('https://203.0.113.10/') || urlStr.startsWith('http://127.0.0.1:8787/')) {
        const json = (obj: unknown) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })
        if (urlStr.endsWith('/healthz')) return json({ ok: true })
        if (urlStr.includes('/api/v1/devices')) return json({ devices: [{ id: 'dev_1' }] })
        if (urlStr.includes('/api/v1/docs/approvals')) return json({ token: 'demo-approval', expiresAt: Date.now() + 60_000 })
        if (urlStr.includes('/api/v1/docs')) return json({ docs: [], nextCursor: null })
        if (urlStr.includes('/api/v1/daily-digest')) return json({ enabled: true, localTime: '22:30', timezone: 'Asia/Shanghai' })
        return json({ ok: true })
      }
      return realFetch(input, init)
    }
  }
}
