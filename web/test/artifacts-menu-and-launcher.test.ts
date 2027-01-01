/**
 * Unit & regression tests for:
 *  1. File artifact right-click context menu (Copy absolute path first, Open, Open in new tab, OS-adaptive Reveal with cross-device fail-closed).
 *  2. Right-sidebar workspace tab context menu & tab operations (closeOtherWorkspaceTabs, forceNewTab).
 *  3. Right-sidebar New Tab (Launcher) full session output artifacts aggregator (`deriveSessionArtifacts`) with metadata, dedupe, turn tracking, and empty state.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import zhWorkbench from '../src/i18n/zh/workbench.ts'
import enWorkbench from '../src/i18n/en/workbench.ts'
import {
  extractMarkdownFileRefs,
  createChatFileMentions,
  parseFileHrefFallback,
  parseFileUri,
  parseInlineCodeFileToken,
  resolveChatFilePath,
} from '../src/features/chat/fileLinks.ts'
import {
  buildArtifactMenuDescriptors,
  buildWorkspaceTabMenuDescriptors,
} from '../src/features/inspector/fileContextMenuModel.ts'
import {
  addLauncherTab,
  closeOtherWorkspaceTabs,
  createInitialWorkspaceTabs,
  currentFileEntry,
  openBrowserWorkspaceTab,
  openFileWorkspaceTab,
} from '../src/features/inspector/workspaceTabs.ts'
import { evaluateRevealCapability, resolveRevealTargetPath } from '../src/lib/fileRevealModel.ts'

const hereDir = dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = resolve(hereDir, '..')

async function loadBundledTs<T = Record<string, unknown>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(hereDir, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

describe('Artifact & Workspace Tab context menu models', () => {
  it('places Copy absolute path first in artifact menus and respects cross-device fail-closed reveal', () => {
    const localCap = evaluateRevealCapability({
      runtime: 'electron',
      hasElectronBridge: true,
      electronPlatform: 'darwin',
      liveConnected: true,
      localDeviceId: 'dev_local',
      targetDeviceId: 'dev_local',
      targetDevice: { id: 'dev_local', platform: 'macos', state: 'online', capabilities: ['file.reveal.v1'] },
    })
    const localMenu = buildArtifactMenuDescriptors({
      hasAbsolutePath: true,
      canOpen: true,
      canOpenNewTab: true,
      revealLabelKey: localCap.labelKey,
      revealHint: zhWorkbench[localCap.labelKey],
      canRevealNative: localCap.canRevealNative,
    })
    assert.deepEqual(localMenu.map((m) => m.id), ['copy-path', 'open', 'open-newtab', 'reveal'])
    assert.equal(localMenu[0]?.labelKey, 'wb.reveal.copyAbsolutePath')
    assert.equal(zhWorkbench[localMenu[0]!.labelKey as keyof typeof zhWorkbench], '复制文件绝对路径')
    assert.equal(enWorkbench[localMenu[0]!.labelKey as keyof typeof enWorkbench], 'Copy absolute path')
    assert.equal(localMenu[3]?.disabled, false)
    assert.equal(localMenu[3]?.separatorBefore, true)

    // Remote Windows device viewed from macOS Electron -> Reveal is disabled with Windows label & never calls local Finder
    const remoteCap = evaluateRevealCapability({
      runtime: 'electron',
      hasElectronBridge: true,
      electronPlatform: 'darwin',
      liveConnected: true,
      localDeviceId: 'dev_local',
      targetDeviceId: 'dev_win',
      targetDevice: { id: 'dev_win', platform: 'windows', state: 'online', capabilities: ['file.reveal.v1'] },
    })
    const remoteMenu = buildArtifactMenuDescriptors({
      hasAbsolutePath: true,
      canOpen: true,
      canOpenNewTab: true,
      revealLabelKey: remoteCap.labelKey,
      revealHint: zhWorkbench['wb.reveal.remoteHint'],
      canRevealNative: remoteCap.canRevealNative,
    })
    assert.equal(remoteMenu[0]?.id, 'copy-path')
    assert.equal(remoteMenu[3]?.id, 'reveal')
    assert.equal(remoteMenu[3]?.labelKey, 'wb.reveal.windows')
    assert.equal(remoteMenu[3]?.disabled, true)

    // Hub-hosted attachment without device path omits copy-path and reveal
    const attOnlyMenu = buildArtifactMenuDescriptors({
      hasAbsolutePath: false,
      canOpen: true,
      canOpenNewTab: true,
      revealLabelKey: 'wb.reveal.macos',
      revealHint: zhWorkbench['wb.reveal.remoteHint'],
      canRevealNative: false,
    })
    assert.deepEqual(attOnlyMenu.map((m) => m.id), ['open', 'open-newtab'])
  })

  it('builds right-sidebar tab context menu for file tabs, hub tabs, browser tabs, and single-tab state', () => {
    let st = createInitialWorkspaceTabs({ sessionId: 'ses_tab_menu' })
    st = openFileWorkspaceTab(st, { fileKey: '/repo/report.md', path: '/repo/report.md' }).state
    st = openBrowserWorkspaceTab(st, 'ses_tab_menu', 'https://example.com/docs').state

    const fileTab = st.tabs[1]!
    const fileMenu = buildWorkspaceTabMenuDescriptors({
      tab: fileTab,
      totalTabs: st.tabs.length,
      hasConcreteWorkspaceCwd: true,
      canCopyPath: true,
      revealLabelKey: 'wb.reveal.macos',
      revealHint: '在访达中查看',
      canRevealNative: true,
    })
    assert.deepEqual(
      fileMenu.map((m) => m.id),
      ['copy-path', 'reveal', 'open-newtab', 'close-tab', 'close-others'],
    )
    assert.equal(fileMenu.find((m) => m.id === 'close-others')?.disabled, false)

    // Browser tab exposes copy-url + open-external + close actions
    const browserTab = st.tabs[2]!
    const browserMenu = buildWorkspaceTabMenuDescriptors({
      tab: browserTab,
      totalTabs: st.tabs.length,
      revealLabelKey: 'wb.reveal.macos',
      revealHint: '在访达中查看',
      canRevealNative: true,
    })
    assert.deepEqual(
      browserMenu.map((m) => m.id),
      ['copy-url', 'open-external', 'close-tab', 'close-others'],
    )

    // Single tab disables close-others
    const soloMenu = buildWorkspaceTabMenuDescriptors({
      tab: st.tabs[0]!,
      totalTabs: 1,
      hasConcreteWorkspaceCwd: true,
      revealLabelKey: 'wb.reveal.linux',
      revealHint: '在文件管理器中查看',
      canRevealNative: false,
    })
    assert.deepEqual(soloMenu.map((m) => m.id), ['copy-path', 'reveal', 'close-tab', 'close-others'])
    assert.equal(soloMenu.find((m) => m.id === 'reveal')?.disabled, true)
    assert.equal(soloMenu.find((m) => m.id === 'close-others')?.disabled, true)
  })

  it('supports closeOtherWorkspaceTabs and forceNewTab even when file is already open or launcher is active', () => {
    let st = createInitialWorkspaceTabs({ sessionId: 'ses_ops' })
    st = openFileWorkspaceTab(st, { fileKey: '/repo/a.ts', path: '/repo/a.ts' }).state
    st = openFileWorkspaceTab(st, { fileKey: '/repo/b.ts', path: '/repo/b.ts' }).state
    assert.equal(st.tabs.length, 3)

    // forceNewTab duplicates an already-open file into a brand new tab instead of reusing existing
    const dup = openFileWorkspaceTab(st, { fileKey: '/repo/a.ts', path: '/repo/a.ts' }, { forceNewTab: true })
    st = dup.state
    assert.equal(st.tabs.length, 4)
    assert.equal(st.activeId, st.tabs[3]!.id)
    assert.deepEqual(currentFileEntry(st.tabs[3]!), { view: 'file', fileKey: '/repo/a.ts', path: '/repo/a.ts' })

    // forceNewTab while on Launcher keeps the Launcher tab intact and spawns a fresh file tab
    st = addLauncherTab(st).state
    assert.equal(st.tabs[4]?.kind, 'launcher')
    st = openFileWorkspaceTab(st, { fileKey: '/repo/c.md', path: '/repo/c.md' }, { forceNewTab: true }).state
    assert.equal(st.tabs.length, 6)
    assert.equal(st.tabs[4]?.kind, 'launcher')
    assert.equal(st.tabs[5]?.kind, 'files')

    // closeOtherWorkspaceTabs keeps only the chosen tab and activates it
    const keepId = st.tabs[2]!.id
    st = closeOtherWorkspaceTabs(st, keepId)
    assert.equal(st.tabs.length, 1)
    assert.equal(st.activeId, keepId)
    // Idempotent when already 1 tab
    assert.strictEqual(closeOtherWorkspaceTabs(st, keepId), st)
  })
})

describe('Markdown file refs extraction & inline-code right-click contextMenuProps', () => {
  it('extracts file links, file:// URIs, and inline-code file paths while ignoring fenced code & URLs', () => {
    const md = [
      '生成的报告见 [summary.md](/Users/alice/repo/docs/summary.md) 和 <file:///Users/alice/repo/out/chart.png#L1>。',
      '同时修改了 `src/app.ts` 与 `output/metrics.csv`，跳过普通网址 https://example.com/a.md 和文档 [[notes/plan]]。',
      '```ts',
      'const ignored = "/tmp/inside_code_fence.ts"',
      '```',
    ].join('\n')

    const refs = extractMarkdownFileRefs(md, ['/Users/alice/repo/src/app.ts'])
    assert.deepEqual(
      refs.map((r) => r.path),
      [
        '/Users/alice/repo/docs/summary.md',
        '/Users/alice/repo/out/chart.png',
        'src/app.ts',
        'output/metrics.csv',
      ],
    )

    // Inline-code mentions attach contextMenuProps resolving to absolute path
    const captured: Array<{ path: string; line?: number }> = []
    const mentions = createChatFileMentions({
      cwd: '/Users/alice/repo',
      knownPaths: ['/Users/alice/repo/src/app.ts'],
      onOpenFile: () => {},
      onContextMenuFile: (req) => { captured.push(req) },
    })
    const resolved = mentions.resolve('src/app.ts:42')
    assert.ok(resolved)
    assert.equal(resolved.label, '/Users/alice/repo/src/app.ts')
    assert.ok(resolved.contextMenuProps?.onContextMenu)
    let prevented = false
    let stopped = false
    resolved.contextMenuProps!.onContextMenu!({
      preventDefault: () => { prevented = true },
      stopPropagation: () => { stopped = true },
    } as never)
    assert.equal(prevented, true)
    assert.equal(stopped, true)
    assert.deepEqual(captured, [{ path: '/Users/alice/repo/src/app.ts', line: 42 }])

    // Protocol-relative web URLs and UNC/device-namespace paths must NEVER be misclassified as local file artifacts or collapsed into `/host/share`
    assert.equal(parseFileHrefFallback('//cdn.example.com/bundle.js'), undefined)
    assert.equal(parseFileHrefFallback('\\\\evil-host\\share\\leak.txt'), undefined)
    assert.equal(parseFileUri('file:////evil-host/share/leak.txt'), undefined)
    assert.equal(parseInlineCodeFileToken('//cdn.example.com/bundle.js'), undefined)
    assert.equal(parseInlineCodeFileToken('\\\\evil-host\\share\\leak.txt'), undefined)
    assert.equal(resolveChatFilePath('//evil-host/share/leak.txt', { cwd: '/Users/alice/repo' }).path, '//evil-host/share/leak.txt')
    assert.equal(resolveChatFilePath('\\\\evil-host\\share\\leak.txt', { cwd: '/Users/alice/repo' }).path, '\\\\evil-host\\share\\leak.txt')
    assert.deepEqual(
      extractMarkdownFileRefs('忽略 [cdn](//cdn.example.com/app.js)、`\\\\evil-host\\share\\leak.txt` 与 <file:////evil-host/share/leak.txt>。'),
      [],
    )
  })
})

describe('deriveSessionArtifacts for Right-Sidebar New Tab (Launcher)', () => {
  it('aggregates delivered, created, modified, write-tool, and assistant-cited artifacts with metadata while excluding plain Read tools', async () => {
    const { deriveSessionArtifacts, formatArtifactKindLabel } = await loadBundledTs<
      typeof import('../src/features/inspector/sessionArtifacts.ts')
    >('../src/features/inspector/sessionArtifacts.ts')
    const cwd = '/Users/alice/repo'
    const events: import('../src/lib/agentEvents.ts').AgentEvent[] = [
      { t: 'turn.start', turn: 1, at: 1_700_000_001_000 },
      // Plain read should NOT pollute output artifacts
      { t: 'tool.start', callId: 'c_read', name: 'Read', kind: 'read', input: { path: '/Users/alice/repo/package.json' }, at: 1_700_000_001_100 },
      { t: 'tool.update', callId: 'c_read', status: 'done', output: '{}', at: 1_700_000_001_200 },
      // Edit tool creates diff
      { t: 'tool.start', callId: 'c_edit', name: 'Edit', kind: 'edit', input: { path: 'src/app.ts' }, at: 1_700_000_002_000 },
      { t: 'tool.update', callId: 'c_edit', status: 'done', diff: [{ path: 'src/app.ts', oldText: 'a\n', newText: 'a\nb\nc\n' }], at: 1_700_000_002_500 },
      // Assistant reply cites a generated PNG chart
      { t: 'text.delta', id: 'm1', text: '已生成分析图表 [loss.png](/Users/alice/repo/out/loss.png) 并更新了 `src/app.ts`。', at: 1_700_000_003_000 },
      { t: 'text.end', id: 'm1', at: 1_700_000_003_100 },
      { t: 'turn.end', turn: 1, reason: 'done', at: 1_700_000_003_200 },

      { t: 'turn.start', turn: 2, at: 1_700_000_010_000 },
      // Non-diff write tool produces a binary PDF
      { t: 'tool.start', callId: 'c_write_bin', name: 'export_file', kind: 'edit', input: { path: '/Users/alice/repo/out/slides.pdf' }, at: 1_700_000_011_000 },
      { t: 'tool.update', callId: 'c_write_bin', status: 'done', output: 'ok', at: 1_700_000_011_500 },
      // Explicit present deliverable
      {
        t: 'tool.start',
        callId: 'c_present',
        name: 'present',
        kind: 'other',
        input: { files: [{ path: '/Users/alice/repo/out/report.html', description: '交互式实验报告' }] },
        at: 1_700_000_012_000,
      },
      { t: 'tool.update', callId: 'c_present', status: 'done', output: 'presented', at: 1_700_000_012_100 },
      { t: 'turn.end', turn: 2, reason: 'done', at: 1_700_000_013_000 },
    ]

    const artifacts = deriveSessionArtifacts({
      events,
      presented: [
        { path: '/Users/alice/repo/out/report.html', description: '交互式实验报告', toolId: 'c_present', at: 1_700_000_012_000 },
      ],
      changes: [
        {
          path: 'src/app.ts',
          isNew: false,
          added: 2,
          removed: 0,
          diffs: [{ path: 'src/app.ts', oldText: 'a\n', newText: 'a\nb\nc\n' }],
          at: 1_700_000_002_500,
        },
      ],
      openFiles: [
        {
          path: '/Users/alice/repo/out/report.html',
          text: '<h1>hi</h1>',
          eof: true,
          at: 1_700_000_012_500,
          source: 'agent',
          byteSize: 4096,
        },
      ],
      dirCache: {
        '/Users/alice/repo/out': {
          entries: [
            { name: 'loss.png', kind: 'file', size: 24576, mtimeMs: 1_700_000_002_900 },
            { name: 'slides.pdf', kind: 'file', size: 102400, mtimeMs: 1_700_000_011_400 },
          ],
        },
      },
      cwd,
    })

    // Read-only `package.json` is excluded; 4 concrete output artifacts remain newest-first (`app.ts` ties at 3000ms and ranks above `mentioned`-only `loss.png`)
    assert.deepEqual(
      artifacts.map((a) => a.name),
      ['report.html', 'slides.pdf', 'app.ts', 'loss.png'],
    )

    const report = artifacts[0]!
    assert.equal(report.sourceKind, 'delivered')
    assert.equal(report.turn, 2)
    assert.equal(report.byteSize, 4096)
    assert.equal(report.description, '交互式实验报告')
    assert.equal(report.absolutePath, '/Users/alice/repo/out/report.html')
    assert.equal(report.relativePath, 'out/report.html')
    assert.equal(formatArtifactKindLabel(report.viewerKind, report.ext), 'HTML')

    const slides = artifacts[1]!
    assert.equal(slides.sourceKind, 'created')
    assert.equal(slides.turn, 2)
    assert.equal(slides.byteSize, 102400)
    assert.equal(slides.mtimeMs, 1_700_000_011_400)
    assert.equal(formatArtifactKindLabel(slides.viewerKind, slides.ext), 'PDF')

    // `src/app.ts` was both modified AND mentioned in Turn 1 -> deduplicated into 1 entry with `modified` priority + diff stats
    const app = artifacts[2]!
    assert.equal(app.sourceKind, 'modified')
    assert.deepEqual(app.sources, ['modified', 'mentioned'])
    assert.equal(app.added, 2)
    assert.equal(app.removed, 0)
    assert.equal(app.turn, 1)
    assert.equal(app.absolutePath, '/Users/alice/repo/src/app.ts')
    assert.equal(app.relativePath, 'src/app.ts')
    assert.equal(resolveRevealTargetPath(app.path, cwd), '/Users/alice/repo/src/app.ts')

    const chart = artifacts[3]!
    assert.equal(chart.sourceKind, 'mentioned')
    assert.equal(chart.turn, 1)
    assert.equal(chart.byteSize, 24576)
    assert.equal(formatArtifactKindLabel(chart.viewerKind, chart.ext), 'PNG')
  })

  it('returns empty list cleanly when a session has no output artifacts', async () => {
    const { deriveSessionArtifacts } = await loadBundledTs<
      typeof import('../src/features/inspector/sessionArtifacts.ts')
    >('../src/features/inspector/sessionArtifacts.ts')
    const empty = deriveSessionArtifacts({
      events: [
        { t: 'turn.start', turn: 1, at: 1_700_000_001_000 },
        { t: 'text.delta', id: 'm1', text: '你好！有什么我可以帮你的？', at: 1_700_000_001_100 },
        { t: 'text.end', id: 'm1', at: 1_700_001_200 },
        { t: 'turn.end', turn: 1, reason: 'done', at: 1_700_000_001_300 },
      ],
      cwd: '/Users/alice/repo',
    })
    assert.deepEqual(empty, [])
  })
})

describe('UI wiring invariants for artifact menus, tab menus, and launcher', () => {
  it('wires right-click FileContextMenu across Transcript, ToolRun, DiffRollup, AcceptanceCard, CompletedInboxDetail, and Inspector tabs', () => {
    const transcriptSrc = readFileSync(resolve(WEB_ROOT, 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
    assert.ok(transcriptSrc.includes('getTriggerProps={handleMarkdownTriggerProps}'), 'OrcaTranscript wires Markdown file link context menu')
    assert.ok(transcriptSrc.includes('TranscriptFileMenuContext.Provider'), 'OrcaTranscript provides TranscriptFileMenuContext')
    assert.ok(transcriptSrc.includes('<FileContextMenu'), 'OrcaTranscript renders FileContextMenu')

    const msgRowSrc = readFileSync(resolve(WEB_ROOT, 'src/features/orca-chat/OrcaMessageRow.tsx'), 'utf8')
    assert.ok(msgRowSrc.includes('onContextMenu={onBodyContextMenu}'), 'AssistantMsg handles fallback anchor right-click menu')

    const toolRunSrc = readFileSync(resolve(WEB_ROOT, 'src/features/orca-chat/OrcaToolRun.tsx'), 'utf8')
    assert.ok(toolRunSrc.includes('onContextMenu={onPathContextMenu}'), 'ToolRow file path chip supports right-click menu')

    const diffRollupSrc = readFileSync(resolve(WEB_ROOT, 'src/features/chat/TurnDiffRollup.tsx'), 'utf8')
    assert.ok(diffRollupSrc.includes('TranscriptFileMenuContext'), 'TurnDiffRollup file paths support right-click menu')

    const extCardsSrc = readFileSync(resolve(WEB_ROOT, 'src/features/extraction/ExtractionCards.tsx'), 'utf8')
    assert.ok(extCardsSrc.includes('openDeliverableFileMenu'), 'AcceptanceCard deliverables support right-click menu')
    assert.ok(extCardsSrc.includes('<FileContextMenu'), 'AcceptanceCard renders FileContextMenu')

    const completedSrc = readFileSync(resolve(WEB_ROOT, 'src/features/extraction/CompletedInboxDetail.tsx'), 'utf8')
    assert.ok(completedSrc.includes('openDeliverableFileMenu'), 'CompletedInboxDetail deliverables support right-click menu')

    const inspSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/Inspector.tsx'), 'utf8')
    const wbCss = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/workbench.css'), 'utf8')
    assert.ok(inspSrc.includes('className="aa-launcher-grid"'), 'WorkspaceLauncher renders original 2x2 Bento quick-launch grid')
    assert.ok(inspSrc.includes('className="aa-launcher-card"'), 'WorkspaceLauncher renders large Bento cards for built-in and plugin tabs')
    assert.ok(!inspSrc.includes('aa-launcher-tool-chip'), 'WorkspaceLauncher must not regress to compact wrapping tool chips')
    assert.ok(!inspSrc.includes('aa-launcher-tools'), 'WorkspaceLauncher must not render obsolete compact tool strip')
    assert.ok(inspSrc.includes('latestPresentedCount'), 'Files Bento card restores delivered count fallback badge')
    assert.ok(inspSrc.includes('subagentSubtitle'), 'Subagents Bento card restores live/count subtitle copy')
    assert.ok(inspSrc.includes("wb.ws.card.acceptancePending"), 'Acceptance Bento card restores pending count subtitle copy')
    assert.ok(inspSrc.includes('data-testid={`launcher-open-plugin-${pt.id}`}'), 'WorkspaceLauncher preserves plugin tab cards')
    assert.ok(inspSrc.includes('PluginIcon'), 'Plugin Bento cards honor plugin-declared icon with Puzzle fallback')
    const browserCardMatch = inspSrc.match(/data-testid="launcher-open-browser"[\s\S]*?<\/button>/)
    assert.ok(browserCardMatch && !browserCardMatch[0].includes("formatShortcut('Alt+T')"), 'Browser card must not advertise Alt+T (which opens a new tab)')
    assert.ok(wbCss.includes('.aa-launcher-grid'), 'workbench.css defines Bento launcher grid layout')
    assert.match(wbCss, /\.aa-launcher-inner\s*\{[^}]*container-type:\s*inline-size/, 'workbench.css establishes inline-size container for launcher grid')
    assert.match(wbCss, /@container\s*\(max-width:\s*289px\)/, 'workbench.css adapts Bento launcher grid to 1 column on cramped narrow sidebars')
    assert.match(wbCss, /\.cx-inspector\.is-drawer-overlay\s*\{[^}]*display:\s*flex/, 'workbench.css ensures drawer overlay stays flex above <=1099px hide rule')
    assert.ok(!wbCss.includes('.aa-launcher-tools') && !wbCss.includes('.aa-launcher-tool-chip'), 'workbench.css removes obsolete compact launcher chip rules')
    assert.ok(inspSrc.includes('data-testid="launcher-session-artifacts"'), 'WorkspaceLauncher renders session artifacts list')
    assert.ok(inspSrc.includes('data-testid="launcher-recent-files"'), 'WorkspaceLauncher keeps recently opened files section below')
    assert.ok(inspSrc.includes('openWorkspaceTabMenu(tab, ev)'), 'Workspace tab strip supports right-click context menu')
    assert.ok(inspSrc.includes('closeOtherWorkspaceTabs'), 'Inspector supports closing other workspace tabs')
  })
})
