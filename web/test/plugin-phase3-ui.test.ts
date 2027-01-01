/**
 * Phase 3 (0.2.0) Frontend Verification Suite:
 *  - `UiContributionRegistry`: `workspaceViewers`, `linkSchemes`, `replacesCoreTab: "changes"` &
 *    automatic graceful Core `Changes` fallback when `community.git-worktree` v1.0.0 is disabled/uninstalled
 *    or inside a `sensitive` session.
 *  - Bidirectional `Selection <-> Reveal` bus (Viewer -> Chat citation -> Viewer reveal) & `session.privacy === 'sensitive'` hard gate.
 *  - `ui.linkSchemes` XSS blocklist (`javascript:`, `data:`, `vbscript:`, `file:`, control-char smuggling) & safe `paper://` / `worktree://` dispatch.
 *  - `PDFDataRangeTransport` (`HEAD` probe, `206 Partial Content` windowed fetches, `200` slice fallback, `abort()`, Android `AnywherePdfRange` native delegation, `sensitive` privacy gate).
 *  - Sandboxed Webview `postMessage` bridge (`sandbox="allow-scripts allow-same-origin allow-forms"`, strict origin/token verification, `blob.readRange`, `chat.insertReference`, `sensitive` privacy gate).
 *  - `anywhere.inbox` & `anywhere.daily` disablement in `commandModel` while Kernel HITL "Needs You (N)" drawer remains permanent in `Shell.tsx`.
 */
