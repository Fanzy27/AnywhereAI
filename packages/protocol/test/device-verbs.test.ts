import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DeviceVerbParamsSchema,
  ERROR_REGISTRY,
  FEATURES,
  METHODS,
  REDACTED,
  isSafeGitRef,
  isSafeGitRelPath,
  isSafeGitRemoteUrl,
  redact,
  requiredScopeForDeviceVerb,
  validateDraftSessionOption,
} from '../src/index.ts'

test('protocol Phase 2B registers node.device.verb, device.verbs.git.v1 feature, and git error codes', () => {
  assert.equal(FEATURES.deviceVerbsGitV1, 'device.verbs.git.v1')
  assert.equal(METHODS['node.device.verb'].direction, 'hub_to_device')
  assert.equal(ERROR_REGISTRY.E_GIT_UNSAFE_CONFIG.http, 403)
  assert.equal(ERROR_REGISTRY.E_GIT_TOO_OLD.http, 422)
  assert.equal(ERROR_REGISTRY.E_WORKTREE_BUSY.http, 409)
  assert.equal(requiredScopeForDeviceVerb('git.status'), 'git.inspect')
  assert.equal(requiredScopeForDeviceVerb('git.worktree.create'), 'git.worktree')
  assert.equal(requiredScopeForDeviceVerb('git.push'), 'git.push')
  assert.equal(requiredScopeForDeviceVerb('git.raw'), undefined)
})

test('DeviceVerbParamsSchema enforces strict typed whitelist and blocks option injection / raw passthrough', () => {
  assert.equal(
    DeviceVerbParamsSchema.safeParse({ verb: 'git.status', repoPath: '/workspace/app' }).success,
    true,
  )
  // Reject arbitrary raw git verb or unknown extra arguments
  assert.equal(
    DeviceVerbParamsSchema.safeParse({ verb: 'git.exec', repoPath: '/workspace/app', args: ['status'] }).success,
    false,
  )
  assert.equal(
    DeviceVerbParamsSchema.safeParse({ verb: 'git.status', repoPath: '/workspace/app', extraArg: '--exec=id' }).success,
    false,
  )
  // Reject leading `-` option injection on branch, baseRef, paths, repoPath
  assert.equal(
    DeviceVerbParamsSchema.safeParse({
      verb: 'git.worktree.create',
      repoPath: '/workspace/app',
      worktreePath: '/home/u/.anywhereai/worktrees/app/wa_1',
      branchName: '-u',
    }).success,
    false,
  )
  assert.equal(
    DeviceVerbParamsSchema.safeParse({
      verb: 'git.diff',
      repoPath: '/workspace/app',
      baseRef: '--output=/tmp/pwn',
    }).success,
    false,
  )
  assert.equal(
    DeviceVerbParamsSchema.safeParse({
      verb: 'git.diff',
      repoPath: '/workspace/app',
      paths: ['-c', 'core.fsmonitor=id'],
    }).success,
    false,
  )
  assert.equal(
    DeviceVerbParamsSchema.safeParse({
      verb: 'git.commit',
      repoPath: '/workspace/../etc',
      message: 'hi',
    }).success,
    false,
  )
})

test('git ref, relative path, remote URL validators & oauthToken redaction block injection/leaks', () => {
  assert.equal(isSafeGitRef('feat/git-worktree-0.9'), true)
  assert.equal(isSafeGitRef('-u'), false)
  assert.equal(isSafeGitRef('main..evil'), false)
  assert.equal(isSafeGitRef('HEAD@{0}'), false)
  assert.equal(isSafeGitRef('branch.lock'), false)
  assert.equal(isSafeGitRef('a b'), false)

  assert.equal(isSafeGitRelPath('src/index.ts'), true)
  assert.equal(isSafeGitRelPath('-f'), false)
  assert.equal(isSafeGitRelPath('../secret'), false)
  assert.equal(isSafeGitRelPath('/etc/passwd'), false)

  assert.equal(isSafeGitRemoteUrl('https://github.com/org/repo.git'), true)
  assert.equal(isSafeGitRemoteUrl('https://user:ghp_secret1234567890123456@github.com/org/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('file:///etc/passwd'), false)
  assert.equal(isSafeGitRemoteUrl('ext::sh -c id'), false)
  assert.equal(isSafeGitRemoteUrl('http://127.0.0.1:9999/repo.git', { allowLoopbackHttp: false }), false)
  assert.equal(isSafeGitRemoteUrl('http://127.0.0.1:9999/repo.git', { allowLoopbackHttp: true }), true)
  // SSRF private/loopback/metadata/numeric IP/IPv6 bypass defenses
  assert.equal(isSafeGitRemoteUrl('https://127.0.0.1/org/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://localhost/org/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://sub.localhost/org/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://169.254.169.254/latest/meta-data/'), false)
  assert.equal(isSafeGitRemoteUrl('https://10.0.0.1/internal/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://172.16.0.5/internal/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://192.168.1.10/internal/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://100.64.0.1/cgnat/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://0.0.0.0/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://2130706433/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://0x7f000001/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://0177.0.0.1/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://[::1]/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://[::ffff:127.0.0.1]/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://[fe80::1]/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://[fc00::1]/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://[2001:db8::1]:99999/repo.git'), false)
  assert.equal(isSafeGitRemoteUrl('https://metadata.google.internal/computeMetadata/v1/'), false)

  // Reject control characters in oauthToken (blocks newline/header injection in GIT_ASKPASS / SSH stdin)
  assert.equal(
    DeviceVerbParamsSchema.safeParse({
      verb: 'git.push',
      repoPath: '/workspace/app',
      remoteUrl: 'https://github.com/org/repo.git',
      branchName: 'main',
      oauthToken: 'ghp_good\ninjected',
    }).success,
    false,
  )

  const scrubbed = redact({
    verb: 'git.push',
    oauthToken: 'ghp_abcdefghijklmnopqrstuvwxyz123456',
    nested: 'Authorization: Bearer super_secret_token_99999 github_pat_123456789012345678901234 glpat-abcdefghijklmnopqrst',
  }) as Record<string, unknown>
  assert.equal(scrubbed['oauthToken'], REDACTED)
  assert.equal(String(scrubbed['nested']).includes('super_secret_token'), false)
  assert.equal(String(scrubbed['nested']).includes('github_pat_'), false)
  assert.equal(String(scrubbed['nested']).includes('glpat-'), false)
})

test('SduiDraftSessionOptionSchema validates clean plugin options and rejects XSS or prototype pollution', () => {
  const valid = validateDraftSessionOption({
    id: 'worktree-opts',
    label: { zh: '隔离 Worktree', en: 'Isolated Worktree' },
    icon: 'git-fork',
    when: { workspaceContains: ['.git'] },
    fields: {
      useWorktree: { type: 'boolean', title: { zh: '开启', en: 'Enable' }, default: false, uiWidget: 'toggle' },
      baseRef: { type: 'string', title: { zh: '基线', en: 'Base' }, default: 'HEAD', uiWidget: 'text' },
    },
  })
  assert.equal(valid.ok, true)

  const xss = validateDraftSessionOption({
    id: 'bad',
    label: '<script>alert(1)</script>',
    fields: { a: { type: 'boolean', title: 'ok' } },
  })
  assert.equal(xss.ok, false)

  const emptyFields = validateDraftSessionOption({
    id: 'empty',
    label: 'Empty',
    fields: {},
  })
  assert.equal(emptyFields.ok, false)
})
