import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error production runtime is plain ESM
import { runRgFallback } from '../runtime/rg-fallback.mjs'
// @ts-expect-error production runtime is plain ESM
import { NODE_RG_FALLBACK_SENTINEL, RG_FALLBACK_SCRIPT, attachRipgrepSubprocessFallback, ensureRipgrepSupport, findSystemRipgrep, resolvePackagedRipgrep } from '../runtime/ripgrep-shim.mjs'

function makeSearchFixture() {
  const root = mkdtempSync(join(tmpdir(), 'aa-rg-fallback-'))
  mkdirSync(join(root, 'projects', 'sub'), { recursive: true })
  mkdirSync(join(root, 'notes'), { recursive: true })
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(join(root, '.hidden-dir'), { recursive: true })

  const p1 = join(root, 'projects', 'alpha.md')
  const p2 = join(root, 'projects', 'sub', 'beta.md')
  const p3 = join(root, 'projects', 'ignore.txt')
  const n1 = join(root, 'notes', 'readme.md')
  const g1 = join(root, '.git', 'HEAD')
  const h1 = join(root, '.hidden-dir', 'secret.md')

  writeFileSync(p1, '# Alpha\nGoal: Build tag analyzer\nstatus: active\n', 'utf8')
  writeFileSync(p2, '# Beta\nSub-project notes\nGOAL: Ship parser\n', 'utf8')
  writeFileSync(p3, 'plain text file\n', 'utf8')
  writeFileSync(n1, '# General Notes\nGoal: Unrelated\n', 'utf8')
  writeFileSync(g1, 'ref: refs/heads/main\n', 'utf8')
  writeFileSync(h1, '# Hidden\nGoal: Hidden match\n', 'utf8')

  // Deterministic mtimes: beta.md newer than alpha.md
  utimesSync(p1, 1_700_000_000, 1_700_000_000)
  utimesSync(p2, 1_700_000_500, 1_700_000_500)
  utimesSync(n1, 1_700_000_100, 1_700_000_100)

  return { root }
}

