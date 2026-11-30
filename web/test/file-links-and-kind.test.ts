/**
 * Unit tests for Orca chat file-link normalization/resolution and multi-format viewer classification.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeMarkdownFileLinks,
  parseFileHrefFallback,
  parseFileUri,
  resolveChatFilePath,
} from '../src/features/chat/fileLinks.ts'
import {
  classifyFileKind,
  formatFileBytes,
  hasSourceToggle,
  isBinaryBytes,
  isBinaryViewerKind,
} from '../src/features/inspector/viewers/fileKind.ts'
import { detectCsvDelimiter, parseCsvTable } from '../src/features/inspector/viewers/csvParse.ts'

test('normalizeMarkdownFileLinks rewrites file:// and bare file:line links while skipping code fences', () => {
  const md = [
    'See [experiments/memory/README.md](file:///home/user/proj/experiments/memory/README.md) and [app.py](file:///home/user/proj/app.py#L42-L50).',
    'Also [notes.md](notes.md:18) and `inline [x](file:///ignored.md)` and `<file:///home/user/a.pdf>`.',
    '```md',
    '[fenced](file:///do/not/touch.md)',
    '```',
  ].join('\n')
  const out = normalizeMarkdownFileLinks(md)
  assert.match(out, /\[experiments\/memory\/README\.md\]\(\/home\/user\/proj\/experiments\/memory\/README\.md\)/)
  assert.match(out, /\[app\.py\]\(\/home\/user\/proj\/app\.py#L42\)/)
  assert.match(out, /\[notes\.md\]\(\.\/notes\.md:18\)/)
  assert.match(out, /`inline \[x\]\(file:\/\/\/ignored\.md\)`/)
  assert.match(out, /\[fenced\]\(file:\/\/\/do\/not\/touch\.md\)/)
})

test('parseFileUri and parseFileHrefFallback handle POSIX, Windows, spaces, and line fragments', () => {
  assert.deepEqual(parseFileUri('file:///home/user/my%20paper.pdf'), { path: '/home/user/my paper.pdf' })
  assert.deepEqual(parseFileUri('file:///home/user/a.py#L24-L30'), { path: '/home/user/a.py', line: 24 })
  assert.deepEqual(parseFileUri('file://localhost/Users/dev/x.ts:9:3'), { path: '/Users/dev/x.ts', line: 9 })
  assert.deepEqual(parseFileUri('file:///C:/repo/main.ts#L7'), { path: 'C:/repo/main.ts', line: 7 })
  assert.equal(parseFileUri('https://example.com/a.pdf'), undefined)
  assert.deepEqual(parseFileHrefFallback('experiments/memory/README.md#L12'), { path: 'experiments/memory/README.md', line: 12 })
  assert.equal(parseFileHrefFallback('https://example.com/doc'), undefined)
})

test('resolveChatFilePath resolves relative paths against cwd and bare filenames against session tool paths', () => {
  const cwd = '/home/user/projects/internal-action-rl'
  const knownPaths = [
    '/home/user/projects/internal-action-rl/src/env/textworld_env_cache.py',
    '/home/user/projects/internal-action-rl/configs/frozen_act_er.json',
    '/home/user/projects/internal-action-rl/icml2026/main.pdf',
  ]
  assert.deepEqual(
    resolveChatFilePath('experiments/memory/README.md', { cwd, knownPaths }),
    { path: '/home/user/projects/internal-action-rl/experiments/memory/README.md' },
  )
  assert.deepEqual(
    resolveChatFilePath('textworld_env_cache.py:42', { cwd, knownPaths }),
    { path: '/home/user/projects/internal-action-rl/src/env/textworld_env_cache.py', line: 42 },
  )
  assert.deepEqual(
    resolveChatFilePath('frozen_act_er.json', { cwd, knownPaths }),
    { path: '/home/user/projects/internal-action-rl/configs/frozen_act_er.json' },
  )
  assert.deepEqual(
    resolveChatFilePath('../project_handoff.md', { baseDir: `${cwd}/icml2026`, knownPaths }),
    { path: '/home/user/projects/internal-action-rl/project_handoff.md' },
  )
  assert.deepEqual(
    resolveChatFilePath('~/notes/todo.md', { cwd, knownPaths }),
    { path: '~/notes/todo.md' },
  )
})

test('classifyFileKind, isBinaryBytes, and parseCsvTable handle all Orca preview formats', () => {
  assert.deepEqual(classifyFileKind('/a/main.pdf'), { kind: 'pdf', mimeType: 'application/pdf' })
  assert.deepEqual(classifyFileKind('/a/fig.png'), { kind: 'image', mimeType: 'image/png' })
  assert.deepEqual(classifyFileKind('/a/logo.svg'), { kind: 'svg', mimeType: 'image/svg+xml' })
  assert.deepEqual(classifyFileKind('/a/clip.mp4'), { kind: 'video', mimeType: 'video/mp4' })
  assert.deepEqual(classifyFileKind('/a/voice.mp3'), { kind: 'audio', mimeType: 'audio/mpeg' })
  assert.equal(classifyFileKind('/a/results.csv').kind, 'csv')
  assert.equal(classifyFileKind('/a/exp.ipynb').kind, 'ipynb')
  assert.equal(classifyFileKind('/a/arch.mmd').kind, 'mermaid')
  assert.equal(classifyFileKind('/a/report.html').kind, 'html')
  assert.equal(classifyFileKind('/a/frozen_act_er.json').kind, 'json')
  assert.equal(classifyFileKind('/a/model.safetensors').kind, 'binary')
  assert.equal(isBinaryViewerKind('pdf'), true)
  assert.equal(isBinaryViewerKind('markdown'), false)
  assert.equal(hasSourceToggle('csv'), true)
  assert.equal(hasSourceToggle('pdf'), false)
  assert.equal(isBinaryBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00])), true)
  assert.equal(isBinaryBytes(new TextEncoder().encode('hello world\n中文\n')), false)
  assert.equal(formatFileBytes(1536), '1.5 KB')

  assert.equal(detectCsvDelimiter('a\tb\n1\t2\n', 'x.tsv'), '\t')
  const tbl = parseCsvTable('name,score\n"Alice, A",98.5\n"Bob ""B""",91\n', ',')
  assert.deepEqual(tbl.rows, [['name', 'score'], ['Alice, A', '98.5'], ['Bob "B"', '91']])
})