import { describe, test, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const repoRoot = resolve(webRoot, '..')

type Bundle = {
  getUiContributionsSnapshot: typeof import('../src/kernel/uiRegistry.ts').getUiContributionsSnapshot
  registerWorkspaceViewer: typeof import('../src/kernel/uiRegistry.ts').registerWorkspaceViewer
  registerLinkScheme: typeof import('../src/kernel/uiRegistry.ts').registerLinkScheme
  resolveCoreTabReplacement: typeof import('../src/kernel/uiRegistry.ts').resolveCoreTabReplacement
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  isPluginEnabled: typeof import('../src/kernel/uiRegistry.ts').isPluginEnabled
  getWorkspaceViewerState: typeof import('../src/kernel/selectionRevealBus.ts').getWorkspaceViewerState
  emitViewerSelection: typeof import('../src/kernel/selectionRevealBus.ts').emitViewerSelection
  requestChatInsertRef: typeof import('../src/kernel/selectionRevealBus.ts').requestChatInsertRef
  subscribeChatInsertRef: typeof import('../src/kernel/selectionRevealBus.ts').subscribeChatInsertRef
  emitViewerReveal: typeof import('../src/kernel/selectionRevealBus.ts').emitViewerReveal
  subscribeViewerReveal: typeof import('../src/kernel/selectionRevealBus.ts').subscribeViewerReveal
  openWorkspaceViewer: typeof import('../src/kernel/selectionRevealBus.ts').openWorkspaceViewer
  closeWorkspaceViewer: typeof import('../src/kernel/selectionRevealBus.ts').closeWorkspaceViewer
  syncWorkspaceViewerSessionContext: typeof import('../src/kernel/selectionRevealBus.ts').syncWorkspaceViewerSessionContext
  resetSelectionRevealBusForTest: typeof import('../src/kernel/selectionRevealBus.ts').resetSelectionRevealBusForTest
  isSafeCustomLinkScheme: typeof import('../src/kernel/linkSchemes.ts').isSafeCustomLinkScheme
  isDangerousLinkUri: typeof import('../src/kernel/linkSchemes.ts').isDangerousLinkUri
  parseCustomPluginUri: typeof import('../src/kernel/linkSchemes.ts').parseCustomPluginUri
  dispatchPluginLinkClick: typeof import('../src/kernel/linkSchemes.ts').dispatchPluginLinkClick
  probePdfRangeSource: typeof import('../src/features/inspector/viewers/pdfRangeTransport.ts').probePdfRangeSource
  fetchPdfByteRange: typeof import('../src/features/inspector/viewers/pdfRangeTransport.ts').fetchPdfByteRange
  bindRangeTransportRequests: typeof import('../src/features/inspector/viewers/pdfRangeTransport.ts').bindRangeTransportRequests
  AA_PLUGIN_SANDBOX_ATTR_DESKTOP: typeof import('../src/features/plugins/webviewBridge.ts').AA_PLUGIN_SANDBOX_ATTR_DESKTOP
  AA_PLUGIN_SANDBOX_ATTR_OPAQUE: typeof import('../src/features/plugins/webviewBridge.ts').AA_PLUGIN_SANDBOX_ATTR_OPAQUE
  isValidWebviewBridgeOrigin: typeof import('../src/features/plugins/webviewBridge.ts').isValidWebviewBridgeOrigin
  isSafeRelativePluginPath: typeof import('../src/features/plugins/webviewBridge.ts').isSafeRelativePluginPath
  createWebviewBridgeController: typeof import('../src/features/plugins/webviewBridge.ts').createWebviewBridgeController
  injectOpaqueWebviewCsp: typeof import('../src/features/plugins/webviewBridge.ts').injectOpaqueWebviewCsp
  decideKernelConfirmation: typeof import('../src/lib/api/hitl.ts').decideKernelConfirmation
  convertTabTo: typeof import('../src/features/inspector/workspaceTabs.ts').convertTabTo
  buildCommandItems: typeof import('../src/features/command/commandModel.ts').buildCommandItems
  validateSduiViewSpecClient: typeof import('../src/features/plugins/sdui/validate.ts').validateSduiViewSpecClient
}

let B!: Bundle

async function loadBundle(): Promise<Bundle> {
  const out = await build({
    stdin: {
      contents: `
        export {
          getUiContributionsSnapshot,
          registerWorkspaceViewer,
          registerLinkScheme,
          resolveCoreTabReplacement,
          resetUiContributionsForTest,
          setPluginsUiState,
          isPluginEnabled,
        } from './src/kernel/uiRegistry.ts'
        export {
          getWorkspaceViewerState,
          emitViewerSelection,
          requestChatInsertRef,
          subscribeChatInsertRef,
          emitViewerReveal,
          subscribeViewerReveal,
          openWorkspaceViewer,
          closeWorkspaceViewer,
          syncWorkspaceViewerSessionContext,
          resetSelectionRevealBusForTest,
        } from './src/kernel/selectionRevealBus.ts'
        export {
          isSafeCustomLinkScheme,
          isDangerousLinkUri,
          parseCustomPluginUri,
          dispatchPluginLinkClick,
        } from './src/kernel/linkSchemes.ts'
        export {
          probePdfRangeSource,
          fetchPdfByteRange,
          bindRangeTransportRequests,
        } from './src/features/inspector/viewers/pdfRangeTransport.ts'
        export {
          AA_PLUGIN_SANDBOX_ATTR_DESKTOP,
          AA_PLUGIN_SANDBOX_ATTR_OPAQUE,
          isValidWebviewBridgeOrigin,
          isSafeRelativePluginPath,
          createWebviewBridgeController,
          injectOpaqueWebviewCsp,
        } from './src/features/plugins/webviewBridge.ts'
        export { decideKernelConfirmation } from './src/lib/api/hitl.ts'
        export { convertTabTo } from './src/features/inspector/workspaceTabs.ts'
        export { buildCommandItems } from './src/features/command/commandModel.ts'
        export { validateSduiViewSpecClient } from './src/features/plugins/sdui/validate.ts'
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    plugins: [
      {
        name: 'stub-ui',
        setup(buildApi) {
          buildApi.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'stub-css' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }))
          buildApi.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide-react', namespace: 'stub-lucide' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-lucide' }, () => ({
            contents: 'export default {}; export const X = () => null; export const ShieldAlert = () => null;',
            loader: 'js',
          }))
        },
      },
    ],
  })
  const js = out.outputFiles[0]!.text
  return (await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)) as Bundle
}

describe('Phase 3 Web UI: companion viewers, Selection<->Reveal, linkSchemes, PDF Range, replacesCoreTab & plugin gating', () => {
  before(async () => {
    B = await loadBundle()
  })

  beforeEach(() => {
    B.resetUiContributionsForTest()
    B.resetSelectionRevealBusForTest()
  })

  test('replacesCoreTab: "changes" replaces Core Changes when community.git-worktree is enabled and gracefully restores Core Changes on disable/sensitive', () => {
    const orcaManifest = JSON.parse(readFileSync(resolve(repoRoot, 'plugins/community-git-worktree/manifest.json'), 'utf8'))
    const tab = orcaManifest.contributes.ui.inspectorTabs[0]

    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports', 'anywhere.sources', 'anywhere.inbox', 'anywhere.daily', 'community.git-worktree'],
      disabledPluginIds: [],
      serverManifest: {
        enabledPluginIds: ['anywhere.reports', 'anywhere.sources', 'anywhere.inbox', 'anywhere.daily', 'community.git-worktree'],
        disabledPluginIds: [],
        settingsSections: [],
        inspectorTabs: [{
          pluginId: 'community.git-worktree',
          slug: 'gitwt',
          trustTier: 'community_local',
          ...tab,
        }],
        draftSessionOptions: [],
        homeWidgets: [],
      },
    })

    // Normal chat session -> community.git-worktree replaces Core Changes
    const active = B.resolveCoreTabReplacement('changes', { surface: 'chat', hasProject: true, sessionPrivacy: 'normal' })
    assert.ok(active)
    assert.equal(active.qualifiedId, 'community.git-worktree:worktree-pr')
    assert.equal(active.pluginId, 'community.git-worktree')

    // Sensitive session -> non-official plugin CANNOT replace Core Changes (falls back to Core!)
    const inSensitive = B.resolveCoreTabReplacement('changes', { surface: 'chat', hasProject: true, sessionPrivacy: 'sensitive' })
    assert.equal(inSensitive, null)

    // Disable / uninstall community.git-worktree -> returns null -> Core Changes automatically restored!
    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports', 'anywhere.sources', 'anywhere.inbox', 'anywhere.daily'],
      disabledPluginIds: ['community.git-worktree'],
      serverManifest: {
        enabledPluginIds: ['anywhere.reports', 'anywhere.sources', 'anywhere.inbox', 'anywhere.daily'],
        disabledPluginIds: ['community.git-worktree'],
        settingsSections: [],
        inspectorTabs: [{
          pluginId: 'community.git-worktree',
          slug: 'gitwt',
          trustTier: 'community_local',
          ...tab,
        }],
        draftSessionOptions: [],
        homeWidgets: [],
      },
    })
    const afterDisable = B.resolveCoreTabReplacement('changes', { surface: 'chat', hasProject: true, sessionPrivacy: 'normal' })
    assert.equal(afterDisable, null)
  })

  test('ui.linkSchemes routes paper:// and worktree:// to 1:1 Selection<->Reveal bus and blocks XSS schemes', () => {
    assert.equal(B.isSafeCustomLinkScheme('paper'), true)
    assert.equal(B.isSafeCustomLinkScheme('worktree'), true)
    for (const bad of ['javascript', 'data', 'vbscript', 'file', 'blob', 'about']) {
      assert.equal(B.isSafeCustomLinkScheme(bad), false)
    }
    assert.equal(B.isDangerousLinkUri('javascript:alert(1)'), true)
    assert.equal(B.isDangerousLinkUri('j\ta\nv\ra\tscript:alert(1)'), true)
    assert.equal(B.isDangerousLinkUri('data:text/html,<script>alert(1)</script>'), true)
    assert.equal(B.isDangerousLinkUri('vbscript:msgbox(1)'), true)
    assert.equal(B.isDangerousLinkUri('file:///etc/passwd'), true)

    const registered = [
      {
        pluginId: 'community.literature',
        slug: 'lit',
        trustTier: 'community_local' as const,
        scheme: 'paper',
        icon: 'file-text',
        onClick: { kind: 'open_viewer' as const, viewerId: 'paper-reader' },
      },
    ]

    const reveals: unknown[] = []
    const unsubReveal = B.subscribeViewerReveal((req) => reveals.push(req))
    try {
      // Safe paper:// deep link opens 1:1 companion & reveals page + rect
      const handled = B.dispatchPluginLinkClick(
        'paper://attention-is-all-you-need#p=3&rect=10,20,120,24',
        registered,
        { sessionId: 'ses_1', sessionPrivacy: 'normal' },
      )
      assert.equal(handled, true)
      assert.equal(reveals.length, 1)
      const st = B.getWorkspaceViewerState()
      assert.equal(st.open, true)
      assert.equal(st.splitRatio, 0.5)
      assert.equal(st.resourceId, 'attention-is-all-you-need')
      assert.equal(st.lastReveal?.locator?.page, 3)
      assert.deepEqual(st.lastReveal?.locator?.rect, { x: 10, y: 20, width: 120, height: 24 })

      // Sensitive session hard-blocks non-official link scheme reveal!
      let privacyBlocked = false
      const handledSensitive = B.dispatchPluginLinkClick(
        'paper://attention-is-all-you-need#p=5',
        registered,
        {
          sessionId: 'ses_sens',
          sessionPrivacy: 'sensitive',
          onPrivacyBlocked: () => { privacyBlocked = true },
        },
      )
      assert.equal(handledSensitive, true)
      assert.equal(privacyBlocked, true)
      assert.equal(reveals.length, 1, 'must NOT trigger reveal in sensitive session')

      // XSS link returns true (consumed/preventDefault) without triggering reveal
      assert.equal(B.dispatchPluginLinkClick('javascript:alert(1)', registered), true)
      assert.equal(B.dispatchPluginLinkClick('data:text/html,<svg onload=alert(1)>', registered), true)
      assert.equal(reveals.length, 1)
    } finally {
      unsubReveal()
    }
  })

  test('Selection <-> Reveal bidirectional bus inserts citations into Chat and enforces sensitive privacy gate', () => {
    const inserted: unknown[] = []
    const unsub = B.subscribeChatInsertRef((ref) => inserted.push(ref))
    try {
      const ok = B.requestChatInsertRef(
        {
          kind: 'paper',
          pluginId: 'community.literature',
          trustTier: 'community_local',
          scheme: 'paper',
          resourceId: 'attention-is-all-you-need',
          label: 'Attention Is All You Need p.3',
          quote: 'Scaled Dot-Product Attention',
          locator: { page: 3 },
          sessionId: 'ses_1',
        },
        { sessionPrivacy: 'normal' },
      )
      assert.equal(ok.ok, true)
      assert.equal(inserted.length, 1)

      // Blocked in sensitive session for community plugin
      const blocked = B.requestChatInsertRef(
        {
          kind: 'paper',
          pluginId: 'community.literature',
          trustTier: 'community_local',
          scheme: 'paper',
          resourceId: 'attention-is-all-you-need',
          label: 'Blocked',
          sessionId: 'ses_sens',
        },
        { sessionPrivacy: 'sensitive' },
      )
      assert.equal(blocked.ok, false)
      assert.equal(blocked.blockedByPrivacy, true)
      assert.equal(inserted.length, 1)

      // Allowed in sensitive session for official plugin
      const officialOk = B.requestChatInsertRef(
        {
          kind: 'doc',
          pluginId: 'anywhere.docs',
          trustTier: 'official',
          resourceId: 'doc_1',
          label: 'Official Doc',
          sessionId: 'ses_sens',
        },
        { sessionPrivacy: 'sensitive' },
      )
      assert.equal(officialOk.ok, true)
      assert.equal(inserted.length, 2)
    } finally {
      unsub()
    }
  })

  test('PDFDataRangeTransport probes HEAD, fetches 206 byte ranges on demand, supports abort() & blocks sensitive non-official blobs', async () => {
    const fullBytes = new Uint8Array(8192)
    for (let i = 0; i < fullBytes.length; i++) fullBytes[i] = i % 251
    const requests: Array<{ method: string; range: string | null }> = []

    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)
      const range = headers.get('range')
      requests.push({ method, range })
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'accept-ranges': 'bytes',
            'content-length': String(fullBytes.length),
            'content-type': 'application/pdf',
            etag: '"sha256-test"',
          },
        })
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '')
      assert.ok(m, `expected Range header, got ${range}`)
      const start = Number(m[1])
      const end = Math.min(fullBytes.length - 1, Number(m[2]))
      return new Response(fullBytes.slice(start, end + 1), {
        status: 206,
        headers: {
          'content-type': 'application/pdf',
          'content-range': `bytes ${start}-${end}/${fullBytes.length}`,
          'accept-ranges': 'bytes',
        },
      })
    }) as typeof fetch

    const src = {
      kind: 'plugin_blob' as const,
      pluginId: 'community.literature',
      blobId: 'blob_pdf_1',
      size: fullBytes.length,
      sessionId: 'ses_1',
      sessionPrivacy: 'normal' as const,
      isOfficial: false,
    }

    const probe = await B.probePdfRangeSource(src, { hubUrl: 'https://hub.example.com', token: 'tok', fetchImpl: mockFetch, useAndroidNative: false })
    assert.equal(probe.totalBytes, 8192)
    assert.equal(probe.acceptRanges, true)
    assert.equal(probe.etag, '"sha256-test"')

    const chunks: Array<{ begin: number; bytes: Uint8Array }> = []
    const transport = {
      length: fullBytes.length,
      requestDataRange() {},
      onDataRange(begin: number, chunk: Uint8Array) {
        chunks.push({ begin, bytes: chunk })
      },
      abort() {},
    }
    const bound = B.bindRangeTransportRequests(transport, src, {
      hubUrl: 'https://hub.example.com',
      token: 'tok',
      fetchImpl: mockFetch,
      useAndroidNative: false,
    })
    bound.requestDataRange(0, 512)
    bound.requestDataRange(4096, 4608)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(chunks.length, 2)
    assert.deepEqual(chunks[0]!.bytes, fullBytes.slice(0, 512))
    assert.deepEqual(chunks[1]!.bytes, fullBytes.slice(4096, 4608))
    bound.abort()
    assert.equal(bound.isAborted(), true)

    // Sensitive privacy hard block
    await assert.rejects(
      () => B.fetchPdfByteRange(
        { ...src, sessionPrivacy: 'sensitive', isOfficial: false },
        0,
        512,
        { hubUrl: 'https://hub.example.com', token: 'tok', fetchImpl: mockFetch, useAndroidNative: false },
      ),
      /E_FORBIDDEN/,
    )
  })

  test('Sandboxed Webview postMessage bridge validates origin + channelToken, enforces sandbox attributes & privacy gate', async () => {
    assert.equal(B.AA_PLUGIN_SANDBOX_ATTR_DESKTOP, 'allow-scripts allow-same-origin allow-forms')
    assert.equal(B.AA_PLUGIN_SANDBOX_ATTR_OPAQUE, 'allow-scripts allow-forms')
    assert.equal(B.isValidWebviewBridgeOrigin('aa-plugin://lit.0123456789abcdef.plugin.local', 'aa-plugin://lit.0123456789abcdef.plugin.local'), true)
    assert.equal(B.isValidWebviewBridgeOrigin('https://evil.test', 'aa-plugin://lit.0123456789abcdef.plugin.local'), false)

    const sent: unknown[] = []
    const fakeWin = {} as Window
    const origin = 'aa-plugin://lit.0123456789abcdef.plugin.local'
    const ctrl = B.createWebviewBridgeController({
      pluginId: 'community.literature',
      slug: 'lit',
      trustTier: 'community_local',
      expectedOrigin: origin,
      channelToken: 'tok_chan_1',
      sessionId: 'ses_1',
      sessionPrivacy: 'normal',
      getTargetWindow: () => fakeWin,
      postToTarget: (msg) => sent.push(msg),
    })

    // Wrong origin rejected
    assert.equal(await ctrl.handleMessage({ origin: 'https://evil.test', source: fakeWin, data: { channel: 'aa-plugin-bridge/1', token: 'tok_chan_1', type: 'ready' } }), false)
    // Wrong token rejected
    assert.equal(await ctrl.handleMessage({ origin, source: fakeWin, data: { channel: 'aa-plugin-bridge/1', token: 'wrong', type: 'ready' } }), false)
    // Valid chat.insertReference succeeds
    assert.equal(
      await ctrl.handleMessage({
        origin,
        source: fakeWin,
        data: {
          channel: 'aa-plugin-bridge/1',
          token: 'tok_chan_1',
          id: 'req_1',
          type: 'chat.insertReference',
          payload: { resourceId: 'p1', label: 'Paper 1 p.2', scheme: 'paper', quote: 'Quote', locator: { page: 2 } },
        },
      }),
      true,
    )
    assert.equal((sent[0] as { ok?: boolean })?.ok, true)

    // Sensitive session blocks bridge actions
    const sensSent: unknown[] = []
    const sensCtrl = B.createWebviewBridgeController({
      pluginId: 'community.literature',
      slug: 'lit',
      trustTier: 'community_local',
      expectedOrigin: origin,
      channelToken: 'tok_chan_2',
      sessionId: 'ses_sens',
      sessionPrivacy: 'sensitive',
      getTargetWindow: () => fakeWin,
      postToTarget: (msg) => sensSent.push(msg),
    })
    await sensCtrl.handleMessage({
      origin,
      source: fakeWin,
      data: {
        channel: 'aa-plugin-bridge/1',
        token: 'tok_chan_2',
        id: 'req_2',
        type: 'chat.insertReference',
        payload: { resourceId: 'p1', label: 'Blocked' },
      },
    })
    assert.equal((sensSent[0] as { ok?: boolean })?.ok, false)
    assert.match(String((sensSent[0] as { error?: string })?.error ?? ''), /E_FORBIDDEN/)
  })

  test('disabling anywhere.inbox & anywhere.daily hides their CommandPalette entries while Shell keeps permanent NeedsYouDrawer', () => {
    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports', 'anywhere.sources'],
      disabledPluginIds: ['anywhere.inbox', 'anywhere.daily'],
    })
    assert.equal(B.isPluginEnabled('anywhere.inbox'), false)
    assert.equal(B.isPluginEnabled('anywhere.daily'), false)

    const res = B.buildCommandItems({
      query: '',
      lang: 'en',
      t: (k) => k,
      live: true,
      docs: [],
      documentBodies: {},
      sessions: [],
      agents: [],
      todos: [],
      events: [],
      sources: [],
      resolvedTheme: 'light',
    })
    const ids = new Set(res.items.map((i) => i.id))
    assert.equal(ids.has('nav:inbox'), false)
    assert.equal(ids.has('nav:today'), false)
    assert.equal(ids.has('nav:calendar'), false)
    assert.equal(ids.has('action:sync-calendars'), false)
    assert.equal(ids.has('nav:chat'), true)

    // Permanent Kernel NeedsYouDrawer is mounted unconditionally in Shell.tsx
    const shellSrc = readFileSync(resolve(webRoot, 'src/shell/Shell.tsx'), 'utf8')
    assert.match(shellSrc, /<NeedsYouDrawer go=\{go\} \/>/)
    assert.match(shellSrc, /<NeedsYouDrawer go=\{go\} compact \/>/)

    // community.literature retired legacy Paper Companion viewer & citations tab in favor of left-sidebar workbench
    const litManifest = JSON.parse(readFileSync(resolve(repoRoot, 'plugins/community-literature/manifest.json'), 'utf8'))
    assert.equal(litManifest.contributes.ui.workspaceViewers?.length ?? 0, 0)
    assert.equal(litManifest.contributes.ui.inspectorTabs?.length ?? 0, 0)
    assert.deepEqual(litManifest.contributes.ui.linkSchemes?.[0]?.onClick, {
      kind: 'navigate',
      routeTemplate: '#/p/lit/library/:id',
    })

    // Navigating via paper:// forwards page query param cleanly into the Literature sidebar workbench
    const navigated: string[] = []
    const routed = B.dispatchPluginLinkClick(
      'paper://chord-2025#p=2',
      [{
        pluginId: 'community.literature',
        slug: 'lit',
        trustTier: 'community_local',
        scheme: 'paper',
        icon: 'file-text',
        onClick: { kind: 'navigate', routeTemplate: '#/p/lit/library/:id' },
      }],
      { sessionId: 'ses_1', sessionPrivacy: 'normal', onNavigate: (route) => navigated.push(route) },
    )
    assert.equal(routed, true)
    assert.deepEqual(navigated, ['#/p/lit/library/chord-2025?page=2'])
  })

  test('Red-Team regressions: mixed-encoding path traversal, fail-closed bridge + MessageChannel port, opaque CSP, HITL wire action, cross-origin Bearer strip & workspaceContains', async () => {
    // 1) Mixed-encoding path traversal & query smuggling rejected by isSafeRelativePluginPath
    for (const bad of ['.%2e/secrets', '%2e./secrets', '%252e%252e/x', 'papers/1?sessionId=x', 'papers/1#frag', 'a\\b', '/abs']) {
      assert.equal(B.isSafeRelativePluginPath(bad), false, `expected unsafe path: ${bad}`)
    }
    assert.equal(B.isSafeRelativePluginPath('papers/attention-is-all-you-need'), true)

    // 2) Fail-closed when getTargetWindow() returns null (never accept spoofed messages before mount)
    const unmountedCtrl = B.createWebviewBridgeController({
      pluginId: 'community.literature',
      slug: 'lit',
      trustTier: 'community_local',
      expectedOrigin: 'aa-plugin://lit.0123456789abcdef.plugin.local',
      channelToken: 'tok_unmounted_123456',
      getTargetWindow: () => null,
    })
    assert.equal(
      await unmountedCtrl.handleMessage({
        origin: 'aa-plugin://lit.0123456789abcdef.plugin.local',
        source: {},
        data: { channel: 'aa-plugin-bridge/1', token: 'tok_unmounted_123456', type: 'ready' },
      }),
      false,
    )

    // 3) Opaque srcDoc frame NEVER broadcasts response over `*` without a private MessagePort,
    //    and communicates cleanly over a transferred MessageChannel port!
    const starBroadcasts: unknown[] = []
    const fakeWin = { postMessage: (msg: unknown, targetOrigin: string) => starBroadcasts.push({ msg, targetOrigin }) } as unknown as Window
    const opaqueCtrl = B.createWebviewBridgeController({
      pluginId: 'community.literature',
      slug: 'lit',
      trustTier: 'community_local',
      expectedOrigin: 'null',
      channelToken: 'tok_opaque_12345678',
      sessionId: 'ses_1',
      sessionPrivacy: 'normal',
      getTargetWindow: () => fakeWin,
    })
    await opaqueCtrl.handleMessage({
      origin: 'null',
      source: fakeWin,
      data: {
        channel: 'aa-plugin-bridge/1',
        token: 'tok_opaque_12345678',
        id: 'req_star',
        type: 'chat.insertReference',
        payload: { resourceId: 'p1', label: 'Paper', scheme: 'paper' },
      },
    })
    assert.equal(starBroadcasts.length, 0, 'opaque srcDoc MUST NOT broadcast bridge responses to targetOrigin "*"')

    const ch = new MessageChannel()
    const portResponses: unknown[] = []
    ch.port2.onmessage = (ev) => portResponses.push(ev.data)
    opaqueCtrl.attachPort(ch.port1)
    ch.port2.postMessage({
      channel: 'aa-plugin-bridge/1',
      token: 'tok_opaque_12345678',
      id: 'req_port',
      type: 'chat.insertReference',
      payload: { resourceId: 'p1', label: 'Safe [Label](evil)', scheme: 'paper' },
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(portResponses.length, 1)
    assert.equal((portResponses[0] as { ok?: boolean })?.ok, true)
    opaqueCtrl.detachPort()
    ch.port2.close()

    // 4) injectOpaqueWebviewCsp strips attacker meta/base tags and enforces connect-src 'none'
    const hardened = B.injectOpaqueWebviewCsp('<html><head><base href="https://evil.test/"><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>hi</body></html>')
    assert.doesNotMatch(hardened, /<base\b/i)
    assert.doesNotMatch(hardened, /default-src \*/)
    assert.match(hardened, /connect-src 'none'/)

    // 5) Static audit of flagship webview HTMLs: strict parent source + MessagePort + no sessionId overwrite
    const diffHtml = readFileSync(resolve(repoRoot, 'plugins/community-git-worktree/web-dist/worktree-diff.html'), 'utf8')
    const paperHtml = readFileSync(resolve(repoRoot, 'plugins/community-literature/web-dist/paper-reader.html'), 'utf8')
    for (const html of [diffHtml, paperHtml]) {
      assert.match(html, /ev\.source !== window\.parent/)
      assert.match(html, /bridgePort/)
      assert.doesNotMatch(html, /postMessage\([^)]*,\s*['"]\*['"]\)/)
    }
    assert.doesNotMatch(diffHtml, /sessionId\s*=\s*String\(msg\.payload\.resourceId\)/)

    // 6) decideKernelConfirmation sends wire action:'reject' & reason (never action:'deny' / note)
    const calls: Array<{ path: string; body: unknown }> = []
    await B.decideKernelConfirmation('cf_1', 'deny', 'not authorized', {
      post: async <T>(path: string, body?: unknown) => {
        calls.push({ path, body })
        return { ok: true } as T
      },
    })
    assert.deepEqual(calls[0]?.body, { action: 'reject', reason: 'not authorized' })

    // 7) selectionRevealBus fails closed when pluginId is omitted in sensitive session & clears on session switch
    const omittedRes = B.requestChatInsertRef(
      { kind: 'paper', resourceId: 'p1', label: 'No pluginId' },
      { sessionPrivacy: 'sensitive' },
    )
    assert.equal(omittedRes.ok, false)
    assert.equal(omittedRes.blockedByPrivacy, true)
    B.openWorkspaceViewer({
      pluginId: 'community.literature',
      viewerId: 'paper-reader',
      trustTier: 'community_local',
      sessionId: 'ses_a',
      resourceId: 'p1',
      sessionPrivacy: 'normal',
    })
    assert.equal(B.getWorkspaceViewerState().open, true)
    B.syncWorkspaceViewerSessionContext('ses_b', 'sensitive')
    assert.equal(B.getWorkspaceViewerState().open, false)
    assert.equal(B.getWorkspaceViewerState().resourceId, null)

    // 8) pdfRangeTransport strips Hub Bearer token on cross-origin URLs & passes redirect:'error'
    let seenAuth: string | null = 'unset'
    let seenRedirect: RequestRedirect | undefined
    await B.probePdfRangeSource(
      { kind: 'url', url: 'https://third-party.example.org/file.pdf', size: 100 },
      {
        hubUrl: 'https://hub.example.com',
        token: 'SECRET_HUB_TOKEN',
        useAndroidNative: false,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          seenAuth = new Headers(init?.headers).get('authorization')
          seenRedirect = init?.redirect
          return new Response(null, { status: 200, headers: { 'content-length': '100', 'accept-ranges': 'bytes' } })
        }) as typeof fetch,
      },
    )
    assert.equal(seenAuth, null, 'MUST NOT leak Hub Authorization Bearer token to cross-origin URLs')
    assert.equal(seenRedirect, 'error')

    // 9) Reserved & dangerous link schemes blocked
    for (const s of ['doc', 'worker', 'session', 'todo', 'event', 'inbox', 'smb', 'ms-msdt', 'vscode']) {
      assert.equal(B.isSafeCustomLinkScheme(s), false, `expected scheme blocked: ${s}`)
    }
    assert.equal(B.isDangerousLinkUri('aa-plugin://lit.abc.plugin.local/x'), true)
    assert.equal(B.isDangerousLinkUri('anywhereai://pair?code=1'), true)

    // 10) replacesCoreTab respects workspaceContains:['.git'] and WorkspaceTab persists replacesCoreTab
    const orcaManifest = JSON.parse(readFileSync(resolve(repoRoot, 'plugins/community-git-worktree/manifest.json'), 'utf8'))
    const tab = orcaManifest.contributes.ui.inspectorTabs[0]
    B.setPluginsUiState({
      enabledPluginIds: ['community.git-worktree'],
      disabledPluginIds: [],
      serverManifest: {
        enabledPluginIds: ['community.git-worktree'],
        disabledPluginIds: [],
        settingsSections: [],
        inspectorTabs: [{ pluginId: 'community.git-worktree', slug: 'gitwt', trustTier: 'community_local', ...tab }],
        draftSessionOptions: [],
        homeWidgets: [],
      },
    })
    assert.equal(
      B.resolveCoreTabReplacement('changes', { surface: 'chat', hasProject: true, workspaceHints: [] }),
      null,
      'non-Git workspace must keep Core Changes tab',
    )
    assert.ok(
      B.resolveCoreTabReplacement('changes', { surface: 'chat', hasProject: true, workspaceHints: ['.git'] }),
      'Git workspace replaces Core Changes tab',
    )
    const conv = B.convertTabTo(
      { tabs: [{ id: 'wt_1', kind: 'launcher' }], activeId: 'wt_1', seq: 1, browserSeq: 0 },
      'wt_1',
      'ses_1',
      { kind: 'plugin', pluginTabId: 'community.git-worktree:worktree-pr', replacesCoreTab: 'changes' },
    )
    assert.equal(conv.state.tabs[0]?.replacesCoreTab, 'changes')
  })
})
