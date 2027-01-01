/**
 * Scheme C `Git & Worktree` Frontend Verification Suite:
 *  - Pure unified diff parser (`parseUnifiedDiff`, `summarizeDiffStats`) + XSS-safe text handling
 *  - Cross-worktree same-file conflict intersection (`computeCrossWorktreeConflicts`)
 *  - Inline review annotation feedback builder (`buildReviewFeedbackMessage`)
 *  - Multi-lane commit DAG layout engine (`computeCommitDagLayout`, `buildDagEdgePath`)
 *  - De-Orca user-facing catalog & manifest presentation check
 *  - Pure microkernel graceful degradation (`isGitWorktreeActive`, `resolveCoreTabReplacement`,
 *    and static integration checks on `Inspector`, `DraftSession`, `PhoneFilesDrawer`, `pages/chat`)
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
  parseUnifiedDiff: typeof import('../src/features/git-worktree/diffParser.ts').parseUnifiedDiff
  summarizeDiffStats: typeof import('../src/features/git-worktree/diffParser.ts').summarizeDiffStats
  computeCrossWorktreeConflicts: typeof import('../src/features/git-worktree/diffParser.ts').computeCrossWorktreeConflicts
  buildReviewFeedbackMessage: typeof import('../src/features/git-worktree/diffParser.ts').buildReviewFeedbackMessage
  computeCommitDagLayout: typeof import('../src/features/git-worktree/dagLayout.ts').computeCommitDagLayout
  buildDagEdgePath: typeof import('../src/features/git-worktree/dagLayout.ts').buildDagEdgePath
  isGitWorktreeActive: typeof import('../src/features/git-worktree/constants.ts').isGitWorktreeActive
  inspectWorktreeLiveMetrics: typeof import('../src/features/git-worktree/api.ts').inspectWorktreeLiveMetrics
  recordRepoGitProbe: typeof import('../src/features/git-worktree/api.ts').recordRepoGitProbe
  getRepoGitProbe: typeof import('../src/features/git-worktree/api.ts').getRepoGitProbe
  resetWorkspaceAllocationsCache: typeof import('../src/features/git-worktree/api.ts').resetWorkspaceAllocationsCache
  hubClient: typeof import('../src/lib/api/index.ts').hubClient
  buildOfflineDiscoverItems: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').buildOfflineDiscoverItems
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  getUiContributionsSnapshot: typeof import('../src/kernel/uiRegistry.ts').getUiContributionsSnapshot
  resolveCoreTabReplacement: typeof import('../src/kernel/uiRegistry.ts').resolveCoreTabReplacement
}

let B!: Bundle

async function loadBundle(): Promise<Bundle> {
  const out = await build({
    stdin: {
      contents: `
        export {
          parseUnifiedDiff,
          summarizeDiffStats,
          computeCrossWorktreeConflicts,
          buildReviewFeedbackMessage,
        } from './src/features/git-worktree/diffParser.ts'
        export {
          computeCommitDagLayout,
          buildDagEdgePath,
        } from './src/features/git-worktree/dagLayout.ts'
        export { isGitWorktreeActive } from './src/features/git-worktree/constants.ts'
        export {
          inspectWorktreeLiveMetrics,
          recordRepoGitProbe,
          getRepoGitProbe,
          resetWorkspaceAllocationsCache,
        } from './src/features/git-worktree/api.ts'
        export { hubClient } from './src/lib/api/index.ts'
        export { buildOfflineDiscoverItems } from './src/pages/settings/pluginMarketplaceModel.ts'
        export {
          resetUiContributionsForTest,
          setPluginsUiState,
          getUiContributionsSnapshot,
          resolveCoreTabReplacement,
        } from './src/kernel/uiRegistry.ts'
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
        name: 'stub-react-css',
        setup(api) {
          api.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'stub-css' }))
          api.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }))
          api.onResolve({ filter: /lib\/api\/clientStream$|live\/useLive$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-live-api',
          }))
          api.onLoad({ filter: /.*/, namespace: 'stub-live-api' }, (args) => {
            if (args.path.endsWith('clientStream')) {
              return {
                contents: 'export const clientStream = () => ({ subscribeWorkspaceAllocations: () => () => {}, subscribePlugins: () => () => {} });',
                loader: 'js',
              }
            }
            return { contents: 'export const openLiveSession = async () => ({ id: "ses_stub" });', loader: 'js' }
          })
          api.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({ path: args.path, namespace: 'stub-react' }))
          api.onLoad({ filter: /.*/, namespace: 'stub-react' }, () => ({
            contents: [
              'export const useSyncExternalStore = (_s, g) => g();',
              'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
              'export const useEffect = () => {};',
              'export const useMemo = (fn) => fn();',
              'export const useCallback = (fn) => fn;',
              'export const useRef = (v) => ({ current: v });',
              'export default {};',
            ].join('\n'),
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<Bundle>
}

describe('Scheme C Git & Worktree Frontend Modules & Microkernel Fallback', () => {
  before(async () => {
    B = await loadBundle()
  })

  beforeEach(() => {
    B.resetUiContributionsForTest()
  })

  test('parseUnifiedDiff parses hunks, line numbers, untracked status files, and preserves raw text without HTML evaluation', () => {
    const sampleDiff = [
      'diff --git a/src/router.ts b/src/router.ts',
      'index 1111111..2222222 100644',
      '--- a/src/router.ts',
      '+++ b/src/router.ts',
      '@@ -1,3 +1,4 @@',
      ' export interface Route {',
      '-  path: string',
      '+  path: string // <script>alert(1)</script>',
      '+  requiresAuth?: boolean',
      ' }',
    ].join('\n')

    const files = B.parseUnifiedDiff(sampleDiff, [
      { path: 'src/router.ts', indexStatus: ' ', worktreeStatus: 'M' },
      { path: 'src/new-helper.ts', indexStatus: '?', worktreeStatus: '?' },
    ])
    assert.equal(files.length, 2)
    assert.equal(files[0]!.path, 'src/router.ts')
    assert.equal(files[0]!.status, 'M')
    assert.equal(files[0]!.added, 2)
    assert.equal(files[0]!.removed, 1)
    const addLine = files[0]!.lines.find((l) => l.kind === 'add')
    assert.equal(addLine?.newLine, 2)
    assert.ok(addLine?.text.includes('<script>alert(1)</script>'))
    assert.equal(files[1]!.path, 'src/new-helper.ts')
    assert.equal(files[1]!.status, 'A')

    const stats = B.summarizeDiffStats(files)
    assert.equal(stats.fileCount, 2)
    assert.equal(stats.added, 3)
    assert.equal(stats.removed, 1)
  })

  test('parseUnifiedDiff preserves in-hunk "---"/"+++" code lines and decodes C-quoted paths with spaces & UTF-8', () => {
    const trickyDiff = [
      'diff --git "a/docs/my notes/\\346\\226\\207\\346\\241\\243.md" "b/docs/my notes/\\346\\226\\207\\346\\241\\243.md"',
      'index 1111111..2222222 100644',
      '--- "a/docs/my notes/\\346\\226\\207\\346\\241\\243.md"',
      '+++ "b/docs/my notes/\\346\\226\\207\\346\\241\\243.md"',
      '@@ -1,3 +1,3 @@',
      '--- ',
      '-title: old',
      '+title: new',
      '+++ ',
      ' body',
    ].join('\n')

    const files = B.parseUnifiedDiff(trickyDiff)
    assert.equal(files.length, 1)
    assert.equal(files[0]!.path, 'docs/my notes/文档.md')
    assert.equal(files[0]!.status, 'M')
    // Both `--- ` (del of `-- `) and `+++ ` (add of `++ `) inside the hunk MUST be parsed as code lines, NOT corrupting path/status!
    assert.equal(files[0]!.removed, 2)
    assert.equal(files[0]!.added, 2)
    assert.ok(files[0]!.lines.some((l) => l.kind === 'del' && l.text === '-- '))
    assert.ok(files[0]!.lines.some((l) => l.kind === 'add' && l.text === '++ '))
  })

  test('computeCrossWorktreeConflicts flags only overlapping files across active non-merged worktrees', () => {
    const conflicts = B.computeCrossWorktreeConflicts([
      { id: 'wa_1', branchName: 'feat/auth', status: 'ready', files: ['src/router.ts', 'src/auth.ts'] },
      { id: 'wa_2', branchName: 'feat/cache', status: 'ready', files: ['src/router.ts', 'src/cache.ts'] },
      { id: 'wa_3', branchName: 'feat/done', status: 'ready', merged: true, files: ['src/cache.ts'] },
      { id: 'wa_4', branchName: 'feat/old', status: 'released', files: ['src/auth.ts'] },
    ])
    assert.equal(conflicts.length, 1)
    assert.equal(conflicts[0]!.file, 'src/router.ts')
    assert.deepEqual(conflicts[0]!.worktreeIds, ['wa_1', 'wa_2'])
    assert.deepEqual(conflicts[0]!.branches, ['feat/auth', 'feat/cache'])
  })

  test('buildReviewFeedbackMessage formats zh/en inline comments cleanly and strips control characters', () => {
    const zh = B.buildReviewFeedbackMessage('feat/auth\x00', [
      {
        id: 'a1',
        filePath: 'src/router.ts',
        lineNo: 42,
        lineKind: 'add',
        codeLine: 'return routes.find((r) => r.path === path)',
        comment: '请补充空路径边界测试',
        createdAt: 1,
      },
    ], 'zh')
    assert.ok(zh.includes('feat/auth'))
    assert.ok(!zh.includes('\x00'))
    assert.ok(zh.includes('`src/router.ts:L42`'))
    assert.ok(zh.includes('请补充空路径边界测试'))

    const en = B.buildReviewFeedbackMessage('feat/auth', [
      {
        id: 'a1',
        filePath: 'src/router.ts',
        lineNo: 42,
        lineKind: 'add',
        codeLine: 'return x',
        comment: 'Add edge-case tests',
        createdAt: 1,
      },
    ], 'en')
    assert.ok(en.includes('inline diff review comments'))
  })

  test('computeCommitDagLayout anchors main on lane 0, assigns feature branch lanes, detects merge nodes & builds SVG curves', () => {
    const layout = B.computeCommitDagLayout(
      [
        {
          sha: 'c4',
          shortSha: 'c4c4c4c',
          subject: 'Merge branch feat/x into main',
          authorName: 'Dev',
          authoredAt: '2026-12-22T08:00:00Z',
          parents: ['c2', 'c3'],
          refs: ['HEAD', 'main'],
        },
        {
          sha: 'c3',
          shortSha: 'c3c3c3c',
          subject: 'feat: isolated worktree feature',
          authorName: 'Agent',
          authoredAt: '2026-12-22T07:30:00Z',
          parents: ['c1'],
          refs: ['feat/x'],
        },
        {
          sha: 'c2',
          shortSha: 'c2c2c2c',
          subject: 'chore: update readme on main',
          authorName: 'Dev',
          authoredAt: '2026-12-22T07:00:00Z',
          parents: ['c1'],
          refs: [],
        },
        {
          sha: 'c1',
          shortSha: 'c1c1c1c',
          subject: 'chore: initial commit',
          authorName: 'Dev',
          authoredAt: '2026-12-22T06:00:00Z',
          parents: [],
          refs: [],
        },
      ],
      { defaultBranch: 'main', currentBranch: 'main' },
    )

    assert.equal(layout.nodes.length, 4)
    assert.ok(layout.laneCount >= 2)
    const mergeNode = layout.nodes.find((n) => n.commit.sha === 'c4')!
    const featNode = layout.nodes.find((n) => n.commit.sha === 'c3')!
    const mainParent = layout.nodes.find((n) => n.commit.sha === 'c2')!
    assert.equal(mergeNode.lane, 0)
    assert.equal(mergeNode.isMerge, true)
    assert.equal(mergeNode.isHead, true)
    assert.equal(mainParent.lane, 0)
    assert.ok(featNode.lane >= 1, 'feature branch commit should occupy a non-main lane')
    assert.ok(layout.edges.some((e) => e.fromSha === 'c4' && e.toSha === 'c3' && e.isMergeEdge))
    assert.equal(B.buildDagEdgePath(14, 21, 14, 63), 'M 14 21 L 14 63')
    assert.match(B.buildDagEdgePath(14, 21, 30, 63), /^M 14 21 C 14 42, 30 42, 30 63$/)

    // Two sibling parallel worktree branches diverging from the same main ancestor MUST occupy distinct lanes!
    const siblingLayout = B.computeCommitDagLayout(
      [
        { sha: 'b2', shortSha: 'b2b2b2b', subject: 'feat: branch B', authorName: 'A', authoredAt: '2026-12-22T08:01:00Z', parents: ['m1'], refs: ['feat/b'] },
        { sha: 'b1', shortSha: 'b1b1b1b', subject: 'feat: branch A', authorName: 'A', authoredAt: '2026-12-22T08:00:00Z', parents: ['m1'], refs: ['feat/a'] },
        { sha: 'm1', shortSha: 'm1m1m1m', subject: 'chore: main base', authorName: 'A', authoredAt: '2026-12-22T07:00:00Z', parents: [], refs: ['HEAD', 'main'] },
      ],
      { defaultBranch: 'main', currentBranch: 'main' },
    )
    const laneB = siblingLayout.nodes.find((n) => n.commit.sha === 'b2')!.lane
    const laneA = siblingLayout.nodes.find((n) => n.commit.sha === 'b1')!.lane
    const laneM = siblingLayout.nodes.find((n) => n.commit.sha === 'm1')!.lane
    assert.equal(laneM, 0)
    assert.notEqual(laneA, laneB, 'sibling branches sharing the same parent should not overlap on the same lane')
    assert.ok(laneA >= 1 && laneB >= 1)
  })

  test('De-Orca catalog presentation & microkernel disable / sensitive / non-Git fallback restore Core Changes cleanly', async () => {
    const items = B.buildOfflineDiscoverItems(new Set(['anywhere.docs']))
    const gitItem = items.find((i) => i.id === 'community.git-worktree')
    assert.ok(gitItem)
    assert.equal((gitItem.displayName as { zh: string; en: string }).zh, 'Git & Worktree 工作流')
    assert.equal((gitItem.displayName as { zh: string; en: string }).en, 'Git & Worktree')
    assert.doesNotMatch(JSON.stringify(gitItem.displayName), /orca/i)
    assert.doesNotMatch(JSON.stringify(gitItem.description), /orca|赛马|\brace\b|并行|in parallel/i)
    assert.doesNotMatch(
      JSON.stringify({
        overview: gitItem.overview,
        highlights: gitItem.highlights,
        preview: gitItem.preview,
      }),
      /orca|赛马|\brace\b|并行|in parallel/i,
    )

    const manifest = JSON.parse(readFileSync(resolve(repoRoot, 'plugins/community-git-worktree/manifest.json'), 'utf8'))
    assert.doesNotMatch(JSON.stringify(manifest.presentation), /orca|赛马|\brace\b|并行|in parallel/i)
    const tab = manifest.contributes.ui.inspectorTabs[0]

    // Enabled -> Git & Worktree active & replaces Core Changes for Git workspaces (['.git'])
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
    assert.equal(B.isGitWorktreeActive(B.getUiContributionsSnapshot(), 'normal'), true)
    assert.equal(B.isGitWorktreeActive(B.getUiContributionsSnapshot(), 'sensitive'), false)
    assert.equal(
      B.resolveCoreTabReplacement('changes', { surface: 'chat', hasProject: true, sessionPrivacy: 'normal', workspaceHints: ['.git'] })?.qualifiedId,
      'community.git-worktree:worktree-pr',
    )

    // Non-Git workspace (`workspaceHints: []` from `recordRepoGitProbe(..., 'not_git')`) -> immediately restores Core Changes!
    B.resetWorkspaceAllocationsCache()
    B.recordRepoGitProbe('dev_1', '/Users/dev/plain-notes/', 'not_git')
    assert.equal(B.getRepoGitProbe('dev_1', '/Users/dev/plain-notes'), 'not_git')
    assert.equal(
      B.resolveCoreTabReplacement('changes', { surface: 'chat', hasProject: true, sessionPrivacy: 'normal', workspaceHints: [] }),
      null,
      'Non-Git project directory must not replace Core Changes with Git & Worktree tab',
    )

    // `inspectWorktreeLiveMetrics` merges BOTH staged/unstaged (`baseRef: HEAD`) AND committed branch changes (`baseRef: main`)
    // so cross-worktree conflict detection stays active even after `git commit`!
    const seenDiffBaseRefs: Array<string | undefined> = []
    const origPost = B.hubClient.post.bind(B.hubClient)
    ;(B.hubClient as unknown as { post: (...a: unknown[]) => Promise<unknown> }).post = async (_url: unknown, body: unknown) => {
      const params = (body as { params: { verb: string; baseRef?: string } }).params
      if (params.verb === 'git.status') {
        return {
          result: {
            verb: 'git.status',
            repoRoot: '/wt/wa_1',
            gitCommonDir: '/repo/.git',
            gitVersion: '2.54.0',
            branch: 'feat/committed',
            headSha: 'abcdef123456',
            ahead: 1,
            behind: 0,
            dirty: true,
            files: [{ path: 'src/staged.ts', indexStatus: 'M', worktreeStatus: ' ' }],
          },
        }
      }
      if (params.verb === 'git.diff') {
        seenDiffBaseRefs.push(params.baseRef)
        if (params.baseRef === 'HEAD') {
          return {
            result: {
              verb: 'git.diff',
              repoRoot: '/wt/wa_1',
              diff: [
                'diff --git a/src/staged.ts b/src/staged.ts',
                '--- a/src/staged.ts',
                '+++ b/src/staged.ts',
                '@@ -1 +1,2 @@',
                ' export const a = 1',
                '+export const staged = true',
              ].join('\n'),
              stat: '',
              truncated: false,
              bytes: 120,
            },
          }
        }
        return {
          result: {
            verb: 'git.diff',
            repoRoot: '/wt/wa_1',
            diff: [
              'diff --git a/src/committed-overlap.ts b/src/committed-overlap.ts',
              '--- a/src/committed-overlap.ts',
              '+++ b/src/committed-overlap.ts',
              '@@ -1 +1,2 @@',
              ' export const shared = 1',
              '+export const branchChange = 2',
            ].join('\n'),
            stat: '',
            truncated: false,
            bytes: 140,
          },
        }
      }
      return { result: {} }
    }
    try {
      const liveMetrics = await B.inspectWorktreeLiveMetrics(
        'dev_1',
        { worktreePath: '/wt/wa_1', baseRef: 'main' },
        { projectId: 'proj_1', defaultBaseBranch: 'main' },
      )
      assert.deepEqual(seenDiffBaseRefs, ['HEAD', 'main'])
      assert.deepEqual(liveMetrics.filePaths.sort(), ['src/committed-overlap.ts', 'src/staged.ts'])
    } finally {
      ;(B.hubClient as unknown as { post: typeof origPost }).post = origPost
    }

    // Disabled -> Git & Worktree inactive & Core Changes restored immediately
    B.setPluginsUiState({
      enabledPluginIds: [],
      disabledPluginIds: ['community.git-worktree'],
      serverManifest: {
        enabledPluginIds: [],
        disabledPluginIds: ['community.git-worktree'],
        settingsSections: [],
        inspectorTabs: [{ pluginId: 'community.git-worktree', slug: 'gitwt', trustTier: 'community_local', ...tab }],
        draftSessionOptions: [],
        homeWidgets: [],
      },
    })
    assert.equal(B.isGitWorktreeActive(B.getUiContributionsSnapshot(), 'normal'), false)
    assert.equal(B.resolveCoreTabReplacement('changes', { surface: 'chat', hasProject: true, sessionPrivacy: 'normal' }), null)

    // Static integration checks for Scheme C native dual-sidebar fusion + Scheme 1 composer bar (no device, no duplicate folder, no Parallel/Race)
    const inspSrc = readFileSync(resolve(webRoot, 'src/features/inspector/Inspector.tsx'), 'utf8')
    const draftSrc = readFileSync(resolve(webRoot, 'src/features/chat/DraftSession.tsx'), 'utf8')
    const chatSrc = readFileSync(resolve(webRoot, 'src/pages/chat/index.tsx'), 'utf8')
    const phoneSrc = readFileSync(resolve(webRoot, 'src/pages/chat/PhoneFilesDrawer.tsx'), 'utf8')
    const ctxBarSrc = readFileSync(resolve(webRoot, 'src/features/git-worktree/GitWorktreeContextBar.tsx'), 'utf8')
    const gitTabSrc = readFileSync(resolve(webRoot, 'src/features/git-worktree/GitWorktreeInspectorTab.tsx'), 'utf8')
    assert.match(inspSrc, /GitWorktreeInspectorTab/)
    assert.match(inspSrc, /useRepoGitWorkspaceHints/)
    assert.match(draftSrc, /GitWorktreeContextBar/)
    assert.match(draftSrc, /footerControls=\{showGitComposerBar \? undefined : draftWorkspaceControl\}/)
    assert.match(chatSrc, /session-wt-microtag-/)
    assert.match(chatSrc, /GitWorktreeContextBar/)
    assert.match(chatSrc, /footerControls=\{showGitComposerBar \? undefined : sessionWorkspaceControl\}/)
    assert.match(phoneSrc, /GitWorktreeInspectorTab/)
    assert.match(phoneSrc, /useRepoGitWorkspaceHints/)
    assert.doesNotMatch(ctxBarSrc, /gw-env-device/, 'Scheme 1 above-composer context bar must not display device segment')
    assert.match(ctxBarSrc, /workspaceControl/, 'Scheme 1 above-composer context bar hosts hoisted WorkspaceControl')
    assert.match(ctxBarSrc, /probeState !== 'not_git'/, 'Non-Git directory must hide fake branch switcher pill')
    assert.match(ctxBarSrc, /\(detached\)/, 'Detached HEAD must display (detached) instead of picking first branch')
    assert.match(gitTabSrc, /annotationsByScope/, 'Inline review annotations must be bucketed per inspected worktree/cwd')
    assert.match(gitTabSrc, /prefillDraft/, 'Cross-worktree review annotations must route to the target worktree session')
    assert.match(gitTabSrc, /baseRef: 'HEAD'/, 'Diff sub-tab must pass baseRef HEAD so staged changes render')
    assert.doesNotMatch(chatSrc, /ctx-worktree-parallel-btn|ctx-worktree-race-btn/, 'Header must not render Parallel or Race buttons')
    assert.doesNotMatch(gitTabSrc, /gw-parallel-btn|gw-race-btn|gw-race-card/, 'Git Inspector must not render Parallel or Race controls')
  })
})