test('rg-fallback supports DSH glob semantics (--files, --null, --glob, --sort=modified, .git exclusion)', () => {
  const { root } = makeSearchFixture()
  try {
    // 1) DSH glob pattern: projects/**/*.md with directory-pruning globs and --sort=modified / --sortr=modified
    const outAsc = runRgFallback(
      [
        '--no-config',
        '--files',
        '--null',
        '--sort=modified',
        '--no-ignore',
        '--hidden',
        '--glob=!**',
        '--glob={projects}/',
        '--glob=projects/**/*.md',
        '--glob=!.git/**',
      ],
      root,
    )
    assert.equal(outAsc.exitCode, 0, outAsc.stderr)
    const filesAsc = outAsc.stdout.split('\0').filter(Boolean)
    assert.deepEqual(filesAsc, ['projects/alpha.md', 'projects/sub/beta.md'])

    const outDesc = runRgFallback(
      [
        '--no-config',
        '--files',
        '--null',
        '--sortr=modified',
        '--no-ignore',
        '--hidden',
        '--glob=!**',
        '--glob={projects}/',
        '--glob=projects/**/*.md',
        '--glob=!.git/**',
      ],
      root,
    )
    assert.equal(outDesc.exitCode, 0, outDesc.stderr)
    const filesDesc = outDesc.stdout.split('\0').filter(Boolean)
    assert.deepEqual(filesDesc, ['projects/sub/beta.md', 'projects/alpha.md'])

    // 2) Hidden files skipped when --hidden is not passed
    const noHidden = runRgFallback(['--no-config', '--files', '--null', '--glob=**/*.md'], root)
    assert.equal(noHidden.exitCode, 0)
    const noHiddenFiles = noHidden.stdout.split('\0').filter(Boolean).sort()
    assert.deepEqual(noHiddenFiles, ['notes/readme.md', 'projects/alpha.md', 'projects/sub/beta.md'])

    // 3) No matches returns exitCode 1
    const none = runRgFallback(['--no-config', '--files', '--null', '--glob=does-not-exist/**/*.md'], root)
    assert.equal(none.exitCode, 1)
    assert.equal(none.stdout, '')

    // 4) Explicit target path after `--`
    const subOnly = runRgFallback(['--no-config', '--files', '--null', '--', 'projects/sub'], root)
    assert.equal(subOnly.exitCode, 0)
    const subFiles = subOnly.stdout.split('\0').filter(Boolean)
    assert.deepEqual(subFiles, ['projects/sub/beta.md'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rg-fallback supports DSH grep --json NDJSON records, inline (?i) flags, --glob, and invalid regex exitCode 2', () => {
  const { root } = makeSearchFixture()
  try {
    // 1) Case-insensitive grep via (?i) restricted to projects/**/*.md
    const res = runRgFallback(
      ['--no-config', '--json', '--regexp=(?i)goal:', '--glob=projects/**/*.md'],
      root,
    )
    assert.equal(res.exitCode, 0, res.stderr)
    const records = res.stdout
      .trim()
      .split('\n')
      .map((l: string) => JSON.parse(l))
    const matches = records.filter((r: any) => r.type === 'match')
    assert.equal(matches.length, 2)
    const paths = matches.map((m: any) => m.data.path.text).sort()
    assert.deepEqual(paths, ['projects/alpha.md', 'projects/sub/beta.md'])
    const alphaMatch = matches.find((m: any) => m.data.path.text === 'projects/alpha.md')
    assert.equal(alphaMatch.data.line_number, 2)
    assert.equal(alphaMatch.data.lines.text, 'Goal: Build tag analyzer\n')
    assert.equal(alphaMatch.data.submatches[0].match.text, 'Goal:')

    // 2) No match returns exitCode 1
    const miss = runRgFallback(['--no-config', '--json', '--regexp=nonexistent_token_xyz'], root)
    assert.equal(miss.exitCode, 1)

    // 3) Invalid regex returns exitCode 2 with ripgrep-compatible stderr
    const bad = runRgFallback(['--no-config', '--json', '--regexp=[unclosed'], root)
    assert.equal(bad.exitCode, 2)
    assert.match(bad.stderr, /regex parse error:/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rg-fallback CLI executes cleanly via process.execPath', () => {
  const { root } = makeSearchFixture()
  try {
    const stdout = execFileSync(
      process.execPath,
      [RG_FALLBACK_SCRIPT, '--no-config', '--files', '--null', '--glob=projects/**/*.md'],
      { cwd: root, encoding: 'utf8' },
    )
    const files = stdout.split('\0').filter(Boolean).sort()
    assert.deepEqual(files, ['projects/alpha.md', 'projects/sub/beta.md'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ensureRipgrepSupport node-fallback redirects @vscode/ripgrep and attachRipgrepSubprocessFallback rewrites sentinel argv', async () => {
  const { root } = makeSearchFixture()
  try {
    assert.equal(resolvePackagedRipgrep({ anchorPath: join(root, 'missing.js'), platform: 'freebsd', arch: 'riscv64' }), undefined)
    assert.equal(findSystemRipgrep({ env: { PATH: '' }, platform: 'win32' }), undefined)

    const status = ensureRipgrepSupport({ forceFallback: true })
    assert.equal(status.mode, 'node-fallback')
    assert.equal(status.rgPath, NODE_RG_FALLBACK_SENTINEL)

    // Dynamic ESM import of @vscode/ripgrep (the exact path used by @deepseek-ai/dsh-tool-fs-search)
    const mod = await import('@vscode/ripgrep' as string) as { rgPath: string }
    assert.equal(mod.rgPath, NODE_RG_FALLBACK_SENTINEL)

    // Verify attachRipgrepSubprocessFallback intercepts sentinel argv and leaves other commands untouched
    const calls: any[] = []
    const ctx = {
      subprocess: {
        spawn(spec: any) {
          calls.push(spec)
          return { ok: true, spec }
        },
      },
    }
    assert.equal(attachRipgrepSubprocessFallback(ctx, status), true)

    ctx.subprocess.spawn({
      argv: [NODE_RG_FALLBACK_SENTINEL, '--no-config', '--files', '--null', '--glob=projects/**/*.md'],
      cwd: root,
    })
    ctx.subprocess.spawn({ argv: ['echo', 'hello'], cwd: root })

    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0].argv, [
      process.execPath,
      RG_FALLBACK_SCRIPT,
      '--no-config',
      '--files',
      '--null',
      '--glob=projects/**/*.md',
    ])
    assert.deepEqual(calls[1].argv, ['echo', 'hello'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
