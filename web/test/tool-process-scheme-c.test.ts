import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import zhChat from '../src/i18n/zh/chat.ts'
import enChat from '../src/i18n/en/chat.ts'
import {
  buildDisambiguatedPathLabels,
  commonDirectoryPrefix,
  extractReadLineRange,
  formatCompactTargetPreview,
  formatSingleToolPath,
  groupConsecutiveReadSteps,
  isConcretePathLike,
  parseShellCommandChain,
  resolveCommonFullDirectory,
  shortenCommandPaths,
  splitRelativeToCommon,
  stripPathPrefixes,
  summarizeShellChain,
} from '../src/features/orca-chat/toolProcessFormat.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'tool-process-scheme-c-test')

const loadInlineTsx = async <T = Record<string, unknown>>(code: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) {
    g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  }
  if (!g.navigator) {
    g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      matchMedia: g.matchMedia,
      navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
  }
  if (!g.document) {
    g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({
              contents: 'export class Terminal {}; export class FitAddon {}; export default {}',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
              contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({
              contents: 'export default ""',
              loader: 'js',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'todoLaunch', 'workbench']
              const block = (lang: 'zh' | 'en', varName: string) =>
                namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
                + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
                + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
                + '\n}'
              src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
              src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
              src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
              return { contents: src, loader: 'tsx' }
            })
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __tpcOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __tpcOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

describe('toolProcessFormat pure path & command utilities', () => {
  const CWD = '/Users/alice/data/AnywhereAI/platform-public-ready'

  it('strips cwd and compresses home directory prefixes safely across POSIX and Windows paths', () => {
    assert.equal(
      stripPathPrefixes(`${CWD}/web/src/features/bots/BotCircuitBreakerBanner.tsx`, CWD),
      'web/src/features/bots/BotCircuitBreakerBanner.tsx',
    )
    assert.equal(stripPathPrefixes(`${CWD}/web/src/a.ts`, `${CWD}/`), 'web/src/a.ts')
    assert.equal(stripPathPrefixes(CWD, CWD), '.')
    assert.equal(
      stripPathPrefixes('/Users/alice/.gemini/antigravity/logs/transcript.jsonl', CWD),
      '~/.gemini/antigravity/logs/transcript.jsonl',
    )
    assert.equal(stripPathPrefixes('/home/dev/work/file.ts', '/opt/other'), '~/work/file.ts')
    assert.equal(
      stripPathPrefixes('c:\\Repos\\App\\src\\index.ts', 'C:\\Repos\\App'),
      'src/index.ts',
    )
    assert.equal(
      stripPathPrefixes('C:\\Users\\alice\\Documents\\notes.md', 'D:\\Work'),
      '~/Documents/notes.md',
    )
    assert.equal(stripPathPrefixes('https://example.com/a/b', CWD), 'https://example.com/a/b')
    assert.equal(isConcretePathLike('orca-code-pill|clamp-1'), false)
    assert.equal(isConcretePathLike('https://example.com/docs'), false)
    assert.equal(isConcretePathLike('web/src/styles/base.css'), true)
  })

  it('disambiguates colliding basenames with shortest unique parent suffix while preserving unique basenames', () => {
    const map = buildDisambiguatedPathLabels([
      { id: '1', path: `${CWD}/web/src/pages/chat/index.tsx` },
      { id: '2', path: `${CWD}/web/src/pages/settings/index.tsx` },
      { id: '3', path: `${CWD}/web/src/pages/docs/index.tsx` },
      { id: '4', path: `${CWD}/web/src/features/bots/BotCircuitBreakerBanner.tsx` },
      { id: '5', path: `${CWD}/web/src/features/bots/BotCircuitBreakerBanner.tsx` },
    ], CWD)

    assert.equal(map.get('1')?.displayName, 'chat/index.tsx')
    assert.equal(map.get('1')?.dir, 'web/src/pages/')
    assert.equal(map.get('2')?.displayName, 'settings/index.tsx')
    assert.equal(map.get('3')?.displayName, 'docs/index.tsx')
    assert.equal(map.get('4')?.displayName, 'BotCircuitBreakerBanner.tsx')
    assert.equal(map.get('4')?.dir, 'web/src/features/bots/')
    assert.equal(map.get('5')?.displayName, 'BotCircuitBreakerBanner.tsx')
  })

  it('computes segment-aligned commonDirectoryPrefix and resolves absolute copyable folder', () => {
    const rels = [
      'web/src/features/bots/BotCircuitBreakerBanner.tsx',
      'web/src/features/orca-chat/OrcaToolRun.tsx',
      'web/src/styles/base.css',
    ]
    const common = commonDirectoryPrefix(rels)
    assert.equal(common, 'web/src/')
    assert.equal(
      resolveCommonFullDirectory(common, CWD, rels.map((r) => `${CWD}/${r}`)),
      `${CWD}/web/src/`,
    )

    // Never match partial directory names (`src-a` vs `src-b`)
    assert.equal(commonDirectoryPrefix(['web/src-a/x.ts', 'web/src-b/y.ts']), 'web/')

    // Unrelated roots return empty common prefix
    assert.equal(commonDirectoryPrefix(['web/src/a.ts', '~/.gemini/brain/b.json']), '')

    // Outside-cwd shared home directory recovers real OS prefix
    const homeCommon = commonDirectoryPrefix(['~/.gemini/logs/a.log', '~/.gemini/logs/sub/b.log'])
    assert.equal(homeCommon, '~/.gemini/logs/')
    assert.equal(
      resolveCommonFullDirectory(homeCommon, CWD, ['/Users/alice/.gemini/logs/a.log']),
      '/Users/alice/.gemini/logs/',
    )

    const split = splitRelativeToCommon('web/src/features/bots/BotCircuitBreakerBanner.tsx', 'web/src/')
    assert.deepEqual(split, { file: 'BotCircuitBreakerBanner.tsx', subDir: 'features/bots/' })
  })

  it('parses compound shell commands while respecting quotes, escapes, redirects, and subshells', () => {
    const cmd = `git status --short web/ && ls -la /Users/alice/.gemini/logs/`
    const summary = summarizeShellChain(cmd, CWD)
    assert.equal(summary.kind, 'chain')
    assert.equal(summary.segmentCount, 2)
    assert.equal(summary.lead, 'git status --short web/')
    assert.equal(summary.tailPreview, '&& ls -la ~/.gemini/logs/')

    // Quoted pipes & subshell pipes must NOT split
    const pipeCmd = `NODE_ENV=test pnpm test 2>&1 | grep -E "PASS|FAIL" | tee ${CWD}/tmp/out.log`
    const pipeSummary = summarizeShellChain(pipeCmd, CWD)
    assert.equal(pipeSummary.kind, 'pipe')
    assert.equal(pipeSummary.segmentCount, 3)
    assert.equal(pipeSummary.segments[1]?.cmd, 'grep -E "PASS|FAIL"')
    assert.equal(shortenCommandPaths(pipeCmd, CWD).includes('tmp/out.log'), true)
    assert.equal(shortenCommandPaths(pipeCmd, CWD).includes(CWD), false)

    const subshellCmd = `echo "$(cat a | wc -l)" && ls -la`
    const subSegs = parseShellCommandChain(subshellCmd)
    assert.equal(subSegs.length, 2)
    assert.equal(subSegs[0]?.cmd, 'echo "$(cat a | wc -l)"')
    assert.equal(subSegs[1]?.cmd, 'ls -la')
  })

  it('extracts read line ranges and formats compact preview targets without clipping filenames', () => {
    assert.equal(extractReadLineRange({ StartLine: 1, EndLine: 186 }), 'L1–186')
    assert.equal(extractReadLineRange({ offset: 460, limit: 156 }), 'L460–615')
    assert.equal(extractReadLineRange({ offset: 40 }), 'L40+')
    assert.equal(extractReadLineRange({ limit: 50 }), 'L1–50')
    assert.equal(extractReadLineRange({}), undefined)

    const deepFile = `${CWD}/server/core/src/kernel/plugins/sandbox/capabilities/taint-safe-scoped-sink-validator.ts`
    const preview = formatCompactTargetPreview(deepFile, { kind: 'read', category: 'read', cwd: CWD, maxLen: 48 })
    assert.ok(preview.includes('taint-safe-scoped-sink-validator.ts'), `filename must survive compact preview: ${preview}`)
    assert.ok(preview.length <= 48, `compact preview must stay bounded: ${preview.length}`)

    const shortCmd = formatCompactTargetPreview('python fetch_flights.py', { kind: 'run', category: 'shell', maxLen: 48 })
    assert.equal(shortCmd, 'python fetch_flights.py')

    const single = formatSingleToolPath(`${CWD}/README.md`, CWD)
    assert.deepEqual(single, { full: `${CWD}/README.md`, rel: 'README.md', displayName: 'README.md', dir: '', base: 'README.md' })
  })

  it('handles adversarial shell constructs (nested quotes, backticks, ${}, [[ ]], >|, comments, control blocks, heredocs, huge input)', () => {
    // 1. Nested double quotes inside "$( ... )" must NOT split
    const nestedDq = `echo "$(grep "foo|bar" a.txt)" && ls -la`
    const nestedSegs = parseShellCommandChain(nestedDq)
    assert.equal(nestedSegs.length, 2)
    assert.equal(nestedSegs[0]?.cmd, 'echo "$(grep "foo|bar" a.txt)"')
    assert.equal(nestedSegs[1]?.cmd, 'ls -la')

    // 2. Backticks must NOT split on internal pipes/chains
    const btSegs = parseShellCommandChain('echo `cat a | wc -l` && ls')
    assert.equal(btSegs.length, 2)
    assert.equal(btSegs[0]?.cmd, 'echo `cat a | wc -l`')
    assert.equal(btSegs[1]?.cmd, 'ls')

    // 3. Parameter expansion `${FOO:-a|b}` must NOT split
    const paramSegs = parseShellCommandChain('echo ${FOO:-a|b} && echo ${BAR#x;y}')
    assert.equal(paramSegs.length, 2)
    assert.equal(paramSegs[0]?.cmd, 'echo ${FOO:-a|b}')
    assert.equal(paramSegs[1]?.cmd, 'echo ${BAR#x;y}')

    // 4. Bash conditional `[[ ... && ... ]]` must NOT split internally
    const condSegs = parseShellCommandChain('[[ -f a && -f b || -d c ]] && echo ok')
    assert.equal(condSegs.length, 2)
    assert.equal(condSegs[0]?.cmd, '[[ -f a && -f b || -d c ]]')
    assert.equal(condSegs[1]?.cmd, 'echo ok')

    // 5. Noclobber redirect `>|` must NOT split as pipe
    const clobberSegs = parseShellCommandChain('echo hi >| out.txt && cat out.txt')
    assert.equal(clobberSegs.length, 2)
    assert.equal(clobberSegs[0]?.cmd, 'echo hi >| out.txt')
    assert.equal(clobberSegs[1]?.cmd, 'cat out.txt')

    // 6. Multiline comments must NOT split on operators inside `# ...`
    const commentSegs = parseShellCommandChain('# check a && b | c\ngit status && git diff')
    assert.equal(commentSegs.length, 2)
    assert.equal(commentSegs[0]?.cmd, '# check a && b | c\ngit status')
    assert.equal(commentSegs[1]?.cmd, 'git diff')

    // 7. Compound control blocks stay intact; keywords in argument position still split
    const forSegs = parseShellCommandChain('for f in a b; do echo "$f"; done && ls')
    assert.equal(forSegs.length, 2)
    assert.equal(forSegs[0]?.cmd, 'for f in a b; do echo "$f"; done')
    assert.equal(forSegs[1]?.cmd, 'ls')

    const ifOnly = parseShellCommandChain('if [ -f a ]; then cat a; fi')
    assert.equal(ifOnly.length, 1)

    const caseSegs = parseShellCommandChain('case "$x" in a|b) echo 1;; esac && echo 2')
    assert.equal(caseSegs.length, 2)
    assert.equal(caseSegs[1]?.cmd, 'echo 2')

    const argKeyword = parseShellCommandChain('echo if && echo done')
    assert.equal(argKeyword.length, 2)

    // 8. Heredocs (`<<`) stay single segment; here-strings (`<<<`) still split
    const heredoc = "cat <<'EOF' > out.txt\na && b\nc | d\nEOF\necho done"
    assert.equal(parseShellCommandChain(heredoc).length, 1)
    const heredocPreview = formatCompactTargetPreview(heredoc, { kind: 'run', category: 'shell', maxLen: 40 })
    assert.equal(heredocPreview.includes('(+'), false, `heredoc preview must not fabricate chain count: ${heredocPreview}`)

    const hereString = 'cat <<< "a | b" && ls'
    assert.equal(parseShellCommandChain(hereString).length, 2)

    // 9. Escaped semicolons in `find -exec ... \;`
    const findSegs = parseShellCommandChain("find . -name '*.ts' -exec grep foo {} \\; && echo ok")
    assert.equal(findSegs.length, 2)

    // 10. Windows case-insensitive cwd & Windows home shortening in commands
    assert.equal(
      shortenCommandPaths('type c:\\Repos\\App\\src\\main.ts && dir C:\\Users\\alice\\docs\\a.md', 'C:\\Repos\\App'),
      'type src\\main.ts && dir ~/docs\\a.md',
    )

    // 11. Huge 64 KiB command & unterminated quotes finish instantaneously without hang/ReDoS
    const t0 = performance.now()
    const huge = `echo "${'a && b | c '.repeat(5000)}" && ls`
    const hugeSegs = parseShellCommandChain(huge)
    const hugeShort = shortenCommandPaths(huge, CWD)
    const unterminated = parseShellCommandChain("echo 'unterminated && a | b ; c")
    const dt = performance.now() - t0
    assert.equal(hugeSegs.length, 1)
    assert.ok(hugeShort.length <= 4200)
    assert.equal(unterminated.length, 1)
    assert.ok(dt < 200, `huge shell command handling must be fast (took ${dt.toFixed(1)}ms)`)
  })

  it('preserves POSIX / and UNC // roots, avoids /a/b vs /a/bc false prefix matches, and scales O(N·D) on 400 colliding basenames', () => {
    // Segment-boundary guard: /a/b must NOT match /a/bc
    assert.equal(stripPathPrefixes('/a/bc/file.ts', '/a/b'), '/a/bc/file.ts')
    assert.equal(commonDirectoryPrefix(['/a/b/x.ts', '/a/bc/y.ts']), '/a/')

    // POSIX absolute paths outside cwd & home preserve leading `/`
    assert.deepEqual(formatSingleToolPath('/etc/nginx/nginx.conf', CWD), {
      full: '/etc/nginx/nginx.conf',
      rel: '/etc/nginx/nginx.conf',
      displayName: 'nginx.conf',
      dir: '/etc/nginx/',
      base: 'nginx.conf',
    })
    assert.deepEqual(formatSingleToolPath('/hosts', CWD), {
      full: '/hosts',
      rel: '/hosts',
      displayName: 'hosts',
      dir: '/',
      base: 'hosts',
    })

    // Rooted `/etc/nginx/nginx.conf` vs workspace-relative `etc/nginx/nginx.conf` never collide or drop `/`
    const rootVsRel = buildDisambiguatedPathLabels([
      { id: 'abs', path: '/etc/nginx/nginx.conf' },
      { id: 'rel', path: `${CWD}/etc/nginx/nginx.conf` },
    ], CWD)
    assert.equal(rootVsRel.get('abs')?.displayName, '/etc/nginx/nginx.conf')
    assert.equal(rootVsRel.get('rel')?.displayName, 'etc/nginx/nginx.conf')

    // UNC paths preserve `//`, match case-insensitively, and reject bare `//server/`
    assert.equal(stripPathPrefixes('\\\\fileserver\\Team Share\\docs\\a.md', '\\\\FILESERVER\\team share'), 'docs/a.md')
    assert.deepEqual(formatSingleToolPath('\\\\srv\\share\\dir\\file.ts', CWD), {
      full: '\\\\srv\\share\\dir\\file.ts',
      rel: '//srv/share/dir/file.ts',
      displayName: 'file.ts',
      dir: '//srv/share/dir/',
      base: 'file.ts',
    })
    assert.equal(commonDirectoryPrefix(['//srv/share/dir/a.ts', '//SRV/Share/dir/b.ts']), '//srv/share/dir/')
    assert.equal(commonDirectoryPrefix(['//srv/share1/a.ts', '//srv/share2/b.ts']), '')

    // Windows bare drive root `C:/` rejected as common dir; deeper Windows dir matches case-insensitively
    assert.equal(commonDirectoryPrefix(['C:/Projects/a.ts', 'C:/Other/b.ts']), '')
    assert.equal(commonDirectoryPrefix(['C:/Projects/App/a.ts', 'c:/projects/app/sub/b.ts']), 'C:/Projects/App/')

    // Leading `./` normalization and root cwd handling in resolveCommonFullDirectory
    assert.equal(commonDirectoryPrefix(['./web/src/a.ts', 'web/src/b.ts']), 'web/src/')
    assert.equal(resolveCommonFullDirectory('web/src/', '/', ['/web/src/a.ts']), '/web/src/')
    assert.equal(resolveCommonFullDirectory('src/', 'C:\\', ['C:\\src\\a.ts']), 'C:/src/')

    // Segment-boundary guard in splitRelativeToCommon (must not split `foobar/x.ts` on `bar/x.ts`)
    assert.deepEqual(splitRelativeToCommon('web/src/foobar/x.ts', 'web/src/', 'bar/x.ts'), {
      file: 'x.ts',
      subDir: 'foobar/',
    })

    // Spaces in paths & single-line range formatting & strict maxLen bound
    assert.equal(isConcretePathLike('/Users/alice/My Docs/project report.md'), true)
    assert.equal(extractReadLineRange({ StartLine: 10, EndLine: 10 }), 'L10')
    const tightBase = 'a'.repeat(47)
    const tightPreview = formatCompactTargetPreview(`/repo/sub/${tightBase}`, { kind: 'read', category: 'read', cwd: '/repo', maxLen: 48 })
    assert.ok(tightPreview.length <= 48, `preview length ${tightPreview.length} exceeded maxLen 48: ${tightPreview}`)

    // O(N·D) performance check on 400 colliding basenames across 6 directory levels
    const manyEntries = Array.from({ length: 400 }, (_, i) => ({
      id: `n_${i}`,
      path: `${CWD}/packages/mod-${Math.floor(i / 20)}/sub-${i % 20}/src/components/index.tsx`,
    }))
    const t0 = performance.now()
    const labels = buildDisambiguatedPathLabels(manyEntries, CWD)
    const dt = performance.now() - t0
    assert.equal(labels.size, 400)
    assert.equal(labels.get('n_0')?.displayName, 'mod-0/sub-0/src/components/index.tsx')
    assert.ok(dt < 120, `400 colliding paths should disambiguate fast (took ${dt.toFixed(1)}ms)`)
  })

  it('groups only runs of >= 2 eligible reads and breaks cleanly around non-reads', () => {
    const items = ['cmd', 'r1', 'r2', 'r3', 'edit', 'r4', 'r5', 'fail', 'r6']
    const grouped = groupConsecutiveReadSteps(items, (x) => x.startsWith('r'))
    assert.deepEqual(grouped, [
      { kind: 'single', item: 'cmd' },
      { kind: 'read_run', items: ['r1', 'r2', 'r3'] },
      { kind: 'single', item: 'edit' },
      { kind: 'read_run', items: ['r4', 'r5'] },
      { kind: 'single', item: 'fail' },
      { kind: 'single', item: 'r6' },
    ])
  })
})

describe('OrcaToolRun Scheme C SSR, CSS root-cause guard & i18n symmetry', () => {
  it('folds consecutive reads in flatBotTimeline & pure read spans, preserves failed reads, and formats compound commands', async () => {
    const ui = await loadInlineTsx<{
      renderCases: () => {
        botTimelineZh: string
        botTimelineEn: string
        pureReadNonBot: string
        failedMiddleRead: string
        streamingRunningRead: string
        searchWithPathLikeQuery: string
        spacePathRead: string
        subagentCwdPropagation: string
        collidingIndexReads: string
        compoundDetails: string
        readDetails: string
        searchDetailsNoFakeOpen: string
        botHeadlineLongPath: string
      }
    }>(`
      import React from 'react'
      import { renderToStaticMarkup } from 'react-dom/server'
      import { I18nProvider } from './src/lib/i18n.tsx'
      import { StoreProvider } from './src/lib/store.tsx'
      import { ProcessGroup, ToolDetails, botStepHeadline } from './src/features/orca-chat/OrcaToolRun.tsx'
      import type { AgentGroupNode, ToolNode } from './src/lib/agentEvents.ts'

      const CWD = '/Users/alice/data/AnywhereAI/platform-public-ready'
      const mkRead = (id: string, rel: string, extra: Partial<ToolNode> = {}): ToolNode => ({
        k: 'tool',
        id,
        name: 'Read',
        kind: 'read',
        status: 'done',
        input: { file_path: CWD + '/' + rel, offset: 1, limit: 120 },
        output: 'export const ok = true',
        at: 1000,
        endAt: 1200,
        turn: 1,
        ...extra,
      })

      const compoundBash: ToolNode = {
        k: 'tool',
        id: 'cmd1',
        name: 'Bash',
        kind: 'run',
        status: 'done',
        input: { command: 'git status --short web/ && ls -la /Users/alice/.gemini/antigravity/logs/' },
        output: 'M web/src/features/orca-chat/OrcaToolRun.tsx',
        exitCode: 0,
        at: 900,
        endAt: 1000,
        turn: 1,
      }

      const eightReads: ToolNode[] = [
        mkRead('r1', 'web/src/features/bots/BotCircuitBreakerBanner.tsx'),
        mkRead('r2', 'web/src/features/bots/BotSettingsModal.tsx'),
        mkRead('r3', 'web/src/features/bots/BotExecutorModal.tsx'),
        mkRead('r4', 'web/src/features/orca-chat/OrcaToolRun.tsx'),
        mkRead('r5', 'web/src/features/orca-chat/OrcaDisclosureRow.tsx'),
        mkRead('r6', 'web/src/features/orca-chat/orca-chat.css'),
        mkRead('r7', 'web/src/styles/tokens.css'),
        mkRead('r8', 'web/src/styles/base.css'),
      ]

      const withFailedMiddle: ToolNode[] = [
        mkRead('f1', 'web/src/a.ts'),
        mkRead('f2', 'web/src/b.ts'),
        mkRead('f_err', 'web/src/missing.ts', { status: 'failed' }),
        mkRead('f_stop', 'web/src/cancelled.ts', { status: 'stopped' }),
        mkRead('f3', 'web/src/c.ts'),
      ]

      const withStreamingRunningTail: ToolNode[] = [
        mkRead('s1', 'web/src/a.ts'),
        mkRead('s2', 'web/src/b.ts'),
        mkRead('s3', 'web/src/live-reading.ts', { status: 'running', output: undefined }),
        mkRead('s4', 'web/src/partial.ts', { status: 'running', inputPartial: true, input: '{"file_path":"/Users/alice/da', output: undefined }),
      ]

      const searchPathLikeTool: ToolNode = {
        k: 'tool',
        id: 'srch1',
        name: 'grep_search',
        kind: 'search',
        status: 'done',
        input: { pattern: 'api/v1/sessions', path: CWD + '/server/core' },
        output: 'routes.ts:12: /api/v1/sessions',
        at: 1000,
        endAt: 1100,
        turn: 1,
      }

      const searchBareDottedTool: ToolNode = {
        k: 'tool',
        id: 'srch2',
        name: 'grep_search',
        kind: 'search',
        status: 'done',
        input: { pattern: 'foo.bar' },
        output: 'a.ts:1: foo.bar',
        at: 1000,
        endAt: 1100,
        turn: 1,
      }

      const spacePathReadTool: ToolNode = {
        k: 'tool',
        id: 'sp1',
        name: 'Read',
        kind: 'read',
        status: 'done',
        input: { file_path: '/Users/alice/My Docs/release spec.md' },
        output: '# Release Spec',
        at: 1000,
        endAt: 1100,
        turn: 1,
      }

      const subagentWithOwnCwd: AgentGroupNode = {
        k: 'agent',
        id: 'ag1',
        path: ['ag1'],
        name: 'Worktree Worker',
        status: 'running',
        cwd: '/Users/alice/worktrees/fix-42',
        toolCount: 1,
        at: 1000,
        turn: 1,
        nodes: [
          {
            k: 'tool',
            id: 'ag_r1',
            name: 'Read',
            kind: 'read',
            status: 'done',
            input: { file_path: '/Users/alice/worktrees/fix-42/src/worker.ts' },
            output: 'export const w = 1',
            at: 1050,
            endAt: 1100,
            turn: 1,
          },
        ],
      }

      const collidingReads: ToolNode[] = [
        mkRead('i1', 'web/src/pages/chat/index.tsx'),
        mkRead('i2', 'web/src/pages/settings/index.tsx'),
        mkRead('i3', 'web/src/pages/docs/index.tsx'),
      ]

      const render = (el: React.ReactElement, lang: 'zh' | 'en' = 'zh') =>
        renderToStaticMarkup(<StoreProvider><I18nProvider lang={lang}>{el}</I18nProvider></StoreProvider>)

      let headlineOut = ''
      function ProbeHeadline() {
        const t = ((k: string) => k) as never
        const longRead = mkRead('hl1', 'server/core/src/kernel/plugins/sandbox/capabilities/taint-safe-scoped-sink-validator.ts')
        headlineOut = botStepHeadline(longRead, t, CWD)
        return <span>{headlineOut}</span>
      }

      export function renderCases() {
        render(<ProbeHeadline />, 'zh')
        return {
          botTimelineZh: render(<ProcessGroup nodes={[compoundBash, ...eightReads]} live={false} flatBotTimeline cwd={CWD} />, 'zh'),
          botTimelineEn: render(<ProcessGroup nodes={[compoundBash, ...eightReads]} live={false} flatBotTimeline cwd={CWD} />, 'en'),
          pureReadNonBot: render(<ProcessGroup nodes={eightReads} live={false} cwd={CWD} />, 'zh'),
          failedMiddleRead: render(<ProcessGroup nodes={withFailedMiddle} live={false} flatBotTimeline cwd={CWD} />, 'zh'),
          streamingRunningRead: render(<ProcessGroup nodes={withStreamingRunningTail} live={true} flatBotTimeline cwd={CWD} />, 'zh'),
          searchWithPathLikeQuery: render(<ProcessGroup nodes={[searchPathLikeTool]} live={false} flatBotTimeline cwd={CWD} onOpenFile={() => {}} />, 'zh'),
          spacePathRead: render(<ProcessGroup nodes={[spacePathReadTool]} live={false} flatBotTimeline cwd={CWD} onOpenFile={() => {}} />, 'zh'),
          subagentCwdPropagation: render(<ProcessGroup nodes={[subagentWithOwnCwd]} live={true} flatBotTimeline cwd={CWD} />, 'zh'),
          collidingIndexReads: render(<ProcessGroup nodes={collidingReads} live={false} flatBotTimeline cwd={CWD} />, 'zh'),
          compoundDetails: render(<ToolDetails n={compoundBash} />, 'zh'),
          readDetails: render(<ToolDetails n={eightReads[0]!} onOpenFile={() => {}} />, 'zh'),
          searchDetailsNoFakeOpen: render(<ToolDetails n={searchBareDottedTool} onOpenFile={() => {}} />, 'zh'),
          botHeadlineLongPath: headlineOut,
        }
      }
    `)

    const out = ui.renderCases()

    // 1. Bot timeline: compound command + 8 reads folded into 1 ReadRunGroup with common dir & preview chips
    assert.ok(out.botTimelineZh.includes('data-read-run="8"'), '8 consecutive reads must fold into 1 ReadRunGroup')
    assert.ok(out.botTimelineZh.includes('读取了 8 个文件'), 'zh ReadRunGroup headline')
    assert.ok(out.botTimelineZh.includes('>web/src<'), 'common relative directory pill must strip cwd prefix')
    assert.ok(out.botTimelineZh.includes('BotCircuitBreakerBanner.tsx'), 'collapsed preview shows first file basename')
    assert.ok(out.botTimelineZh.includes('+5 个文件'), 'collapsed preview shows remaining count')
    assert.ok(out.botTimelineZh.includes('+1 条命令'), 'compound bash row displays chain count badge')
    assert.ok(out.botTimelineZh.includes('git status --short web/'), 'lead command displayed cleanly')
    assert.ok(out.botTimelineZh.includes('~/.gemini/antigravity/logs/'), 'home prefix shortened in command tail peek')
    assert.ok(out.botTimelineEn.includes('Read 8 files') && out.botTimelineEn.includes('+5 more') && out.botTimelineEn.includes('+1 cmds'), 'en localization symmetric')

    // 2. Pure read span in non-Bot mode folds directly into ReadRunGroup (zero double-folding inside ToolGroup)
    assert.ok(out.pureReadNonBot.includes('data-read-run="8"'), 'pure read span renders ReadRunGroup directly')
    assert.ok(!out.pureReadNonBot.includes('orca-tool-group'), 'pure read span avoids double-folding inside ToolGroup')

    // 3. Failed & stopped reads NEVER hidden inside folded ReadRunGroup
    assert.ok(out.failedMiddleRead.includes('data-read-run="2"'), 'first 2 healthy reads fold cleanly')
    assert.ok(out.failedMiddleRead.includes('is-error') && out.failedMiddleRead.includes('missing.ts'), 'failed read stays standalone with error tone')
    assert.ok(out.failedMiddleRead.includes('is-stopped') && out.failedMiddleRead.includes('cancelled.ts'), 'stopped read stays standalone with stopped pill')

    // 3b. Currently running & partial-input reads NEVER prematurely folded into ReadRunGroup
    assert.ok(out.streamingRunningRead.includes('data-read-run="2"'), 'only completed reads fold while running tail stays live')
    assert.ok(out.streamingRunningRead.includes('live-reading.ts') && out.streamingRunningRead.includes('is-running'), 'running read remains visible as standalone live row')

    // 3c. Search/glob patterns that look path-like MUST NOT be formatted as filename-first file chips or fake openable files
    assert.ok(out.searchWithPathLikeQuery.includes('orca-search-chip'), 'search pattern renders in search chip, not file chip')
    assert.ok(!out.searchWithPathLikeQuery.includes('orca-file-chip'), 'search pattern must not render as orca-file-chip')
    assert.ok(out.searchWithPathLikeQuery.includes('api/v1/sessions') && out.searchWithPathLikeQuery.includes('server/core'), 'search pattern and scope dir both preserved')
    assert.ok(!out.searchDetailsNoFakeOpen.includes('tool-detail-paths'), 'search query foo.bar must not render fake open-file bar in ToolDetails')

    // 3d. File paths with spaces remain clickable with full original path in title
    assert.ok(out.spacePathRead.includes('orca-file-chip cx-path-link'), 'space-containing concrete read path remains clickable')
    assert.ok(out.spacePathRead.includes('title="/Users/alice/My Docs/release spec.md"'), 'full untouched path preserved in title')
    assert.ok(out.spacePathRead.includes('release spec.md') && out.spacePathRead.includes('~/My Docs/'), 'home prefix shortened cleanly while preserving filename')

    // 3e. Subagent AgentRow propagates its own worktree cwd into nested ProcessList
    assert.ok(out.subagentCwdPropagation.includes('>worker.ts<') && out.subagentCwdPropagation.includes('>src/<'), 'subagent cwd strips worktree prefix cleanly')

    // 3f. ReadRunGroup preview chip wraps label in block span + "+N more" is an interactive button
    assert.ok(out.botTimelineZh.includes('orca-read-run-chip-label'), 'preview chip uses inner block span for real CSS ellipsis')
    assert.ok(out.botTimelineZh.includes('data-testid="read-run-preview-more"'), '+N more is an interactive button')

    // 4. Colliding basenames disambiguated in preview chips
    assert.ok(
      out.collidingIndexReads.includes('chat/index.tsx')
      && out.collidingIndexReads.includes('settings/index.tsx')
      && out.collidingIndexReads.includes('docs/index.tsx'),
      'colliding index.tsx files must disambiguate with parent folder',
    )

    // 5. Expanded details: unwrapped full path bar + copy button + compound command step breakdown
    assert.ok(out.compoundDetails.includes('data-testid="tool-command-steps"'), 'compound bash expands step-by-step cards')
    assert.ok(out.compoundDetails.includes('tool-copy-cmd-seg-0') && out.compoundDetails.includes('tool-copy-cmd-seg-1'), 'each command segment has copy button')
    assert.ok(out.readDetails.includes('data-testid="tool-detail-paths"'), 'read detail displays unwrapped full path bar')
    assert.ok(out.readDetails.includes('tool-copy-path'), 'read detail exposes 1-click copy path button')
    assert.ok(out.readDetails.includes('L1–120'), 'read detail shows line range')

    // 6. Secondary bug fixed: botStepHeadline never right-clips filename off long paths
    assert.ok(out.botHeadlineLongPath.includes('taint-safe-scoped-sink-validator.ts'), `botStepHeadline must preserve filename: ${out.botHeadlineLongPath}`)
  })

  it('keeps CSS root-cause fix intact and all new zh/en i18n keys symmetric', () => {
    const css = readFileSync(resolve(webDir, 'src/features/orca-chat/orca-chat.css'), 'utf8')
    const pillBlock = /\.page\.chat\s+\.orca-code-pill\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    assert.ok(pillBlock.includes('display: block;'), '.orca-code-pill must use display: block so text-overflow: ellipsis works')
    assert.equal(pillBlock.includes('display: inline-flex'), false, '.orca-code-pill must NOT use display: inline-flex')
    assert.equal(pillBlock.includes('max-width: min(360px, 52vw)'), false, '.orca-code-pill must NOT hard-cap at 360px')
    assert.equal(css.includes('max-width: 46vw'), false, 'mobile .orca-code-pill must NOT clamp to 46vw')
    assert.ok(css.includes('.orca-read-run-chip-label'), 'preview chip must have inner block label for real ellipsis')
    assert.ok(css.includes('.orca-row-main > .orca-diff-pill + .orca-row-copy-btn'), 'copy button specificity must not float diff pill')
    const detailPathBlock = /\.orca-detail-path-text\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    assert.equal(detailPathBlock.includes('word-break: break-all'), false, '.orca-detail-path-text must not break mid-word with break-all')

    const newKeys = [
      'cx.tool.copyPath',
      'cx.tool.copyDir',
      'cx.tool.openFile',
      'cx.tool.readRun.done',
      'cx.tool.readRun.running',
      'cx.tool.readRun.commonDir',
      'cx.tool.readRun.multiDir',
      'cx.tool.readRun.more',
      'cx.tool.cmd.chain',
      'cx.tool.cmd.pipe',
    ]
    for (const k of newKeys) {
      assert.ok(zhChat[k] && zhChat[k].trim().length > 0, `missing zh key ${k}`)
      assert.ok(enChat[k] && enChat[k].trim().length > 0, `missing en key ${k}`)
    }
  })
})
