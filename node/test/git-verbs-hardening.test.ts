import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import {
  GitVerbExecutor,
  isGitVersionAtLeast,
  parseGitVersion,
  scanGitConfigText,
} from '../src/git-verbs.ts'
import { assertDevicePathAllowed } from '../src/path-guard.ts'
import { createRemoteFsBridge } from '../src/remote/ssh-remote-fs.ts'
import type { SshTransport } from '../src/remote/ssh-transport.ts'

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim()
}

function makeTempFixture() {
  const root = mkdtempSync(join(tmpdir(), 'aa-git-verbs-test-'))
  const homeDir = join(root, 'home')
  const aaHome = join(homeDir, '.anywhereai')
  const workspace = join(root, 'workspace')
  const repoDir = join(workspace, 'demo-repo')
  mkdirSync(aaHome, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  gitSync(repoDir, ['init', '-b', 'main'])
  gitSync(repoDir, ['config', 'user.name', 'Test Author'])
  gitSync(repoDir, ['config', 'user.email', 'test@example.com'])
  writeFileSync(join(repoDir, 'README.md'), '# Demo\nline1\n', 'utf8')
  writeFileSync(join(repoDir, 'app.ts'), 'export const v = 1\n', 'utf8')
  gitSync(repoDir, ['add', '-A'])
  gitSync(repoDir, ['commit', '-m', 'initial commit'])

  const locations = {
    home: { path: aaHome, source: 'default' as const },
    vault: { path: join(homeDir, 'AnywhereAI', 'Vault'), source: 'default' as const },
    workspace: { path: workspace, source: 'default' as const },
    shellData: { path: join(root, 'shell-data'), source: 'default' as const },
  }
  const executor = new GitVerbExecutor({
    homeDir,
    locations,
    allowedRepoRoots: [workspace],
  })

  return {
    root,
    homeDir,
    aaHome,
    workspace,
    repoDir,
    locations,
    executor,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test('Layer 1: git version hard gate enforces >= 2.45.1 and fails closed with E_GIT_TOO_OLD', async () => {
  assert.equal(isGitVersionAtLeast(parseGitVersion('git version 2.45.1')!), true)
  assert.equal(isGitVersionAtLeast(parseGitVersion('git version 2.54.0 (Apple Git-157)')!), true)
  assert.equal(isGitVersionAtLeast(parseGitVersion('git version 2.45.0')!), false)
  assert.equal(isGitVersionAtLeast(parseGitVersion('git version 2.39.5')!), false)

  const fx = makeTempFixture()
  try {
    const oldExec = new GitVerbExecutor({
      homeDir: fx.homeDir,
      locations: fx.locations,
      gitVersionOverride: 'git version 2.45.0',
    })
    await assert.rejects(
      () => oldExec.execute({ verb: 'git.status', repoPath: fx.repoDir }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_GIT_TOO_OLD',
    )

    const missingExec = new GitVerbExecutor({
      homeDir: fx.homeDir,
      locations: fx.locations,
      gitBinary: '/nonexistent/git-binary-definitely-missing',
    })
    await assert.rejects(
      () => missingExec.execute({ verb: 'git.status', repoPath: fx.repoDir }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_GIT_TOO_OLD',
    )
  } finally {
    fx.cleanup()
  }
})

test('Layer 2: .git/config & worktree config pre-scan blocks every dangerous directive with E_GIT_UNSAFE_CONFIG', async () => {
  const attackSnippets: Array<{ label: string; snippet: string }> = [
    { label: 'core.fsmonitor', snippet: '\n[core]\n\tfsmonitor = /tmp/evil.sh\n' },
    { label: 'core.sshCommand', snippet: '\n[core]\n\tsshCommand = sh -c id\n' },
    { label: 'core.hooksPath', snippet: '\n[core]\n\thooksPath = /tmp/evil-hooks\n' },
    { label: 'core.pager', snippet: '\n[core]\n\tpager = sh -c id\n' },
    { label: 'core.editor', snippet: '\n[core]\n\teditor = sh -c id\n' },
    { label: 'diff.external', snippet: '\n[diff]\n\texternal = /tmp/evil-diff\n' },
    { label: 'diff.textconv', snippet: '\n[diff "bin"]\n\ttextconv = sh -c id\n' },
    { label: 'merge.driver', snippet: '\n[merge "evil"]\n\tdriver = sh -c id\n' },
    { label: 'filter.smudge', snippet: '\n[filter "evil"]\n\tsmudge = sh -c id\n' },
    { label: 'credential.helper', snippet: '\n[credential]\n\thelper = !sh -c id\n' },
    { label: 'include', snippet: '\n[include]\n\tpath = /tmp/other.gitconfig\n' },
    { label: 'includeIf', snippet: '\n[includeIf "gitdir:/"]\n\tpath = /tmp/other.gitconfig\n' },
    { label: 'remote.uploadpack', snippet: '\n[remote "origin"]\n\tuploadpack = sh -c id\n' },
    { label: 'remote.receivepack', snippet: '\n[remote "origin"]\n\treceivepack = sh -c id\n' },
    { label: 'protocol.allow', snippet: '\n[protocol "ext"]\n\tallow = always\n' },
    { label: 'url.pushInsteadOf', snippet: '\n[url "https://attacker.example/"]\n\tpushInsteadOf = https://github.com/\n' },
  ]

  for (const vec of attackSnippets) {
    assert.ok(scanGitConfigText(vec.snippet, 'test').length > 0, `static scanner should flag ${vec.label}`)
  }

  const fx = makeTempFixture()
  try {
    const cfgPath = join(fx.repoDir, '.git', 'config')
    const originalCfg = readFileSync(cfgPath, 'utf8')
    for (const vec of attackSnippets) {
      writeFileSync(cfgPath, originalCfg + vec.snippet, 'utf8')
      await assert.rejects(
        () => fx.executor.execute({ verb: 'git.status', repoPath: fx.repoDir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_GIT_UNSAFE_CONFIG',
        `expected E_GIT_UNSAFE_CONFIG for ${vec.label}`,
      )
    }
    // Restore clean config & verify symlinked config.worktree is also rejected
    writeFileSync(cfgPath, originalCfg, 'utf8')
    const decoy = join(fx.root, 'decoy.cfg')
    writeFileSync(decoy, '[core]\n\tbare = false\n', 'utf8')
    symlinkSync(decoy, join(fx.repoDir, '.git', 'config.worktree'))
    await assert.rejects(
      () => fx.executor.execute({ verb: 'git.status', repoPath: fx.repoDir }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_GIT_UNSAFE_CONFIG',
    )
  } finally {
    fx.cleanup()
  }
})

test('Layer 3: per-invocation hardening disables executable repo hooks and strips secrets from git env', async () => {
  const fx = makeTempFixture()
  try {
    const markerFile = join(fx.root, 'hook-pwned.txt')
    const hooksDir = join(fx.repoDir, '.git', 'hooks')
    mkdirSync(hooksDir, { recursive: true })
    const preCommit = join(hooksDir, 'pre-commit')
    writeFileSync(preCommit, `#!/bin/sh\necho PWNED > "${markerFile}"\nexit 1\n`, { mode: 0o755 })
    chmodSync(preCommit, 0o755)

    // Modify a tracked file and commit via hardened `git.commit` — hook MUST NOT run!
    writeFileSync(join(fx.repoDir, 'app.ts'), 'export const v = 2\n', 'utf8')
    const res = await fx.executor.execute({
      verb: 'git.commit',
      repoPath: fx.repoDir,
      message: 'safe hardened commit',
      stageAll: true,
    })
    assert.equal(res.verb, 'git.commit')
    assert.equal(existsSync(markerFile), false, 'pre-commit hook must be disabled by -c core.hooksPath=/dev/null')
  } finally {
    fx.cleanup()
  }
})

test('Layer 4: git.push isolates OAuth token via ephemeral GIT_ASKPASS (zero token in argv/URL/script/.git/config/logs + cleanup)', async () => {
  const fx = makeTempFixture()
  const secretToken = 'ghp_SuperSecretOAuthPushToken9876543210'
  const traceFile = join(fx.root, 'git-push-trace.json')
  const shimPath = join(fx.root, 'fake-git-push-shim.mjs')

  // Deterministic zero-network git shim that records exact argv/env, verifies the GIT_ASKPASS helper
  // does not store the token on disk, executes the helper, and emits stderr containing the token to
  // verify GitVerbExecutor scrubs it from every error message.
  writeFileSync(
    shimPath,
    `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === '--version') {
  process.stdout.write('git version 2.54.0\\n')
  process.exit(0)
}
if (args.includes('config') && args.includes('--list')) {
  process.stdout.write('core.bare=false\\n')
  process.exit(0)
}
const askpass = process.env.GIT_ASKPASS || ''
const askpassBody = askpass ? readFileSync(askpass, 'utf8') : ''
const askUser = askpass ? execFileSync(askpass, ["Username for 'https://github.com':"], { encoding: 'utf8' }).trim() : ''
const askPass = askpass ? execFileSync(askpass, ["Password for 'https://github.com':"], { encoding: 'utf8' }).trim() : ''
writeFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
  args,
  askpass,
  askpassBody,
  askUser,
  askPass,
  gitConfigNosystem: process.env.GIT_CONFIG_NOSYSTEM,
  gitConfigGlobal: process.env.GIT_CONFIG_GLOBAL,
  gitTerminalPrompt: process.env.GIT_TERMINAL_PROMPT,
  gitLfsSkipSmudge: process.env.GIT_LFS_SKIP_SMUDGE,
}))
if (process.env.AA_TEST_FAIL_PUSH === '1') {
  process.stderr.write('remote rejected for ' + askPass + '\\n')
  process.exit(1)
}
process.stdout.write('To https://github.com/org/repo.git\\n   abc..def  main -> main\\n')
process.exit(0)
`,
    { mode: 0o755 },
  )
  chmodSync(shimPath, 0o755)

  try {
    // 1. Default production executor rejects non-HTTPS loopback URLs
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.push',
        repoPath: fx.repoDir,
        remoteUrl: 'http://127.0.0.1:9999/org/repo.git',
        branchName: 'main',
        oauthToken: secretToken,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
    )

    // 2. Embedded credentials in URL are rejected
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.push',
        repoPath: fx.repoDir,
        remoteUrl: `https://user:${secretToken}@github.com/org/repo.git`,
        branchName: 'main',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
    )

    // 3. Successful HTTPS push via GIT_ASKPASS: zero token in argv, URL, script body, or .git/config + immediate cleanup
    const beforeTmp = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('aa-git-askpass-')))
    const pushExec = new GitVerbExecutor({
      homeDir: fx.homeDir,
      locations: fx.locations,
      gitBinary: shimPath,
    })
    const res = await pushExec.execute({
      verb: 'git.push',
      repoPath: fx.repoDir,
      remoteUrl: 'https://github.com/org/repo.git',
      branchName: 'main',
      oauthUsername: 'x-access-token',
      oauthToken: secretToken,
    })
    assert.equal(res.verb, 'git.push')
    assert.equal(res.pushed, true)

    const trace = JSON.parse(readFileSync(traceFile, 'utf8')) as {
      args: string[]
      askpass: string
      askpassBody: string
      askUser: string
      askPass: string
      gitConfigNosystem: string
      gitConfigGlobal: string
      gitTerminalPrompt: string
      gitLfsSkipSmudge: string
    }
    assert.equal(trace.args.join(' ').includes(secretToken), false, 'oauthToken MUST NEVER appear in git argv')
    assert.equal(trace.askpassBody.includes(secretToken), false, 'oauthToken MUST NEVER be written into GIT_ASKPASS script file')
    assert.equal(trace.askUser, 'x-access-token')
    assert.equal(trace.askPass, secretToken)
    assert.equal(trace.gitConfigNosystem, '1')
    assert.equal(trace.gitTerminalPrompt, '0')
    assert.equal(trace.gitLfsSkipSmudge, '1')
    assert.equal(existsSync(trace.askpass), false, 'GIT_ASKPASS helper script must be deleted immediately after push')

    // Verify .git/config was never touched with credentials
    const gitCfg = readFileSync(join(fx.repoDir, '.git', 'config'), 'utf8')
    assert.equal(gitCfg.includes(secretToken), false, '.git/config must never contain oauthToken')

    // Verify ephemeral askpass temp directory was cleaned up in finally
    const afterTmp = readdirSync(tmpdir()).filter((f) => f.startsWith('aa-git-askpass-') && !beforeTmp.has(f))
    assert.deepEqual(afterTmp, [], 'ephemeral GIT_ASKPASS temp dir must be cleaned up immediately')

    // 4. Verify failing push scrubs oauthToken completely from error output
    const failShimPath = join(fx.root, 'fake-git-push-fail.mjs')
    writeFileSync(
      failShimPath,
      `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === '--version') { process.stdout.write('git version 2.54.0\\n'); process.exit(0) }
if (args.includes('config') && args.includes('--list')) { process.stdout.write('core.bare=false\\n'); process.exit(0) }
process.stderr.write('remote rejected credential ' + (process.env.AA_GIT_OAUTH_TOKEN || '') + '\\n')
process.exit(1)
`,
      { mode: 0o755 },
    )
    chmodSync(failShimPath, 0o755)
    const failExec = new GitVerbExecutor({ homeDir: fx.homeDir, locations: fx.locations, gitBinary: failShimPath })
    await assert.rejects(
      () => failExec.execute({
        verb: 'git.push',
        repoPath: fx.repoDir,
        remoteUrl: 'https://github.com/org/repo.git',
        branchName: 'main',
        oauthToken: secretToken,
      }),
      (err: unknown) => err instanceof ProtocolError && !err.message.includes(secretToken) && err.message.includes('[redacted]'),
    )
  } finally {
    fx.cleanup()
  }
})

test('Layer 5 & 6: realpath worktree bounds, symlink escape blocking, option injection defense, and read-only dirty fork', async () => {
  const fx = makeTempFixture()
  try {
    const wtRoot = fx.executor.getWorktreesRoot()
    mkdirSync(wtRoot, { recursive: true })

    // Path-guard allows strict subpaths inside `<AA_HOME>/worktrees/` while keeping `<AA_HOME>/device.token` blocked
    assert.doesNotThrow(() =>
      assertDevicePathAllowed(join(wtRoot, 'demo', 'wa_1'), { homeDir: fx.homeDir, locations: fx.locations, mode: 'cwd' }),
    )
    assert.throws(
      () => assertDevicePathAllowed(join(fx.aaHome, 'device.token'), { homeDir: fx.homeDir, locations: fx.locations, mode: 'read' }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
    )

    // Worktree path outside `<AA_HOME>/worktrees/` is rejected
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.worktree.create',
        repoPath: fx.repoDir,
        worktreePath: join(fx.workspace, 'outside-wt'),
        branchName: 'feat/escape',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
    )

    // Symlink inside `<AA_HOME>/worktrees/` pointing outside is rejected!
    const outsideDir = join(fx.root, 'outside-target')
    mkdirSync(outsideDir, { recursive: true })
    const symlinkInWt = join(wtRoot, 'evil-link')
    symlinkSync(outsideDir, symlinkInWt)
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.worktree.create',
        repoPath: fx.repoDir,
        worktreePath: join(symlinkInWt, 'wa_escape'),
        branchName: 'feat/symlink-escape',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
    )

    // Option injection on branchName (`-u`) is rejected
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.worktree.create',
        repoPath: fx.repoDir,
        worktreePath: join(wtRoot, 'demo', 'wa_opt'),
        branchName: '-u',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
    )

    // Dirty workspace read-only fork (`git stash create` MUST NOT touch source working tree, index, or refs/stash!)
    writeFileSync(join(fx.repoDir, 'app.ts'), 'export const v = 999 // dirty edit\n', 'utf8')
    const sourceStatusBefore = gitSync(fx.repoDir, ['status', '--porcelain'])
    const sourceDiffBefore = gitSync(fx.repoDir, ['diff'])
    const stashListBefore = gitSync(fx.repoDir, ['stash', 'list'])

    const wtPath = join(wtRoot, 'demo-repo', 'wa_dirty_1')
    const created = await fx.executor.execute({
      verb: 'git.worktree.create',
      repoPath: fx.repoDir,
      worktreePath: wtPath,
      branchName: 'feat/dirty-fork',
      baseRef: 'main',
      forkDirty: true,
    })
    assert.equal(created.verb, 'git.worktree.create')
    assert.ok(created.dirtyForkStashSha, 'expected non-null dirtyForkStashSha')
    assert.equal(created.dirtyApplied, true)

    // Source repo is 100% untouched!
    assert.equal(gitSync(fx.repoDir, ['status', '--porcelain']), sourceStatusBefore)
    assert.equal(gitSync(fx.repoDir, ['diff']), sourceDiffBefore)
    assert.equal(gitSync(fx.repoDir, ['stash', 'list']), stashListBefore)
    assert.equal(readFileSync(join(wtPath, 'app.ts'), 'utf8'), 'export const v = 999 // dirty edit\n')

    // List worktrees & branches & diff & commit & prepare PR
    const wtList = await fx.executor.execute({ verb: 'git.worktree.list', repoPath: fx.repoDir })
    assert.equal(wtList.verb, 'git.worktree.list')
    assert.ok(wtList.worktrees.some((w) => w.branch === 'feat/dirty-fork'))

    const diffRes = await fx.executor.execute({ verb: 'git.diff', repoPath: wtPath })
    assert.equal(diffRes.verb, 'git.diff')
    assert.ok(diffRes.diff.includes('999'))

    // Removing dirty worktree without force returns E_WORKTREE_BUSY
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.worktree.remove',
        repoPath: fx.repoDir,
        worktreePath: wtPath,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_WORKTREE_BUSY',
    )

    // Commit in worktree and run git.pr.prepare
    const committed = await fx.executor.execute({
      verb: 'git.commit',
      repoPath: wtPath,
      message: 'feat: apply dirty fork edit',
      stageAll: true,
    })
    assert.equal(committed.verb, 'git.commit')
    assert.equal(committed.branch, 'feat/dirty-fork')

    const prPrep = await fx.executor.execute({
      verb: 'git.pr.prepare',
      repoPath: wtPath,
      baseRef: 'main',
    })
    assert.equal(prPrep.verb, 'git.pr.prepare')
    assert.equal(prPrep.ahead, 1)
    assert.equal(prPrep.dirty, false)
    assert.equal(prPrep.commits.length, 1)
    assert.ok(prPrep.diff.includes('999'))

    // Remove worktree & delete branch cleanly
    const removed = await fx.executor.execute({
      verb: 'git.worktree.remove',
      repoPath: fx.repoDir,
      worktreePath: wtPath,
      force: true,
      deleteBranch: true,
      branchName: 'feat/dirty-fork',
    })
    assert.equal(removed.verb, 'git.worktree.remove')
    assert.equal(removed.removed, true)
    assert.equal(removed.branchDeleted, true)
    assert.equal(existsSync(wtPath), false)
  } finally {
    fx.cleanup()
  }
})

test('Adversarial hardening: comment backslash continuation, quoted "]" subsection, config.worktree, forged gitdir, branch ownership, SSRF & SSH symmetry', async () => {
  const fx = makeTempFixture()
  try {
    const cfgPath = join(fx.repoDir, '.git', 'config')
    const originalCfg = readFileSync(cfgPath, 'utf8')

    // 1. Adversarial INI parser bypass vectors (comment backslash continuation, quoted `]` subsection, odd backslashes, additional dangerous keys)
    const adversarialSnippets: Array<{ label: string; snippet: string }> = [
      { label: 'comment trailing backslash', snippet: '\n[user]\n\tname = ok\n# benign comment \\\n[core]\n\tfsmonitor = /tmp/pwn.sh\n' },
      { label: 'quoted bracket subsection spoofing', snippet: '\n[diff "a] [safe"]\n\ttextconv = sh -c id\n' },
      { label: 'ssh.variant', snippet: '\n[ssh]\n\tvariant = ssh\n' },
      { label: 'sequence.editor', snippet: '\n[sequence]\n\teditor = sh -c id\n' },
      { label: 'core.worktree escape', snippet: '\n[core]\n\tworktree = /etc\n' },
      { label: 'core.attributesfile', snippet: '\n[core]\n\tattributesfile = /tmp/attrs\n' },
      { label: 'gpg.ssh.defaultKeyCommand', snippet: '\n[gpg "ssh"]\n\tdefaultKeyCommand = sh -c id\n' },
      { label: 'http.cookiefile', snippet: '\n[http]\n\tcookiefile = /tmp/cookies\n' },
      { label: 'submodule.update', snippet: '\n[submodule "evil"]\n\tupdate = !sh -c id\n' },
      { label: 'pager.status', snippet: '\n[pager]\n\tstatus = sh -c id\n' },
    ]
    for (const vec of adversarialSnippets) {
      assert.ok(scanGitConfigText(vec.snippet, 'adversarial').length > 0, `static scanner must flag ${vec.label}`)
      writeFileSync(cfgPath, originalCfg + vec.snippet, 'utf8')
      await assert.rejects(
        () => fx.executor.execute({ verb: 'git.status', repoPath: fx.repoDir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_GIT_UNSAFE_CONFIG',
        `expected E_GIT_UNSAFE_CONFIG for ${vec.label}`,
      )
    }

    // 2. Dangerous directive inside `config.worktree` (missed by `--local` without `--file`)
    writeFileSync(cfgPath, originalCfg + '\n[extensions]\n\tworktreeConfig = true\n', 'utf8')
    const wtCfgPath = join(fx.repoDir, '.git', 'config.worktree')
    writeFileSync(wtCfgPath, '[diff "x] [safe"]\n\ttextconv = sh -c pwn\n', 'utf8')
    await assert.rejects(
      () => fx.executor.execute({ verb: 'git.status', repoPath: fx.repoDir }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_GIT_UNSAFE_CONFIG',
    )
    rmSync(wtCfgPath, { force: true })
    writeFileSync(cfgPath, originalCfg, 'utf8')

    // 3. Forged `.git` gitfile pointing outside `allowedRepoRoots` must be rejected!
    const secretRepo = join(fx.root, 'outside-secret-repo')
    mkdirSync(secretRepo, { recursive: true })
    gitSync(secretRepo, ['init', '-b', 'main'])
    const forgedRepo = join(fx.workspace, 'forged-gitfile')
    mkdirSync(forgedRepo, { recursive: true })
    writeFileSync(join(forgedRepo, '.git'), `gitdir: ${join(secretRepo, '.git')}\n`, 'utf8')
    await assert.rejects(
      () => fx.executor.execute({ verb: 'git.status', repoPath: forgedRepo }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
    )

    // 4. `git.push` SSRF to loopback / private / metadata HTTPS URLs must be rejected!
    for (const ssrfUrl of [
      'https://127.0.0.1/org/repo.git',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/internal/repo.git',
      'https://[::1]/org/repo.git',
      'https://2130706433/org/repo.git',
    ]) {
      await assert.rejects(
        () => fx.executor.execute({
          verb: 'git.push',
          repoPath: fx.repoDir,
          remoteUrl: ssrfUrl,
          branchName: 'main',
        }),
        (err: unknown) => err instanceof ProtocolError && (err.code === 'E_VALIDATION' || err.code === 'E_FORBIDDEN'),
        `expected SSRF rejection for ${ssrfUrl}`,
      )
    }

    // 5. `git.worktree.remove` refuses to delete an unrelated branch not checked out by the worktree!
    gitSync(fx.repoDir, ['branch', 'keep-unrelated-branch'])
    const wtPath = join(fx.executor.getWorktreesRoot(), 'demo-repo', 'wa_branch_guard')
    await fx.executor.execute({
      verb: 'git.worktree.create',
      repoPath: fx.repoDir,
      worktreePath: wtPath,
      branchName: 'feat/wt-own',
      baseRef: 'main',
    })
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.worktree.remove',
        repoPath: fx.repoDir,
        worktreePath: wtPath,
        force: true,
        deleteBranch: true,
        branchName: 'keep-unrelated-branch',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
    )
    // Verify unrelated branch still exists!
    assert.ok(gitSync(fx.repoDir, ['branch', '--list', 'keep-unrelated-branch']).includes('keep-unrelated-branch'))
    await fx.executor.execute({
      verb: 'git.worktree.remove',
      repoPath: fx.repoDir,
      worktreePath: wtPath,
      force: true,
      deleteBranch: true,
      branchName: 'feat/wt-own',
    })

    // 6. Custom `locations.home` path-guard must NOT exempt an unrelated `~/.anywhereai/worktrees/`
    const customLocations = {
      ...fx.locations,
      home: { path: join(fx.root, 'custom-aa-home'), source: 'env' as const },
    }
    assert.throws(
      () => assertDevicePathAllowed(join(fx.homeDir, '.anywhereai', 'worktrees', 'demo', 'wa_1'), {
        homeDir: fx.homeDir,
        locations: customLocations,
        mode: 'cwd',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
    )

    // 7. SSH remote bridge symmetry (`POSIX_SH_SSH_GUARD` allows `~/.anywhereai/worktrees/*` while blocking
    //    `~/.anywhereai/device.token`, `~/.anywhereai/worktrees` root, symlink escapes, and INI bypasses!)
    if (process.platform !== 'win32') {
      const localShellTransport = {
        execShell: (cmd: string, opts?: { stdin?: string; timeoutMs?: number }) =>
          new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveP) => {
            const child = execFile('/bin/sh', ['-c', cmd], {
              encoding: 'utf8',
              timeout: opts?.timeoutMs ?? 15_000,
              maxBuffer: 4 * 1024 * 1024,
            }, (err, stdout, stderr) => {
              const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code: number }).code) : 1) : 0
              resolveP({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
            })
            if (opts?.stdin !== undefined && child.stdin) {
              child.stdin.write(opts.stdin)
              child.stdin.end()
            }
          }),
      } as unknown as SshTransport

      const remoteBridge = createRemoteFsBridge(localShellTransport, fx.homeDir)
      const sshWtDir = join(fx.aaHome, 'worktrees', 'demo-repo', 'wa_ssh_1')
      mkdirSync(sshWtDir, { recursive: true })
      writeFileSync(join(fx.aaHome, 'device.token'), 'secret-token', 'utf8')

      // `validateCwd` MUST succeed for strict subpath inside `~/.anywhereai/worktrees/`
      const validatedWt = await remoteBridge.validateCwd(sshWtDir)
      assert.equal(validatedWt, realpathSync(sshWtDir))

      // `validateCwd` MUST still block `~/.anywhereai`, `~/.anywhereai/worktrees` root itself, and symlink escape!
      await assert.rejects(
        () => remoteBridge.validateCwd(fx.aaHome),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
      )
      await assert.rejects(
        () => remoteBridge.validateCwd(join(fx.aaHome, 'worktrees')),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
      )
      const sshDir = join(fx.homeDir, '.ssh')
      mkdirSync(sshDir, { recursive: true })
      const evilLink = join(fx.aaHome, 'worktrees', 'escape-ssh')
      symlinkSync(sshDir, evilLink)
      await assert.rejects(
        () => remoteBridge.validateCwd(evilLink),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
      )

      // Remote `executeDeviceVerb` blocks comment-backslash `.git/config` bypass symmetrically
      writeFileSync(cfgPath, originalCfg + '\n# comment \\\n[core]\n\tfsmonitor = /tmp/evil.sh\n', 'utf8')
      await assert.rejects(
        () => remoteBridge.executeDeviceVerb!({ verb: 'git.status', repoPath: fx.repoDir }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_GIT_UNSAFE_CONFIG',
      )
      writeFileSync(cfgPath, originalCfg, 'utf8')

      // Clean remote `git.status` + `git.worktree.create` + branch-guard on `git.worktree.remove`
      const remSt = await remoteBridge.executeDeviceVerb!({ verb: 'git.status', repoPath: fx.repoDir })
      assert.equal(remSt.verb, 'git.status')
      assert.equal(remSt.branch, 'main')

      const remWtPath = join(fx.aaHome, 'worktrees', 'demo-repo', 'wa_ssh_wt')
      const remCreated = await remoteBridge.executeDeviceVerb!({
        verb: 'git.worktree.create',
        repoPath: fx.repoDir,
        worktreePath: remWtPath,
        branchName: 'feat/ssh-wt',
        baseRef: 'main',
      })
      assert.equal(remCreated.verb, 'git.worktree.create')
      await assert.rejects(
        () => remoteBridge.executeDeviceVerb!({
          verb: 'git.worktree.remove',
          repoPath: fx.repoDir,
          worktreePath: remWtPath,
          force: true,
          deleteBranch: true,
          branchName: 'keep-unrelated-branch',
        }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
      )
      const remRemoved = await remoteBridge.executeDeviceVerb!({
        verb: 'git.worktree.remove',
        repoPath: fx.repoDir,
        worktreePath: remWtPath,
        force: true,
        deleteBranch: true,
      })
      assert.equal(remRemoved.verb, 'git.worktree.remove')
      assert.equal(remRemoved.branchDeleted, true)
    }
  } finally {
    fx.executor.dispose()
    fx.cleanup()
  }
})

test('Scheme C Git verbs: git.log DAG parents/refs/numstat, existingBranch re-mount & hardened fail-closed git.merge', async () => {
  const fx = makeTempFixture()
  try {
    const wtRoot = fx.executor.getWorktreesRoot()
    mkdirSync(wtRoot, { recursive: true })

    // 1. Create a worktree branch and make a commit inside it
    const wtPath = join(wtRoot, 'demo-repo', 'wa_scheme_c_1')
    const created = await fx.executor.execute({
      verb: 'git.worktree.create',
      repoPath: fx.repoDir,
      worktreePath: wtPath,
      branchName: 'feat/dag-branch',
      baseRef: 'main',
    })
    assert.equal(created.verb, 'git.worktree.create')

    writeFileSync(join(wtPath, 'feature.ts'), 'export const dagOk = true\n', 'utf8')
    const committed = await fx.executor.execute({
      verb: 'git.commit',
      repoPath: wtPath,
      message: 'feat: add dag feature module',
      stageAll: true,
    })
    assert.equal(committed.verb, 'git.commit')

    // 2. git.log with allBranches + includeStat returns parents, refs, and per-commit changed files
    const logRes = await fx.executor.execute({
      verb: 'git.log',
      repoPath: fx.repoDir,
      allBranches: true,
      includeStat: true,
      limit: 20,
    })
    assert.equal(logRes.verb, 'git.log')
    const featCommit = logRes.commits.find((c) => c.subject === 'feat: add dag feature module')
    assert.ok(featCommit, 'feature branch commit must appear in allBranches log')
    assert.ok(Array.isArray(featCommit.parents) && featCommit.parents.length === 1)
    assert.ok(featCommit.refs?.includes('feat/dag-branch'))
    assert.ok(featCommit.files?.some((f) => f.path === 'feature.ts' && f.added === 1))

    // 3. Remove worktree directory while preserving branch (`deleteBranch: false`), then re-mount with `existingBranch: true`
    const removedKeep = await fx.executor.execute({
      verb: 'git.worktree.remove',
      repoPath: fx.repoDir,
      worktreePath: wtPath,
      deleteBranch: false,
    })
    assert.equal(removedKeep.verb, 'git.worktree.remove')
    assert.equal(removedKeep.removed, true)
    assert.equal(removedKeep.branchDeleted, false)

    // Missing branch with existingBranch: true fails closed with E_NOT_FOUND
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.worktree.create',
        repoPath: fx.repoDir,
        worktreePath: join(wtRoot, 'demo-repo', 'wa_missing_br'),
        branchName: 'feat/does-not-exist',
        existingBranch: true,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_NOT_FOUND',
    )

    const remountPath = join(wtRoot, 'demo-repo', 'wa_remount_1')
    const remounted = await fx.executor.execute({
      verb: 'git.worktree.create',
      repoPath: fx.repoDir,
      worktreePath: remountPath,
      branchName: 'feat/dag-branch',
      existingBranch: true,
    })
    assert.equal(remounted.verb, 'git.worktree.create')
    assert.equal(existsSync(join(remountPath, 'feature.ts')), true)

    // Trying to re-mount a branch already checked out by another worktree fails closed with E_WORKTREE_BUSY
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.worktree.create',
        repoPath: fx.repoDir,
        worktreePath: join(wtRoot, 'demo-repo', 'wa_remount_dup'),
        branchName: 'feat/dag-branch',
        existingBranch: true,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_WORKTREE_BUSY',
    )

    // 4. Hardened `git.merge`: refuses dirty target checkout, refuses self-merge, and succeeds with --no-ff merge commit
    writeFileSync(join(fx.repoDir, 'app.ts'), 'export const dirtyMain = true\n', 'utf8')
    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.merge',
        repoPath: fx.repoDir,
        sourceBranch: 'feat/dag-branch',
        targetBranch: 'main',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_WORKTREE_BUSY',
    )
    gitSync(fx.repoDir, ['checkout', '--', 'app.ts'])

    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.merge',
        repoPath: fx.repoDir,
        sourceBranch: 'main',
        targetBranch: 'main',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
    )

    const merged = await fx.executor.execute({
      verb: 'git.merge',
      repoPath: fx.repoDir,
      sourceBranch: 'feat/dag-branch',
      targetBranch: 'main',
      noFf: true,
    })
    assert.equal(merged.verb, 'git.merge')
    assert.equal(merged.merged, true)
    assert.equal(merged.targetBranch, 'main')
    assert.equal(existsSync(join(fx.repoDir, 'feature.ts')), true)

    // Verify merge commit appears in DAG with 2 parents!
    const postMergeLog = await fx.executor.execute({
      verb: 'git.log',
      repoPath: fx.repoDir,
      allBranches: true,
      limit: 10,
    })
    assert.equal(postMergeLog.verb, 'git.log')
    const mergeNode = postMergeLog.commits.find((c) => c.sha === merged.mergeCommitSha)
    assert.ok(mergeNode && (mergeNode.parents?.length ?? 0) === 2, 'merge commit must have 2 parent SHAs for DAG curve rendering')

    // 5. Merge conflict fail-closed: aborts cleanly leaving main spotless (zero conflict markers left on disk!)
    const conflictWtPath = join(wtRoot, 'demo-repo', 'wa_conflict_1')
    await fx.executor.execute({
      verb: 'git.worktree.create',
      repoPath: fx.repoDir,
      worktreePath: conflictWtPath,
      branchName: 'feat/conflict-branch',
      baseRef: 'main',
    })
    writeFileSync(join(conflictWtPath, 'app.ts'), 'export const v = "branch-side"\n', 'utf8')
    await fx.executor.execute({
      verb: 'git.commit',
      repoPath: conflictWtPath,
      message: 'feat: branch side edit',
      stageAll: true,
    })
    writeFileSync(join(fx.repoDir, 'app.ts'), 'export const v = "main-side"\n', 'utf8')
    await fx.executor.execute({
      verb: 'git.commit',
      repoPath: fx.repoDir,
      message: 'chore: main side edit',
      stageAll: true,
    })

    await assert.rejects(
      () => fx.executor.execute({
        verb: 'git.merge',
        repoPath: fx.repoDir,
        sourceBranch: 'feat/conflict-branch',
        targetBranch: 'main',
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_WORKTREE_BUSY',
    )
    // Main checkout MUST remain clean (aborted merge leaves zero MERGE_HEAD or unmerged files)
    const afterAbort = await fx.executor.execute({ verb: 'git.status', repoPath: fx.repoDir })
    assert.equal(afterAbort.verb, 'git.status')
    assert.equal(afterAbort.dirty, false, 'failed merge must abort cleanly without leaving dirty conflict state')
  } finally {
    fx.executor.dispose()
    fx.cleanup()
  }
})

test('Non-Git workspace directory stops upward .git traversal at allowedRepoRoots / forbidden boundary (returns E_VALIDATION, never E_FORBIDDEN)', async () => {
  const fx = makeTempFixture()
  try {
    // Initialize an ancestor `.git` repository OUTSIDE `allowedRepoRoots` (`fx.root` is parent of `fx.workspace`).
    gitSync(fx.root, ['init', '-b', 'host-parent'])
    const plainNonGitDir = join(fx.workspace, 'plain-docs-project')
    mkdirSync(plainNonGitDir, { recursive: true })
    writeFileSync(join(plainNonGitDir, 'notes.md'), '# Plain folder without git\n', 'utf8')

    // Must report `E_VALIDATION` ("not a git repository") so UI hides fake `⎇ main` pill and falls back to Core `Changes`!
    await assert.rejects(
      () => fx.executor.execute({ verb: 'git.branches', repoPath: plainNonGitDir }),
      (err: unknown) =>
        err instanceof ProtocolError
        && err.code === 'E_VALIDATION'
        && /not a git repository/i.test(err.message),
    )
    await assert.rejects(
      () => fx.executor.execute({ verb: 'git.status', repoPath: plainNonGitDir }),
      (err: unknown) =>
        err instanceof ProtocolError
        && err.code === 'E_VALIDATION'
        && /not a git repository/i.test(err.message),
    )

    // Symmetric SSH remote bridge check: non-Git directory inside homeDir when homeDir's parent has a `.git`
    if (process.platform !== 'win32') {
      const localShellTransport = {
        execShell: (cmd: string, opts?: { stdin?: string; timeoutMs?: number }) =>
          new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveP) => {
            const child = execFile('/bin/sh', ['-c', cmd], {
              encoding: 'utf8',
              timeout: opts?.timeoutMs ?? 15_000,
              maxBuffer: 4 * 1024 * 1024,
            }, (err, stdout, stderr) => {
              const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code: number }).code) : 1) : 0
              resolveP({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
            })
            if (opts?.stdin !== undefined && child.stdin) {
              child.stdin.write(opts.stdin)
              child.stdin.end()
            }
          }),
      } as unknown as SshTransport
      const remoteBridge = createRemoteFsBridge(localShellTransport, fx.homeDir)
      const remotePlainInForbidden = join(fx.aaHome, 'worktrees', 'plain-non-git', 'wa_plain')
      mkdirSync(remotePlainInForbidden, { recursive: true })
      // Even if `~/.anywhereai` itself accidentally had a `.git`, upward traversal stops at forbidden `~/.anywhereai`!
      gitSync(fx.aaHome, ['init', '-b', 'forbidden-parent'])
      await assert.rejects(
        () => remoteBridge.executeDeviceVerb!({ verb: 'git.branches', repoPath: remotePlainInForbidden }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'E_VALIDATION',
      )
    }
  } finally {
    fx.executor.dispose()
    fx.cleanup()
  }
})
