/**
 * Unit & regression tests for the right-sidebar File Browser & File Preview header:
 *  - Stable project-root-to-file breadcrumbs (never fluctuating levels on resize or browsing)
 *  - Full-path breadcrumbs for out-of-project files (`/`, `~`, `C:\`)
 *  - Project root itself, symlink aliases, trailing slashes, Windows backslashes, Chinese & spaces,
 *    `.` / `..` normalization, UNC fail-closed, relative paths, and `parentPath` sibling metadata
 *  - Per-session directory history stack (`createDirHistory` / `pushDirHistory` / `stepDirHistory`)
 *  - Back / Forward / Up navigation controls in both preview bar & directory tree header
 *  - Clickable breadcrumb segments with 1:1 sibling dropdown wiring and preserved 3-icon right cluster
 *  - Cross-platform OS reveal labels, preview search routing, and Escape / fullscreen safety
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import zhWorkbench from '../src/i18n/zh/workbench.ts'
import enWorkbench from '../src/i18n/en/workbench.ts'
import {
  MAX_DIR_HISTORY,
  buildFileBreadcrumbs,
  canDirGoBack,
  canDirGoForward,
  canNavigateUpPath,
  createDirHistory,
  isSameOrAncestorPath,
  joinDirChild,
  normalizeComparablePath,
  parentPathOf,
  pushDirHistory,
  replaceCurrentDirHistory,
  resolvePreviewSearchMode,
  showRevealLabelKeyForOs,
  stepDirHistory,
} from '../src/features/inspector/fileBreadcrumb.ts'
import { hasOpenPreviewFindBar } from '../src/lib/fullscreen.ts'

const here = dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = resolve(here, '..')

test('buildFileBreadcrumbs: stably shows project-root-to-file levels and full path outside project', () => {
  // 1. Reference screenshot path: paper workshop › evolving-rl › acl2027 › main.pdf
  const ref = buildFileBreadcrumbs('/Users/alice/paper workshop/evolving-rl/acl2027/main.pdf', {
    projectRoot: '/Users/alice/paper workshop',
  })
  assert.equal(ref.inProject, true)
  assert.equal(ref.isDir, false)
  assert.equal(ref.fileName, 'main.pdf')
  assert.deepEqual(
    ref.segments.map((s) => ({
      label: s.label,
      path: s.path,
      parentPath: s.parentPath,
      clickable: s.clickable,
      isCurrent: Boolean(s.isCurrent),
      isProjectRoot: Boolean(s.isProjectRoot),
    })),
    [
      {
        label: 'paper workshop',
        path: '/Users/alice/paper workshop',
        parentPath: '/Users/alice',
        clickable: true,
        isCurrent: false,
        isProjectRoot: true,
      },
      {
        label: 'evolving-rl',
        path: '/Users/alice/paper workshop/evolving-rl',
        parentPath: '/Users/alice/paper workshop',
        clickable: true,
        isCurrent: false,
        isProjectRoot: false,
      },
      {
        label: 'acl2027',
        path: '/Users/alice/paper workshop/evolving-rl/acl2027',
        parentPath: '/Users/alice/paper workshop/evolving-rl',
        clickable: true,
        isCurrent: false,
        isProjectRoot: false,
      },
      {
        label: 'main.pdf',
        path: '/Users/alice/paper workshop/evolving-rl/acl2027/main.pdf',
        parentPath: '/Users/alice/paper workshop/evolving-rl/acl2027',
        clickable: true,
        isCurrent: true,
        isProjectRoot: false,
      },
    ],
  )

  // 2. Deep in-project path keeps ALL levels stably by default (never drops levels unpredictably)
  const deepInProject = buildFileBreadcrumbs('/Users/alice/paper workshop/a/b/c/d/e/file.ts', {
    projectRoot: '/Users/alice/paper workshop',
  })
  assert.equal(deepInProject.inProject, true)
  assert.deepEqual(
    deepInProject.segments.map((s) => s.label),
    ['paper workshop', 'a', 'b', 'c', 'd', 'e', 'file.ts'],
  )
  assert.equal(deepInProject.ancestors.some((a) => a.isEllipsis), false)

  // 3. Project root itself (with or without trailing slash) stays anchored as single project-root level
  const projectSelf = buildFileBreadcrumbs('/Users/alice/paper workshop/', {
    projectRoot: '/Users/alice/paper workshop',
    isDir: true,
  })
  assert.equal(projectSelf.inProject, true)
  assert.equal(projectSelf.isDir, true)
  assert.deepEqual(projectSelf.ancestors, [])
  assert.equal(projectSelf.current?.label, 'paper workshop')
  assert.equal(projectSelf.current?.path, '/Users/alice/paper workshop')
  assert.equal(projectSelf.current?.parentPath, '/Users/alice')
  assert.equal(projectSelf.current?.isProjectRoot, true)

  // 4. Symlink / canonical projectRootAliases keep in-project stability while preserving concrete paths
  const symlinkAlias = buildFileBreadcrumbs('/private/var/work/paper workshop/evolving-rl/main.pdf', {
    projectRoot: '/var/work/paper workshop',
    projectRootAliases: ['/private/var/work/paper workshop'],
  })
  assert.equal(symlinkAlias.inProject, true)
  assert.deepEqual(
    symlinkAlias.segments.map((s) => ({ label: s.label, path: s.path })),
    [
      { label: 'paper workshop', path: '/private/var/work/paper workshop' },
      { label: 'evolving-rl', path: '/private/var/work/paper workshop/evolving-rl' },
      { label: 'main.pdf', path: '/private/var/work/paper workshop/evolving-rl/main.pdf' },
    ],
  )

  // 5. Out-of-project POSIX absolute path shows FULL path from `/` down to file
  const outsidePosix = buildFileBreadcrumbs('/etc/nginx/sites-enabled/default.conf', {
    projectRoot: '/Users/alice/paper workshop',
  })
  assert.equal(outsidePosix.inProject, false)
  assert.deepEqual(
    outsidePosix.segments.map((s) => ({ label: s.label, path: s.path, parentPath: s.parentPath })),
    [
      { label: '/', path: '/', parentPath: '' },
      { label: 'etc', path: '/etc', parentPath: '/' },
      { label: 'nginx', path: '/etc/nginx', parentPath: '/etc' },
      { label: 'sites-enabled', path: '/etc/nginx/sites-enabled', parentPath: '/etc/nginx' },
      { label: 'default.conf', path: '/etc/nginx/sites-enabled/default.conf', parentPath: '/etc/nginx/sites-enabled' },
    ],
  )

  // 6. Out-of-project tilde & Windows paths show FULL path from `~` / `C:\`
  const outsideTilde = buildFileBreadcrumbs('~/notes/2027/plan.md', {
    projectRoot: '/Users/alice/paper workshop',
  })
  assert.equal(outsideTilde.inProject, false)
  assert.deepEqual(
    outsideTilde.segments.map((s) => ({ label: s.label, path: s.path, parentPath: s.parentPath })),
    [
      { label: '~', path: '~', parentPath: '' },
      { label: 'notes', path: '~/notes', parentPath: '~' },
      { label: '2027', path: '~/notes/2027', parentPath: '~/notes' },
      { label: 'plan.md', path: '~/notes/2027/plan.md', parentPath: '~/notes/2027' },
    ],
  )

  const outsideWin = buildFileBreadcrumbs('D:\\Archives\\2027\\summary.pdf', {
    projectRoot: 'C:\\Users\\Alice\\Ideas',
  })
  assert.equal(outsideWin.inProject, false)
  assert.deepEqual(
    outsideWin.segments.map((s) => ({ label: s.label, path: s.path, parentPath: s.parentPath })),
    [
      { label: 'D:\\', path: 'D:\\', parentPath: '' },
      { label: 'Archives', path: 'D:\\Archives', parentPath: 'D:\\' },
      { label: '2027', path: 'D:\\Archives\\2027', parentPath: 'D:\\Archives' },
      { label: 'summary.pdf', path: 'D:\\Archives\\2027\\summary.pdf', parentPath: 'D:\\Archives\\2027' },
    ],
  )

  // 7. Windows in-project paths preserve consistent backslashes & case-insensitive root matching
  const winInProj = buildFileBreadcrumbs('C:\\Users\\Alice\\Paper Workshop\\evolving-rl\\main.pdf', {
    projectRoot: 'c:/users/alice/paper workshop/',
  })
  assert.equal(winInProj.inProject, true)
  assert.deepEqual(winInProj.segments.map((s) => s.label), ['Paper Workshop', 'evolving-rl', 'main.pdf'])
  assert.equal(winInProj.ancestors[0]?.path, 'C:\\Users\\Alice\\Paper Workshop')
  assert.equal(winInProj.ancestors[1]?.path, 'C:\\Users\\Alice\\Paper Workshop\\evolving-rl')
  assert.equal(winInProj.current?.parentPath, 'C:\\Users\\Alice\\Paper Workshop\\evolving-rl')

  // 8. Chinese & space directory/file names preserved verbatim
  const cjk = buildFileBreadcrumbs('/Users/alice/论文 工作区/实验 A/结果 2027 (终稿).pdf', {
    projectRoot: '/Users/alice/论文 工作区',
  })
  assert.equal(cjk.inProject, true)
  assert.deepEqual(cjk.segments.map((s) => s.label), ['论文 工作区', '实验 A', '结果 2027 (终稿).pdf'])
  assert.equal(cjk.current?.parentPath, '/Users/alice/论文 工作区/实验 A')

  // 9. Files directly at root (`/`, `C:\`, `~`) and root directories themselves
  assert.deepEqual(buildFileBreadcrumbs('/acl_latex.pdf').segments.map((s) => s.label), ['/', 'acl_latex.pdf'])
  assert.deepEqual(buildFileBreadcrumbs('C:\\acl_latex.pdf').segments.map((s) => s.label), ['C:\\', 'acl_latex.pdf'])
  assert.deepEqual(buildFileBreadcrumbs('~/acl_latex.pdf').segments.map((s) => s.label), ['~', 'acl_latex.pdf'])
  const fsRootSelf = buildFileBreadcrumbs('/', { isDir: true })
  assert.deepEqual(fsRootSelf.ancestors, [])
  assert.equal(fsRootSelf.current?.label, '/')
  assert.equal(fsRootSelf.current?.parentPath, '')

  // 10. Opt-in `maxAncestors` still collapses cleanly when explicitly requested
  const optInCollapse = buildFileBreadcrumbs('/Users/alice/ideas/a/b/c/d/acl_latex.pdf', {
    projectRoot: '/Users/alice/ideas',
    maxAncestors: 3,
  })
  assert.deepEqual(optInCollapse.ancestors.map((a) => a.label), ['ideas', '…', 'c', 'd'])
  assert.equal(optInCollapse.ancestors[1]?.isEllipsis, true)

  // 11. Traversal `..` normalizes before root matching (escaped path becomes full out-of-project path, never emits `..`)
  const escaped = buildFileBreadcrumbs('/Users/alice/ideas/../secret/key.txt', {
    projectRoot: '/Users/alice/ideas',
  })
  assert.equal(escaped.inProject, false)
  assert.equal(escaped.segments.some((s) => s.label === '..' || s.path.includes('..')), false)
  assert.deepEqual(escaped.segments.map((s) => s.label), ['/', 'Users', 'alice', 'secret', 'key.txt'])

  // 12. Dot segments `.` collapse cleanly under projectRoot
  const dotted = buildFileBreadcrumbs('/Users/alice/ideas/./hica_v2/./acl_latex.pdf', {
    projectRoot: '/Users/alice/ideas',
  })
  assert.equal(dotted.inProject, true)
  assert.deepEqual(dotted.segments.map((s) => s.label), ['ideas', 'hica_v2', 'acl_latex.pdf'])

  // 13. UNC paths fail closed (non-clickable, empty concrete path & parentPath)
  const uncPosix = buildFileBreadcrumbs('//evil-server/share/docs/file.pdf')
  assert.equal(uncPosix.fileName, 'file.pdf')
  assert.equal(uncPosix.segments.every((s) => !s.clickable && s.path === '' && s.parentPath === ''), true)
  const uncWin = buildFileBreadcrumbs('\\\\evil-server\\share\\docs\\file.pdf')
  assert.equal(uncWin.fileName, 'file.pdf')
  assert.equal(uncWin.segments.every((s) => !s.clickable && s.path === '' && s.parentPath === ''), true)

  // 14. Clean relative paths resolve against projectRoot; leading `..` stays non-clickable
  const relRooted = buildFileBreadcrumbs('evolving-rl/acl2027/main.pdf', { projectRoot: '/Users/alice/paper workshop' })
  assert.equal(relRooted.inProject, true)
  assert.deepEqual(relRooted.segments.map((s) => s.label), ['paper workshop', 'evolving-rl', 'acl2027', 'main.pdf'])
  assert.equal(relRooted.current?.parentPath, '/Users/alice/paper workshop/evolving-rl/acl2027')
  const relEscape = buildFileBreadcrumbs('../outside/secret.txt', { projectRoot: '/Users/alice/paper workshop' })
  assert.equal(relEscape.segments.every((s) => !s.clickable), true)

  // 15. Attachment-only files mark all segments non-clickable even with projectRoot
  const att = buildFileBreadcrumbs('exports/acl_latex.pdf', { projectRoot: '/Users/alice/ideas', attachmentOnly: true })
  assert.equal(att.fileName, 'acl_latex.pdf')
  assert.equal(att.segments.every((s) => !s.clickable), true)

  // 16. Prefix collision MUST NOT misclassify sibling directories as in-project
  const prefixCollisionPosix = buildFileBreadcrumbs('/a/proj-2/x.md', { projectRoot: '/a/proj' })
  assert.equal(prefixCollisionPosix.inProject, false)
  assert.deepEqual(prefixCollisionPosix.segments.map((s) => s.label), ['/', 'a', 'proj-2', 'x.md'])
  const prefixCollisionWin = buildFileBreadcrumbs('C:\\a\\proj-2\\x.md', { projectRoot: 'C:\\a\\proj' })
  assert.equal(prefixCollisionWin.inProject, false)
  assert.deepEqual(prefixCollisionWin.segments.map((s) => s.label), ['C:\\', 'a', 'proj-2', 'x.md'])
  const prefixCollisionHome = buildFileBreadcrumbs('~/proj-2/x.md', { projectRoot: '~/proj' })
  assert.equal(prefixCollisionHome.inProject, false)
  assert.deepEqual(prefixCollisionHome.segments.map((s) => s.label), ['~', 'proj-2', 'x.md'])

  // 17. Same-named nested directories (`foo/bar/foo/baz.md`) keep unique segment IDs and exact distinct paths
  const sameNamed = buildFileBreadcrumbs('/work/proj/foo/bar/foo/baz.md', { projectRoot: '/work/proj' })
  assert.equal(sameNamed.inProject, true)
  assert.deepEqual(
    sameNamed.segments.map((s) => ({ label: s.label, path: s.path, parentPath: s.parentPath })),
    [
      { label: 'proj', path: '/work/proj', parentPath: '/work' },
      { label: 'foo', path: '/work/proj/foo', parentPath: '/work/proj' },
      { label: 'bar', path: '/work/proj/foo/bar', parentPath: '/work/proj/foo' },
      { label: 'foo', path: '/work/proj/foo/bar/foo', parentPath: '/work/proj/foo/bar' },
      { label: 'baz.md', path: '/work/proj/foo/bar/foo/baz.md', parentPath: '/work/proj/foo/bar/foo' },
    ],
  )
  assert.equal(new Set(sameNamed.segments.map((s) => s.id)).size, sameNamed.segments.length, 'all segment IDs are unique')

  // 18. Duplicate slashes, trailing slashes, triple-leading POSIX slashes (`///tmp`), and special characters
  const dupSlashes = buildFileBreadcrumbs('/Users//alice///paper workshop//evolving-rl///main.pdf', {
    projectRoot: '/Users/alice/paper workshop///',
  })
  assert.equal(dupSlashes.inProject, true)
  assert.deepEqual(dupSlashes.segments.map((s) => s.label), ['paper workshop', 'evolving-rl', 'main.pdf'])
  const tripleLeading = buildFileBreadcrumbs('///tmp//notes/a.md', { projectRoot: '/Users/alice/proj' })
  assert.equal(tripleLeading.inProject, false)
  assert.deepEqual(tripleLeading.segments.map((s) => ({ label: s.label, path: s.path, clickable: s.clickable })), [
    { label: '/', path: '/', clickable: true },
    { label: 'tmp', path: '/tmp', clickable: true },
    { label: 'notes', path: '/tmp/notes', clickable: true },
    { label: 'a.md', path: '/tmp/notes/a.md', clickable: true },
  ])
  const specialChars = buildFileBreadcrumbs('/Users/alice/项目 (2027) [v2]/#notes & %20/a+b.md', {
    projectRoot: '/Users/alice/项目 (2027) [v2]',
  })
  assert.equal(specialChars.inProject, true)
  assert.deepEqual(specialChars.segments.map((s) => s.label), ['项目 (2027) [v2]', '#notes & %20', 'a+b.md'])
  assert.equal(specialChars.current?.parentPath, '/Users/alice/项目 (2027) [v2]/#notes & %20')
})

test('isSameOrAncestorPath prevents Up-button ping-pong and resists prefix collisions', () => {
  assert.equal(isSameOrAncestorPath('/a/proj', '/a/proj'), true)
  assert.equal(isSameOrAncestorPath('/a/proj', '/a/proj/sub/dir'), true)
  assert.equal(isSameOrAncestorPath('/', '/a/proj/sub'), true)
  assert.equal(isSameOrAncestorPath('/a/proj', '/a/proj-2/sub'), false)
  assert.equal(isSameOrAncestorPath('/a/proj/sub', '/a/proj'), false)
  assert.equal(isSameOrAncestorPath('C:\\Work\\Proj', 'c:/work/proj/sub'), true)
  assert.equal(isSameOrAncestorPath('C:\\Work\\Proj', 'C:\\Work\\Proj-2\\sub'), false)
  assert.equal(isSameOrAncestorPath('//server/share', '//server/share/sub'), false)
})

test('parentPathOf, canNavigateUpPath, normalizeComparablePath, joinDirChild & dirHistory helpers', () => {
  assert.equal(parentPathOf('/Users/alice/paper workshop/evolving-rl/'), '/Users/alice/paper workshop')
  assert.equal(parentPathOf('/Users'), '/')
  assert.equal(parentPathOf('/'), '/')
  assert.equal(canNavigateUpPath('/Users'), true)
  assert.equal(canNavigateUpPath('/'), false)
  assert.equal(parentPathOf('~/a/b'), '~/a')
  assert.equal(parentPathOf('~/a'), '~')
  assert.equal(canNavigateUpPath('~/a'), true)
  assert.equal(canNavigateUpPath('~'), false)
  assert.equal(parentPathOf('C:\\Users\\Alice\\Docs'), 'C:\\Users\\Alice')
  assert.equal(parentPathOf('C:\\Users'), 'C:\\')
  assert.equal(canNavigateUpPath('C:\\Users'), true)
  assert.equal(canNavigateUpPath('C:\\'), false)
  assert.equal(canNavigateUpPath('.'), false)
  assert.equal(parentPathOf('//server/share/dir'), '')
  assert.equal(canNavigateUpPath('//server/share/dir'), false)

  assert.equal(normalizeComparablePath('/Users/u/paper workshop/'), '/Users/u/paper workshop')
  assert.equal(normalizeComparablePath('C:/Users/Alice/Docs/'), 'c:\\users\\alice\\docs')
  assert.equal(joinDirChild('/Users/u/paper workshop', 'evolving-rl'), '/Users/u/paper workshop/evolving-rl')
  assert.equal(joinDirChild('/', 'etc'), '/etc')
  assert.equal(joinDirChild('C:\\Users\\Alice', 'Docs'), 'C:\\Users\\Alice\\Docs')
  assert.equal(joinDirChild('C:/Users/Alice', 'Docs'), 'C:/Users/Alice/Docs')

  // Directory history stack: replace `.` with resolved path, push, dedupe, back/forward, truncate forward tail, cap length
  let h = createDirHistory('.')
  assert.equal(canDirGoBack(h), false)
  assert.equal(canDirGoForward(h), false)
  h = replaceCurrentDirHistory(h, '/Users/u/paper workshop')
  assert.deepEqual(h, { stack: ['/Users/u/paper workshop'], index: 0 })
  assert.equal(canDirGoBack(h), false)

  // Pushing equivalent path with trailing slash does not create duplicate entry
  h = pushDirHistory(h, '/Users/u/paper workshop/')
  assert.equal(h.stack.length, 1)

  h = pushDirHistory(h, '/Users/u/paper workshop/evolving-rl')
  h = pushDirHistory(h, '/Users/u/paper workshop/evolving-rl/acl2027')
  assert.equal(canDirGoBack(h), true)
  assert.equal(canDirGoForward(h), false)

  const back1 = stepDirHistory(h, -1)
  assert.equal(back1.path, '/Users/u/paper workshop/evolving-rl')
  h = back1.state
  assert.equal(canDirGoBack(h), true)
  assert.equal(canDirGoForward(h), true)

  // Pushing new branch clears forward tail
  h = pushDirHistory(h, '/Users/u/paper workshop/reference')
  assert.equal(canDirGoForward(h), false)
  assert.deepEqual(h.stack, [
    '/Users/u/paper workshop',
    '/Users/u/paper workshop/evolving-rl',
    '/Users/u/paper workshop/reference',
  ])

  // Forward at end is a no-op
  const noopFwd = stepDirHistory(h, 1)
  assert.equal(noopFwd.path, null)

  // Caps history at MAX_DIR_HISTORY
  for (let i = 0; i < MAX_DIR_HISTORY + 15; i += 1) {
    h = pushDirHistory(h, `/Users/u/dir-${i}`)
  }
  assert.equal(h.stack.length, MAX_DIR_HISTORY)
  assert.equal(h.index, MAX_DIR_HISTORY - 1)
})

test('resolvePreviewSearchMode: routes searchable types cleanly and disables non-text / unloaded / oversized files', () => {
  assert.equal(resolvePreviewSearchMode({ kind: 'pdf', viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: true }), 'pdf')
  assert.equal(resolvePreviewSearchMode({ kind: 'pdf', viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: false }), 'none')
  assert.equal(resolvePreviewSearchMode({ kind: 'pdf', viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: true, tooLarge: true }), 'none')

  assert.equal(resolvePreviewSearchMode({ kind: 'csv', viewMode: 'preview', canToggleSource: true, hasText: true, hasPdfContent: false }), 'csv')
  assert.equal(resolvePreviewSearchMode({ kind: 'csv', viewMode: 'source', canToggleSource: true, hasText: true, hasPdfContent: false }), 'text')

  assert.equal(resolvePreviewSearchMode({ kind: 'code', viewMode: 'preview', canToggleSource: false, hasText: true, hasPdfContent: false }), 'text')
  assert.equal(resolvePreviewSearchMode({ kind: 'text', viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: false }), 'none')
  assert.equal(resolvePreviewSearchMode({ kind: 'text', viewMode: 'preview', canToggleSource: false, hasText: true, hasPdfContent: false, binaryText: true }), 'none')

  for (const kind of ['markdown', 'json', 'html', 'ipynb', 'mermaid', 'svg'] as const) {
    assert.equal(resolvePreviewSearchMode({ kind, viewMode: 'preview', canToggleSource: true, hasText: true, hasPdfContent: false }), 'text-via-source')
    assert.equal(resolvePreviewSearchMode({ kind, viewMode: 'source', canToggleSource: true, hasText: true, hasPdfContent: false }), 'text')
  }

  for (const kind of ['image', 'audio', 'video', 'binary'] as const) {
    assert.equal(resolvePreviewSearchMode({ kind, viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: false }), 'none')
  }
})

test('hasOpenPreviewFindBar: yields fullscreen Escape when inline text or PDF find bar is visible', () => {
  const visible = {
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    getClientRects: () => [{ width: 220, height: 32 }],
  } as unknown as Element
  const hidden = {
    hasAttribute: (k: string) => k === 'hidden',
    getAttribute: () => null,
    closest: () => null,
    getClientRects: () => [],
  } as unknown as Element

  assert.equal(hasOpenPreviewFindBar({ querySelectorAll: () => [] } as unknown as Document), false)
  assert.equal(hasOpenPreviewFindBar({ querySelectorAll: () => [hidden] } as unknown as Document), false)
  assert.equal(hasOpenPreviewFindBar({ querySelectorAll: () => [hidden, visible] } as unknown as Document), true)
})

test('showRevealLabelKeyForOs & new file browser nav i18n keys are symmetric in zh and en', () => {
  const macKey = showRevealLabelKeyForOs('darwin')
  const winKey = showRevealLabelKeyForOs('win32')
  const linKey = showRevealLabelKeyForOs('linux')

  assert.equal(zhWorkbench[macKey], '在“访达”中显示')
  assert.equal(enWorkbench[macKey], 'Show in Finder')
  assert.equal(zhWorkbench[winKey], '在资源管理器中显示')
  assert.equal(enWorkbench[winKey], 'Show in File Explorer')
  assert.equal(zhWorkbench[linKey], '在文件管理器中显示')
  assert.equal(enWorkbench[linKey], 'Show in File Manager')
  for (const key of ['wb.preview.searchUnavailable', 'wb.fe.parentDir', 'wb.fe.dirBack', 'wb.fe.dirForward', 'wb.fe.siblingsMenu'] as const) {
    assert.ok(zhWorkbench[key], `zh missing ${key}`)
    assert.ok(enWorkbench[key], `en missing ${key}`)
  }
})

test('FilesTab SSR & wiring: stable breadcrumbs, sibling dropdowns, Back/Forward/Up nav, and preserved 3-icon cluster', async () => {
  const cacheRoot = join(WEB_ROOT, 'node_modules', '.cache')
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'aa-files-bar-test-'))
  try {
    const outFile = join(dir, 'bundle.mjs')
    await build({
      stdin: {
        contents: `
          import React from 'react'
          import { renderToStaticMarkup } from 'react-dom/server'
          import { FilesTab } from './src/features/inspector/FilesTab'
          export function renderPreviewBar(opts) {
            const filePath = opts?.filePath || '/Users/alice/paper workshop/evolving-rl/acl2027/main.pdf'
            const file = {
              path: filePath,
              text: '',
              eof: true,
              at: 1,
              source: 'browser',
              mimeType: filePath.endsWith('.md') ? 'text/markdown' : 'application/pdf',
              byteSize: 204800,
            }
            const store = {
              visible: true,
              tab: 'files',
              expanded: false,
              cacheKey: opts?.cacheKey || 'k1',
              files: [file],
              presented: [],
              changes: [],
              subagents: [],
              activePath: file.path,
              activeDiffPath: null,
              activeAcceptanceId: null,
              subagentReq: null,
              acceptanceReq: null,
              infoReq: 0,
              pendingDir: null,
              openFile: () => {},
              openPresented: () => {},
              reloadFile: () => {},
              closeFile: () => {},
              setActiveFile: () => {},
              listDirectory: async () => ({ ok: true, path: '/Users/alice/paper workshop', entries: [] }),
              downloadFile: async () => ({ ok: true, name: 'main.pdf' }),
              closePanel: () => {},
              setExpanded: () => {},
              openUrl: () => {},
            }
            return renderToStaticMarkup(
              React.createElement(FilesTab, {
                store,
                cwd: '/Users/alice/paper workshop',
                projectRoot: '/Users/alice/paper workshop',
                deviceId: 'dev_local',
                sessionId: 'ses_1',
                visible: true,
                entry: opts?.entry || { view: 'file', fileKey: file.path, path: file.path },
                canGoBack: Boolean(opts?.canGoBack),
                canGoForward: Boolean(opts?.canGoForward),
                treeOpen: Boolean(opts?.treeOpen),
              })
            )
          }
        `,
        resolveDir: WEB_ROOT,
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: outFile,
      external: ['react', 'react-dom', 'react-dom/server', 'lucide-react', '@tanstack/react-virtual', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-util-code-language', 'pdfjs-dist'],
      plugins: [
        {
          name: 'stub-css-and-store',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'css-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'css-stub' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg(\?.*)?$/ }, (args) => ({ path: args.path, namespace: 'svg-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'svg-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onResolve({ filter: /(?:\/lib\/i18n|^\.\/i18n)$/ }, (args) => ({ path: args.path, namespace: 'i18n-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'i18n-stub' }, () => ({
              contents: 'export function useT() { return (k) => k }; export function useLang() { return "zh" }',
              loader: 'js',
            }))
            b.onResolve({ filter: /(?:\/lib\/store|^\.\/store)$/ }, (args) => ({ path: args.path, namespace: 'store-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'store-stub' }, () => ({
              contents: 'export function useStore() { return { toast: () => {}, devices: [] } }; export function useOptionalStoreBox() { return null }',
              loader: 'js',
            }))
            b.onResolve({ filter: /\/viewers\/RichFilePreview$/ }, (args) => ({ path: args.path, namespace: 'rfp-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'rfp-stub' }, () => ({
              contents: 'import React from "react"; export function RichFilePreview() { return React.createElement("div", { "data-testid": "stub-preview" }) }',
              loader: 'js',
            }))
            b.onResolve({ filter: /\/ChangesTab$/ }, (args) => ({ path: args.path, namespace: 'chg-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'chg-stub' }, () => ({
              contents: 'export function ChangesTab() { return null }',
              loader: 'js',
            }))
            b.onResolve({ filter: /^\.\.\/\.\.\/ui$/ }, (args) => ({ path: args.path, namespace: 'ui-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'ui-stub' }, () => ({
              contents: 'export const cx = (...a) => a.filter(Boolean).join(" ")',
              loader: 'js',
            }))
          },
        },
      ],
    })

    const mod = await import(pathToFileURL(outFile).href)
    const directHtml: string = mod.renderPreviewBar({ canGoBack: true, canGoForward: false, treeOpen: true })

    // 1. Breadcrumb structure: paper workshop › evolving-rl › acl2027 › [PDF icon] main.pdf
    assert.ok(directHtml.includes('data-testid="files-breadcrumbs"'), 'renders breadcrumb nav')
    assert.ok(directHtml.includes('data-in-project="true"'), 'marks in-project file breadcrumbs')
    assert.ok(directHtml.includes('>paper workshop</button>'), 'renders clickable project root segment')
    assert.ok(directHtml.includes('>evolving-rl</button>'), 'renders clickable intermediate segment')
    assert.ok(directHtml.includes('>acl2027</button>'), 'renders clickable leaf directory segment')
    assert.ok(directHtml.includes('data-testid="files-breadcrumb-current"'), 'renders interactive current file button')
    assert.ok(directHtml.includes('aria-haspopup="menu"'), 'breadcrumb segments expose sibling dropdown semantics')
    assert.ok(directHtml.includes('is-pdf'), 'renders semantic red PDF icon for .pdf files')
    assert.ok(directHtml.includes('main.pdf'), 'renders current file name')

    // 2. Back / Forward / Up controls are ALWAYS present on file preview AND in directory tree header
    assert.ok(directHtml.includes('data-testid="files-nav-back"'), 'renders Back button on file preview bar')
    assert.ok(directHtml.includes('data-testid="files-nav-forward"'), 'renders Forward button on file preview bar')
    assert.ok(directHtml.includes('data-testid="files-nav-up"'), 'renders Up-to-parent button on file preview bar')
    assert.ok(directHtml.includes('data-testid="files-tree-back"'), 'renders directory Back button in tree header')
    assert.ok(directHtml.includes('data-testid="files-tree-forward"'), 'renders directory Forward button in tree header')
    assert.ok(directHtml.includes('data-testid="files-tree-up"'), 'renders directory Up button in tree header')
    assert.ok(directHtml.includes('data-testid="files-tree-breadcrumbs"'), 'renders stable breadcrumb bar in directory tree')

    // 3. Out-of-project file shows full path from `/`
    const outsideHtml: string = mod.renderPreviewBar({
      cacheKey: 'k2',
      filePath: '/tmp/external/notes/proposal.md',
    })
    assert.ok(outsideHtml.includes('data-in-project="false"'), 'marks out-of-project file breadcrumbs')
    assert.ok(outsideHtml.includes('>/</button>'), 'shows leading filesystem root `/` for out-of-project files')
    assert.ok(outsideHtml.includes('>tmp</button>'), 'shows full ancestor chain without dropping levels')
    assert.ok(outsideHtml.includes('>external</button>'))
    assert.ok(outsideHtml.includes('>notes</button>'))
    assert.ok(outsideHtml.includes('is-md'), 'renders crisp blue M↓ icon for Markdown files')

    // 4. Right-side cluster retains exact 3-icon toolbar (⋮ More, ↻ Refresh, ☰ Tree toggle)
    const rightStart = directHtml.indexOf('class="aa-files-bar-right"')
    const rightEnd = directHtml.indexOf('</div></div><div class="aa-files-stage"', rightStart)
    const rightSlice = directHtml.slice(rightStart, rightEnd > rightStart ? rightEnd : rightStart + 1600)
    const rightButtons = rightSlice.match(/<button\b/g) ?? []
    assert.equal(rightButtons.length, 3, `expected exactly 3 right-side toolbar buttons (More, Refresh, Tree), got ${rightButtons.length}`)
    assert.ok(rightSlice.includes('data-testid="files-preview-more-btn"'), 'has ⋮ More menu button')
    assert.ok(rightSlice.includes('data-testid="files-preview-refresh-btn"'), 'has ↻ Refresh button')
    assert.ok(rightSlice.includes('data-testid="files-toggle-tree"'), 'has ☰ Tree toggle button')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // Source invariants: zero capability loss, Escape/anchorEl menu hygiene, PDF/CSV search forwarding, and sibling dropdown wiring
  const filesSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/FilesTab.tsx'), 'utf8')
  const crumbSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/BreadcrumbBar.tsx'), 'utf8')
  const menuSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/FileContextMenu.tsx'), 'utf8')
  const pdfSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/viewers/PdfViewer.tsx'), 'utf8')
  const csvSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/viewers/CsvViewer.tsx'), 'utf8')

  const menuFnStart = filesSrc.indexOf('function buildPreviewOverflowMenuItems(')
  const menuFnEnd = filesSrc.indexOf('\nexport interface DirCacheEntry', menuFnStart)
  assert.ok(menuFnStart > 0 && menuFnEnd > menuFnStart, 'locates buildPreviewOverflowMenuItems slice')
  const overflowMenuSrc = filesSrc.slice(menuFnStart, menuFnEnd)

  for (const id of ["'copy-path'", "'download'", "'search'", "'reveal'", "'toggle-source'", "'copy-content'", "'open-newtab'"]) {
    assert.ok(overflowMenuSrc.includes(id), `preview overflow menu must retain capability ${id}`)
  }
  for (const removed of ["'toggle-fullscreen'", "'close-tab'", "'close-others'"]) {
    assert.ok(!overflowMenuSrc.includes(removed), `preview overflow menu must NOT include removed item ${removed}`)
  }
  assert.ok(menuSrc.includes('menu.anchorEl?.contains(target)'), 'FileContextMenu must ignore pointerdown on anchorEl to support clean toggle')
  assert.ok(menuSrc.includes("menu.align === 'right'"), 'FileContextMenu must support right-aligned viewport-clamped popover positioning')
  assert.ok(menuSrc.includes('ev.stopImmediatePropagation()'), 'FileContextMenu Escape must stop propagation so outer drawer/fullscreen stays open')
  assert.ok(menuSrc.includes("window.addEventListener('scroll', onScroll, true)"), 'FileContextMenu must dismiss on external container scroll')
  assert.ok(crumbSrc.includes('role="menu"'), 'BreadcrumbBar sibling dropdown must expose role="menu" for fullscreen Escape awareness')
  assert.ok(crumbSrc.includes('ev.stopImmediatePropagation()'), 'BreadcrumbBar Escape must stop propagation so fullscreen/drawer stays open')
  assert.ok(crumbSrc.includes('data-testid="breadcrumb-sibling-menu"'), 'BreadcrumbBar renders portaled sibling dropdown menu')
  assert.ok(crumbSrc.includes('is-current'), 'BreadcrumbBar highlights active sibling row')
  assert.ok(crumbSrc.includes('rebaseActiveItemPath'), 'BreadcrumbBar rebases activeItemPath when listDirectory returns symlink/canonical path')
  assert.ok(crumbSrc.includes('isImeEvent(ev)'), 'BreadcrumbBar guards Chinese/CJK IME composition on Escape/keyboard nav')
  assert.ok(crumbSrc.includes('new ResizeObserver'), 'BreadcrumbBar keeps trailing active filename in view when sidebar resizes narrower')
  assert.ok(overflowMenuSrc.includes('Boolean(file.attachmentId && !file.deviceId)'), 'overflow menu must fail-closed for Hub-hosted attachments without falling back to session deviceId')
  assert.ok(filesSrc.includes('activeFileForeignDevice'), 'FilesTab must disable breadcrumb tree jumps and baseDir inheritance for foreign-device files')
  assert.ok(filesSrc.includes('stableProjectRoot'), 'FilesTab must anchor breadcrumbs to stableProjectRoot rather than mutable browsing rootPath')
  assert.ok(filesSrc.includes('isTreeAtOrAboveActiveParent'), 'FilesTab top-bar Up button climbs continuously through ancestors without ping-ponging')
  assert.ok(filesSrc.includes('canTopBarBack'), 'FilesTab top-bar Back/Forward supports Hub directory history as well as file tab history')
  assert.ok(filesSrc.includes('modalScopeKey'), 'OrcaFilePreviewPane isolates modal history per session/cacheKey')
  const phoneDrawerSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/chat/PhoneFilesDrawer.tsx'), 'utf8')
  assert.ok(phoneDrawerSrc.includes('canGoBack={fileHistory.index > 0}') && phoneDrawerSrc.includes('onStepHistory={stepHistory}'), 'PhoneFilesDrawer wires Back/Forward history stack into mobile FilesTab')
  assert.ok(phoneDrawerSrc.includes('projectRoot={effectiveRepoPath}'), 'PhoneFilesDrawer passes stable projectRoot to mobile FilesTab')
  const wbCss = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/workbench.css'), 'utf8')
  assert.match(wbCss, /\.aa-crumb-dropdown\s*\{[^}]*z-index:\s*1260\b/, 'Breadcrumb sibling dropdown layers above InspectorAnnotationOverlay cards (1252)')
  assert.ok(pdfSrc.includes('findTriggerTick'), 'PdfViewer must wire external findTriggerTick from overflow menu Search')
  assert.ok(pdfSrc.includes("window.addEventListener('keydown', onEscape, true)"), 'PdfViewer Find-in-PDF must intercept Escape in capture phase without leaking to Overlay/fullscreen')
  assert.ok(csvSrc.includes('findTriggerTick'), 'CsvViewer must wire external findTriggerTick from overflow menu Search')
})
