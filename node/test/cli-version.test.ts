/**
 * Comprehensive unit & integration tests for the shared CLI version, BigInt fingerprinting,
 * shim detection, minimum-version evaluation, namesake disambiguation, hardened `probeVersion`,
 * fixed SemVer comparators, `JsonRpcFrameSizeError`, and protocol CLI compatibility schemas.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentDeclSchema,
  ERROR_REGISTRY,
  ScannedDeviceAgentSchema,
  classifyFailure,
} from '@anywhereai/protocol'
import {
  BACKGROUND_PROBE_NO_INSTALL_ENV,
  CliDiagnosticsCollector,
  JsonRpcFrameSizeError,
  JsonRpcPeer,
  STRUCTURED_CLI_SPECS,
  StreamingOversizedJsonRpcScanner,
  buildDeclarativeAuthParser,
  buildShellPathProbeCommand,
  buildVersionProbeArgs,
  cleanEnv,
  clearCliVersionCaches,
  computeCatalogInputStamp,
  cursorMinimumVersion,
  evaluateCliVersionCompat,
  extractRejectedCliFlag,
  extractStrictSemver,
  findExecutablePastNamesakes,
  hasReachedCliVersion,
  isDynamicShimPath,
  isUnifiedCursorVersion,
  lineSplitter,
  makeCliTooOldError,
  matchesVersionRange,
  mergeOpenCodeConfigJson,
  normalizeCursorCliVersion,
  parseAgentCliVersion,
  parseAntigravityCliVersion,
  parseClaudeCliVersion,
  parseCodexCliVersion,
  parseCodexInitializeVersion,
  parseTopLevelJsonRpcPrefix,
  probeCliVersion,
  probeVersion,
  resolveSpawnLaunch,
  sanitizeEngineVersion,
  selectMinimumVersion,
  statExecutableFingerprint,
  statExecutableFingerprintSync,
  stripAnsiAndCr,
  type OversizedFrameReport,
} from '../src/adapters/index.ts'

test('protocol schemas accept 200-char engine.version, compatStatus, CLI error codes, and classify CLI failures accurately', () => {
  const longVer = 'v'.repeat(180)
  const decl = AgentDeclSchema.parse({
    id: 'codex',
    kind: 'cli',
    engine: {
      runtime: 'codex',
      version: longVer,
      compatStatus: 'outdated',
      minimumVersion: '0.136.0',
      compatWarning: 'Codex CLI 0.135.0 is older than 0.136.0',
    },
    state: 'ready',
    capabilities: { fork: 'native', ask: ['fork'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true },
  })
  assert.equal(decl.engine.version, longVer)
  assert.equal(decl.engine.compatStatus, 'outdated')

  const scanned = ScannedDeviceAgentSchema.parse({
    id: 'gemini',
    name: 'Gemini CLI',
    installed: true,
    version: '0.62.0',
    compatStatus: 'too_old',
    minimumVersion: '0.68.0',
    compatWarning: 'Gemini CLI 0.62.0 is older than minimum supported version 0.68.0',
  })
  assert.equal(scanned.compatStatus, 'too_old')
  assert.equal(scanned.minimumVersion, '0.68.0')

  assert.equal(ERROR_REGISTRY.E_CLI_VERSION_UNSUPPORTED.http, 422)
  assert.equal(ERROR_REGISTRY.E_CLI_FLAG_UNSUPPORTED.http, 422)
  assert.equal(ERROR_REGISTRY.E_CLI_PROTOCOL_INCOMPATIBLE.http, 422)

  assert.equal(classifyFailure("error: unknown option '--allow-dangerously-skip-permissions'"), 'invalid_request')
  assert.equal(classifyFailure("error: unrecognized subcommand 'app-server'"), 'invalid_request')
  assert.equal(classifyFailure('flag provided but not defined: -acp'), 'invalid_request')
  assert.equal(classifyFailure('Claude Code 2.0.10 does not support this model; version 2.1.50 or newer is required'), 'cli_version')
  assert.equal(classifyFailure('The "gpt-5.4" model requires a newer version of Codex'), 'cli_version')
})

test('specialized CLI version parsers handle banners, ANSI codes, wrappers, CalVer hashes, and conflicting lines', () => {
  assert.equal(extractStrictSemver('\u001b[32m(node:1234) ExperimentalWarning: foo\nGitHub Copilot CLI 1.0.109.\u001b[0m'), '1.0.109')
  assert.equal(sanitizeEngineVersion('\u001b[31m  foo\rbar \t 1.2.3 \u0007\n' + 'x'.repeat(250), 200)?.length, 200)

  // Claude: wrapper-safe
  assert.equal(parseClaudeCliVersion('2.1.141 (Claude Code)'), '2.1.141')
  assert.equal(parseClaudeCliVersion('10.9.0\nnpm notice', { command: '/usr/local/bin/npx' }), undefined)
  assert.equal(parseClaudeCliVersion('2.1.50', { command: '/usr/local/bin/claude' }), '2.1.50')

  // Codex: prefixed + consistency check + initialize.userAgent
  assert.equal(parseCodexCliVersion('Warning: update available\ncodex-cli 0.171.0-alpha.2'), '0.171.0-alpha.2')
  assert.equal(parseCodexCliVersion('codex 0.150.0\ncodex-cli 0.171.0'), undefined)
  assert.equal(parseCodexInitializeVersion({ userAgent: 'codex/0.174.1 (macOS arm64)' }), '0.174.1')
  assert.equal(parseCodexInitializeVersion({ userAgent: 'invalid' }), undefined)

  // Antigravity: multi-line banner safe
  assert.equal(parseAntigravityCliVersion('Update notice: 9.9.9\n  agy 1.5.28  \n'), '1.5.28')
  assert.equal(parseAntigravityCliVersion('agy 1.5.20\nagy 1.5.28'), undefined)

  // Cursor: CalVer commit-hash stripping vs real prerelease vs unified 2.x
  assert.equal(normalizeCursorCliVersion('cursor-agent 2026.10.22-a1b2c3d4'), '2026.10.22')
  assert.equal(normalizeCursorCliVersion('cursor-agent 2026.12.01-beta.2'), '2026.12.01-beta.2')
  assert.equal(isUnifiedCursorVersion('2.0.15'), true)
  assert.equal(isUnifiedCursorVersion('2026.10.22'), false)
  assert.equal(cursorMinimumVersion('2.0.15'), '2.0.13')
  assert.equal(cursorMinimumVersion('2026.10.22'), '2026.10.21')

  // Dispatcher
  assert.equal(parseAgentCliVersion('cursor', 'cursor-agent 2026.10.22-deadbeef'), '2026.10.22')
})

test('multi-release-line minimum version evaluation, fail-closed feature gates, and symmetric > comparators', () => {
  // OpenCode dual major floors
  assert.equal(selectMinimumVersion('1.19.0', ['1.18.31', '2.0.14']), '1.18.31')
  assert.equal(selectMinimumVersion('2.0.5', ['1.18.31', '2.0.14']), '2.0.14')
  assert.equal(selectMinimumVersion('0.9.0', ['1.18.31', '2.0.14']), '1.18.31')

  const ocOldV2 = evaluateCliVersionCompat('opencode 2.0.5', {
    agentId: 'opencode',
    agentName: 'OpenCode',
    minimumVersions: ['1.18.31', '2.0.14'],
  })
  assert.equal(ocOldV2.status, 'too_old')
  assert.equal(ocOldV2.minimumVersion, '2.0.14')
  const err = makeCliTooOldError('opencode', ocOldV2, 'OpenCode')
  assert.equal(err.code, 'E_CLI_VERSION_UNSUPPORTED')

  // ignoreMinimumVersion downgrades too_old -> outdated
  const ignored = evaluateCliVersionCompat('opencode 2.0.5', {
    agentId: 'opencode',
    minimumVersions: ['1.18.31', '2.0.14'],
    ignoreMinimumVersion: true,
  })
  assert.equal(ignored.status, 'outdated')

  // Soft outdatedBelow advisory floor
  const agySoft = evaluateCliVersionCompat('agy 1.5.10', {
    agentId: 'antigravity',
    minimumVersions: ['1.5.5'],
    outdatedBelow: '1.5.15',
  })
  assert.equal(agySoft.status, 'outdated')
  assert.match(agySoft.warning ?? '', /1\.5\.15/)

  // Unknown version fails open
  const unknown = evaluateCliVersionCompat('custom-wrapper-no-ver', {
    agentId: 'opencode',
    minimumVersions: ['1.18.31', '2.0.14'],
  })
  assert.equal(unknown.status, 'unknown')

  // Feature gates fail closed on unknown
  assert.equal(hasReachedCliVersion(undefined, '2.1.38'), false)
  assert.equal(hasReachedCliVersion('2.1.37', '2.1.38'), false)
  assert.equal(hasReachedCliVersion('2.1.38', '2.1.38'), true)

  // Symmetric partial `>` comparator fix in agent-profiles.ts
  assert.equal(matchesVersionRange('1.0.5', '>1'), false)
  assert.equal(matchesVersionRange('1.9.9', '>1'), false)
  assert.equal(matchesVersionRange('2.0.0', '>1'), true)
  assert.equal(matchesVersionRange('1.5.9', '>1.5'), false)
  assert.equal(matchesVersionRange('1.6.0', '>1.5'), true)
  assert.equal(matchesVersionRange('1.5.1', '>1.5.0'), true)
})

test('probeVersion never populates version on non-zero exit, injects no-install env, and enforces output cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-probe-ver-'))
  try {
    const failing = join(dir, 'fail-cli.sh')
    writeFileSync(failing, '#!/bin/sh\necho "Fatal error: unknown flag --version" >&2\nexit 2\n')
    chmodSync(failing, 0o755)
    const rFail = await probeVersion(failing)
    assert.equal(rFail.ok, false)
    assert.equal(rFail.status, 'refused')
    assert.equal(rFail.version, undefined)
    assert.match(rFail.rawOutput ?? '', /unknown flag/)

    const envCheck = join(dir, 'env-cli.sh')
    writeFileSync(envCheck, '#!/bin/sh\necho "(node:1) ExperimentalWarning: noise"\necho "mycli 3.4.5 mise=$MISE_OFFLINE aqua=$AQUA_DISABLE_LAZY_INSTALL"\n')
    chmodSync(envCheck, 0o755)
    const rEnv = await probeVersion(envCheck)
    assert.equal(rEnv.ok, true)
    assert.equal(rEnv.status, 'ok')
    assert.match(rEnv.version ?? '', /mycli 3\.4\.5/)
    assert.match(rEnv.version ?? '', /mise=1/)
    assert.match(rEnv.version ?? '', /aqua=true/)
    assert.equal(BACKGROUND_PROBE_NO_INSTALL_ENV.MISE_OFFLINE, '1')

    const noisy = join(dir, 'noisy-cli.sh')
    writeFileSync(noisy, '#!/bin/sh\nwhile true; do printf "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\\n"; done\n')
    chmodSync(noisy, 0o755)
    const rNoisy = await probeVersion(noisy, ['--version'], undefined, 4_000, { maxOutputBytes: 512, killOnOutputLimit: true })
    assert.equal(rNoisy.ok, false)
    assert.equal(rNoisy.status, 'output_limit')
    assert.equal(rNoisy.version, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('probeCliVersion caches by BigInt fingerprint, invalidates immediately on binary upgrade, and supports namesake walking', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-cli-fp-'))
  try {
    const dirA = join(dir, 'a')
    const dirB = join(dir, 'b')
    mkdirSync(dirA)
    mkdirSync(dirB)

    // Shim detection
    assert.equal(isDynamicShimPath('/Users/u/.local/share/mise/shims/codex'), true)
    assert.equal(isDynamicShimPath('/usr/local/bin/codex'), false)

    // Binary upgrade invalidation
    const bin = join(dirA, 'mytool')
    const counterFile = join(dir, 'calls.txt')
    writeFileSync(bin, `#!/bin/sh\necho x >> "${counterFile}"\necho "mytool 1.0.0"\n`)
    chmodSync(bin, 0o755)

    const p1 = await probeCliVersion({ agentId: 'mytool', executable: bin })
    const p2 = await probeCliVersion({ agentId: 'mytool', executable: bin })
    assert.equal(p1.parsedVersion, '1.0.0')
    assert.equal(p2.parsedVersion, '1.0.0')
    // Static binary cached across calls -> exactly 1 execution
    assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 1)
    const fp1 = await statExecutableFingerprint(bin)
    assert.ok(fp1?.stamp)

    // Rewrite binary to simulate immediate in-place CLI upgrade (no 500ms stale-stat window!)
    writeFileSync(bin, `#!/bin/sh\necho x >> "${counterFile}"\necho "mytool 2.0.0 (upgraded build)"\n`)
    chmodSync(bin, 0o755)
    const p3 = await probeCliVersion({ agentId: 'mytool', executable: bin })
    assert.equal(p3.ok, true)
    assert.equal(p3.parsedVersion, '2.0.0')
    assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 2)
    const fp2 = await statExecutableFingerprint(bin)
    assert.notEqual(fp1.stamp, fp2?.stamp)
    const p4 = await probeCliVersion({ agentId: 'mytool', executable: bin })
    assert.equal(p4.parsedVersion, '2.0.0')
    assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 2)

    // Config-file SHA-256 stamp changes when config edits happen
    const cfg = join(dir, 'settings.json')
    writeFileSync(cfg, '{"model":"a"}')
    const s1 = await computeCatalogInputStamp({ binPath: bin, configPaths: [cfg] })
    writeFileSync(cfg, '{"model":"b"}')
    const s2 = await computeCatalogInputStamp({ binPath: bin, configPaths: [cfg] })
    assert.notEqual(s1, s2)

    // Namesake walking: dirA/dsh refuses `--version` (like FreeSurfer), dirB/dsh succeeds!
    const fakeDsh = join(dirA, 'dsh')
    const realDsh = join(dirB, 'dsh')
    writeFileSync(fakeDsh, '#!/bin/sh\necho "freesurfer dsh: unknown option --version" >&2\nexit 1\n')
    writeFileSync(realDsh, '#!/bin/sh\necho "dsh 0.2.5"\n')
    chmodSync(fakeDsh, 0o755)
    chmodSync(realDsh, 0o755)

    const resolved = await findExecutablePastNamesakes({
      commands: ['dsh'],
      searchPath: `${dirA}:${dirB}`,
      skipRefusedVersion: true,
    })
    assert.equal(resolved?.path, realDsh)
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('JsonRpcPeer + lineSplitter reject matching request ID with JsonRpcFrameSizeError on oversized frames', async () => {
  const sent: unknown[] = []
  const peer = new JsonRpcPeer((m) => sent.push(m))
  const feed = lineSplitter(
    (line) => peer.handleLine(line),
    256,
    (info) => peer.handleOversizedLine(info),
  )

  const reqPromise = peer.request('thread/turns/list', { limit: 100 }, { timeout: 5_000 })
  // Simulate a huge response frame exceeding 256 chars for id=1
  const hugeResponse = `{"jsonrpc":"2.0","id":1,"result":{"data":"${'A'.repeat(400)}"}}\n`
  feed(hugeResponse)

  await assert.rejects(reqPromise, (err: unknown) => {
    return err instanceof JsonRpcFrameSizeError && err.code === 'E_PAYLOAD_TOO_LARGE' && err.rpcId === 1
  })

  // Simulate an oversized server-initiated request -> peer responds with -32001 instead of hanging server
  const hugeServerReq = `{"jsonrpc":"2.0","id":99,"method":"item/tool/call","params":{"blob":"${'B'.repeat(400)}"}}\n`
  feed(hugeServerReq)
  const refusal = sent.find((m) => (m as { id?: number }).id === 99) as { error?: { code?: number } } | undefined
  assert.equal(refusal?.error?.code, -32001)
})

test('R2 P0-1: stripAnsiAndCr preserves Windows CRLF version and declarative auth outputs while collapsing spinner overwrites', async () => {
  assert.equal(stripAnsiAndCr('2.1.141 (Claude Code)\r\n'), '2.1.141 (Claude Code)\n')
  assert.equal(stripAnsiAndCr('spinner\r2.1.141 (Claude Code)\r\n'), '2.1.141 (Claude Code)\n')
  assert.equal(stripAnsiAndCr('\u001b[32mcodex-cli 0.171.0\u001b[0m\r\n'), 'codex-cli 0.171.0\n')
  assert.equal(stripAnsiAndCr('logged in as alice\r\n'), 'logged in as alice\n')

  assert.equal(parseClaudeCliVersion('2.1.141 (Claude Code)\r\n'), '2.1.141')
  assert.equal(parseClaudeCliVersion('spinner\r2.1.141 (Claude Code)\r\n'), '2.1.141')
  assert.equal(parseCodexCliVersion('codex-cli 0.171.0\r\n'), '0.171.0')
  assert.equal(parseAntigravityCliVersion('agy 1.5.25\r\n'), '1.5.25')

  const authParser = buildDeclarativeAuthParser({
    args: ['whoami'],
    signedInPattern: 'logged in as',
  })
  assert.equal(authParser({ code: 0, stdout: 'logged in as alice\r\n', stderr: '' }), 'yes')
  assert.equal(authParser({ code: 0, stdout: '\rChecking...\rlogged in as alice\r\n', stderr: '' }), 'yes')

  const dir = mkdtempSync(join(tmpdir(), 'aa-crlf-probe-'))
  try {
    const crlfCli = join(dir, 'crlf-cli.sh')
    writeFileSync(crlfCli, '#!/bin/sh\nprintf "spinner\\r2.1.141 (Claude Code)\\r\\n"\n')
    chmodSync(crlfCli, 0o755)
    const res = await probeVersion(crlfCli)
    assert.equal(res.ok, true)
    assert.equal(res.version, '2.1.141 (Claude Code)')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R2 P1-1 + P2-5 + P2-6: probeVersion env precedence, Windows case-insensitive cleanEnv, cmd.exe = quoting, and fish probe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-env-prec-'))
  try {
    const envCli = join(dir, 'env-prec.sh')
    writeFileSync(
      envCli,
      '#!/bin/sh\necho "tool 1.0.0 mise_auto=$MISE_AUTO_INSTALL mise_off=$MISE_OFFLINE aqua=$AQUA_DISABLE_LAZY_INSTALL"\n',
    )
    chmodSync(envCli, 0o755)

    // Caller ambient env must NOT override BACKGROUND_PROBE_NO_INSTALL_ENV when noAutoInstall !== false
    const enforced = await probeVersion(envCli, ['--version'], {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      MISE_AUTO_INSTALL: '1',
      MISE_OFFLINE: '0',
      AQUA_DISABLE_LAZY_INSTALL: 'false',
    })
    assert.equal(enforced.ok, true)
    assert.match(enforced.version ?? '', /mise_auto=0/)
    assert.match(enforced.version ?? '', /mise_off=1/)
    assert.match(enforced.version ?? '', /aqua=true/)

    // Explicit opt-out preserves caller values
    const optedOut = await probeVersion(envCli, ['--version'], {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      MISE_AUTO_INSTALL: '1',
      MISE_OFFLINE: '0',
      AQUA_DISABLE_LAZY_INSTALL: 'false',
    }, 5_000, { noAutoInstall: false })
    assert.equal(optedOut.ok, true)
    assert.match(optedOut.version ?? '', /mise_auto=1/)
    assert.match(optedOut.version ?? '', /aqua=false/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // Windows case-insensitive drop & extra merge (no duplicate PATH + Path)
  const winCleaned = cleanEnv(
    {
      Path: 'C:\\Windows\\System32',
      openai_api_key: 'sk-secret',
      aa_home: 'C:\\aa',
      electron_run_as_node: '1',
      KeepVar: 'hello',
    },
    { PATH: 'C:\\Custom\\Bin' },
    'win32',
  )
  assert.equal(winCleaned['openai_api_key'], undefined)
  assert.equal(winCleaned['aa_home'], undefined)
  assert.equal(winCleaned['electron_run_as_node'], undefined)
  assert.equal(winCleaned['KeepVar'], 'hello')
  assert.equal(winCleaned['Path'], undefined)
  assert.equal(winCleaned['PATH'], 'C:\\Custom\\Bin')
  assert.equal(Object.keys(winCleaned).filter((k) => k.toUpperCase() === 'PATH').length, 1)

  // Windows cmd.exe fallback quotes args containing `=` so batch %1/%2 doesn't split them
  const launch = resolveSpawnLaunch(
    'C:\\tools\\codex.cmd',
    ['app-server', '-c', 'features.default_mode_request_user_input=true', '-c', 'thread_unload_delay_secs=0'],
    {
      platform: 'win32',
      comSpec: 'cmd.exe',
      readFile: () => '@echo off\r\nset "CUSTOM=1"\r\n"codex.exe" %*\r\n',
      exists: () => false,
      find: () => undefined,
    },
  )
  assert.equal(launch.file, 'cmd.exe')
  assert.equal(
    launch.args[3],
    '"C:\\tools\\codex.cmd app-server -c "features.default_mode_request_user_input=true" -c "thread_unload_delay_secs=0""',
  )

  // Fish shell uses `string join : $PATH`
  assert.match(buildShellPathProbeCommand('fish'), /string join : \$PATH/)
  assert.match(buildShellPathProbeCommand('zsh'), /"\$PATH"/)
})

test('R2 P1-2 + P2-4: probeVersion UTF-8 byte cap, killOnOutputLimit:false, grandchild hang guard, and pickBestVersionLine', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-probe-cap-'))
  try {
    // 1. UTF-8 byte counting without bisecting multi-byte sequences when killOnOutputLimit === false
    const utf8Cli = join(dir, 'utf8-cli.mjs')
    writeFileSync(utf8Cli, `#!${process.execPath}\nprocess.stdout.write('🎉🎉🎉🎉🎉\\n')\n`)
    chmodSync(utf8Cli, 0o755)
    const rUtf8 = await probeVersion(utf8Cli, [], undefined, 4_000, { maxOutputBytes: 10, killOnOutputLimit: false })
    assert.equal(rUtf8.ok, true)
    assert.equal(rUtf8.status, 'ok')
    assert.equal(rUtf8.outputTruncated, true)
    assert.ok(Buffer.byteLength(rUtf8.stdout ?? '', 'utf8') <= 10)
    assert.equal(rUtf8.stdout, '🎉🎉')
    assert.ok(!rUtf8.stdout!.includes('\uFFFD'))

    // 2. Chatty CLI exceeding cap with killOnOutputLimit: false still exits 0 and parses version cleanly
    const chattyCli = join(dir, 'chatty-cli.mjs')
    writeFileSync(chattyCli, `#!${process.execPath}\nconsole.log('mycli 2.3.4')\nconsole.log('x'.repeat(24000))\n`)
    chmodSync(chattyCli, 0o755)
    const rChatty = await probeVersion(chattyCli, [], undefined, 4_000, { maxOutputBytes: 1024, killOnOutputLimit: false })
    assert.equal(rChatty.ok, true)
    assert.equal(rChatty.status, 'ok')
    assert.equal(rChatty.outputTruncated, true)
    assert.equal(rChatty.version, 'mycli 2.3.4')

    // 3. Grandchild inheriting stdout on killOnOutputLimit: true settles promptly as output_limit (NOT timeout)
    const grandchildCli = join(dir, 'grandchild-cli.sh')
    writeFileSync(
      grandchildCli,
      '#!/bin/sh\nsleep 10 &\nwhile true; do printf "0123456789abcdef0123456789abcdef\\n"; done\n',
    )
    chmodSync(grandchildCli, 0o755)
    const t0 = Date.now()
    const rGrand = await probeVersion(grandchildCli, [], undefined, 5_000, { maxOutputBytes: 256, killOnOutputLimit: true })
    const elapsed = Date.now() - t0
    assert.equal(rGrand.ok, false)
    assert.equal(rGrand.status, 'output_limit')
    assert.ok(elapsed < 2_000, `expected prompt settle after output limit kill, took ${elapsed}ms`)

    // 4. pickBestVersionLine ignores IPv4 and unit-suffixed floats
    const noisyBannerCli = join(dir, 'banner-cli.sh')
    writeFileSync(
      noisyBannerCli,
      '#!/bin/sh\necho "Proxy: 127.0.0.1"\necho "Loaded in 0.12s (1.5ms, 99.5%, 1.2MB)"\necho "mycli 2.1.0"\n',
    )
    chmodSync(noisyBannerCli, 0o755)
    const rBanner = await probeVersion(noisyBannerCli)
    assert.equal(rBanner.ok, true)
    assert.equal(rBanner.version, 'mycli 2.1.0')

    const twoPartBannerCli = join(dir, 'banner2-cli.sh')
    writeFileSync(
      twoPartBannerCli,
      '#!/bin/sh\necho "Proxy: 127.0.0.1"\necho "Loaded in 0.12s"\necho "mycli 2.1"\n',
    )
    chmodSync(twoPartBannerCli, 0o755)
    const rBanner2 = await probeVersion(twoPartBannerCli)
    assert.equal(rBanner2.ok, true)
    assert.equal(rBanner2.version, 'mycli 2.1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R2 P1-3 + P2-6 + P2-7: JsonRpcPeer.handleOversizedLine depth-1 prefix scanner handles adversarial nested keys', async () => {
  // Direct parser sanity
  assert.deepEqual(
    parseTopLevelJsonRpcPrefix('{"jsonrpc":"2.0","id":1,"result":{"method":"POST","data":"xxxx'),
    { id: 1, hasResultOrError: true },
  )
  assert.deepEqual(
    parseTopLevelJsonRpcPrefix('{"jsonrpc":"2.0","method":"codex/event","params":{"id":"1","blob":"xxx'),
    { method: 'codex/event', hasResultOrError: false },
  )
  assert.deepEqual(
    parseTopLevelJsonRpcPrefix('{"jsonrpc":"2.0","params":{"id":2},"id":"req-9","method":"item/tool/call","x":"'),
    { id: 'req-9', method: 'item/tool/call', hasResultOrError: false },
  )

  const sent: unknown[] = []
  const oversizedReports: OversizedFrameReport[] = []
  const peer = new JsonRpcPeer((m) => sent.push(m))
  peer.onOversized = (r) => oversizedReports.push(r)
  const feed = lineSplitter(
    (line) => peer.handleLine(line),
    256,
    (info) => peer.handleOversizedLine(info),
  )

  // (a) Oversized response with nested "method":"POST" -> rejects pending id 1, does NOT send -32001
  const req1 = peer.request('thread/read', {}, { timeout: 5_000 })
  feed(`{"jsonrpc":"2.0","id":1,"result":{"method":"POST","data":"${'A'.repeat(400)}"}}\n`)
  await assert.rejects(req1, (err: unknown) => err instanceof JsonRpcFrameSizeError && err.rpcId === 1)
  assert.equal(sent.filter((m) => (m as { error?: { code?: number } }).error?.code === -32001).length, 0)

  // (b) Oversized notification with nested "id":"1" -> does NOT send -32001, does NOT reject pending req2, notifies onOversized
  const req2 = peer.request('thread/list', {}, { timeout: 5_000 })
  feed(`{"jsonrpc":"2.0","method":"codex/event","params":{"id":"2","blob":"${'B'.repeat(400)}"}}\n`)
  assert.equal(sent.filter((m) => (m as { error?: { code?: number } }).error?.code === -32001).length, 0)
  assert.equal(oversizedReports.length, 1)
  assert.equal(oversizedReports[0]!.kind, 'notification')
  assert.equal(oversizedReports[0]!.method, 'codex/event')
  // Prove req2 is still alive and resolves normally
  feed(`{"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n`)
  assert.deepEqual(await req2, { ok: true })

  // (c) String top-level "id":"req-9" with nested numeric "id":2 -> sends -32001 for "req-9" (NOT 2!)
  feed(`{"jsonrpc":"2.0","params":{"id":2},"id":"req-9","method":"item/tool/call","blob":"${'C'.repeat(400)}"}\n`)
  const refusal = sent.find((m) => (m as { error?: { code?: number } }).error?.code === -32001) as { id?: unknown; error?: { code?: number } } | undefined
  assert.equal(refusal?.id, 'req-9')
  assert.equal(oversizedReports.at(-1)?.kind, 'request')
  assert.equal(oversizedReports.at(-1)?.id, 'req-9')
})

test('R2 P1-8 + P2-7: strict SemVer <name>-<version>, Codex update line, Antigravity metadata, Cursor <2000, Claude v-prefix/update notice, unsorted floors', () => {
  // <name>-<version> accepted; ISO dates & 4-part dotted numbers still rejected
  assert.equal(extractStrictSemver('codex-0.171.0'), '0.171.0')
  assert.equal(extractStrictSemver('claude-code-2.1.50'), '2.1.50')
  assert.equal(extractStrictSemver('2026-04-01'), undefined)
  assert.equal(extractStrictSemver('1.2.3.4'), undefined)
  assert.equal(extractStrictSemver('127.0.0.1'), undefined)

  // Codex update notice line must NOT conflict with version line
  assert.equal(parseCodexCliVersion('codex-cli 0.171.0\ncodex update available: 0.175.0'), '0.171.0')

  // Antigravity trailing metadata on agy line
  assert.equal(parseAntigravityCliVersion('Update notice: 9.9.9\nagy 1.5.25 (commit abcdef)'), '1.5.25')

  // Cursor SemVer < 2000 (including 0.x and 1.x) vs CalVer >= 2000
  assert.equal(cursorMinimumVersion('0.9.0'), '2.0.13')
  assert.equal(cursorMinimumVersion('1.5.0'), '2.0.13')
  assert.equal(cursorMinimumVersion('2.0.15'), '2.0.13')
  assert.equal(cursorMinimumVersion('2026.10.22'), '2026.10.21')

  // Claude optional `v` prefix & update-notice lines mentioning npm/mise
  assert.equal(parseClaudeCliVersion('v2.1.141 (Claude Code)'), '2.1.141')
  assert.equal(parseClaudeCliVersion('2.1.50\nUpdate available: run npm install -g @anthropic-ai/claude-code\nHint: or mise upgrade'), '2.1.50')

  // evaluateCliVersionCompat forwards command to parseAgentCliVersion
  const npxCompat = evaluateCliVersionCompat('10.9.0\nnpm notice', {
    agentId: 'claude',
    command: '/usr/local/bin/npx',
    minimumVersions: ['2.1.0'],
  })
  assert.equal(npxCompat.status, 'unknown')

  // Unsorted multi-release-line policy still selects right floor
  assert.equal(selectMinimumVersion('1.19.0', ['2.0.14', '1.18.31']), '1.18.31')
  assert.equal(selectMinimumVersion('2.0.5', ['2.0.14', '1.18.31']), '2.0.14')
  assert.equal(selectMinimumVersion('0.9.0', ['2.0.14', '1.18.31']), '1.18.31')
})

test('R2 P1-6 + P1-9 + P2-1..3 + R4 P1-9: async wrapper inspection, tightened shim regex, clear-race guard, and namesake fixes', async () => {
  clearCliVersionCaches()

  // Tightened dynamic shim detection (includes Aqua proxy/bin, excludes static installs & usernames)
  for (const shimPath of [
    '/Users/u/.local/share/mise/shims/codex',
    '/Users/u/.local/share/rtx/shims/codex',
    '/Users/u/.asdf/shims/claude',
    '/Users/u/.volta/bin/codex',
    '/Users/u/.volta/tools/image/volta-shim',
    '/Users/u/.proto/shims/claude',
    '/Users/u/Library/Application Support/fnm/aliases/default/bin/codex',
    '/run/user/1000/fnm_multishells/1234/bin/codex',
    '/Users/u/.local/share/aquaproj-aqua/bin/codex',
    '/Users/u/.local/share/aquaproj-aqua/internal/aqua-proxy',
    '/Users/u/.pyenv/shims/hermes',
    '/Users/u/.rbenv/shims/tool',
    '/Users/u/.nodenv/shims/codex',
    'C:\\Users\\u\\scoop\\shims\\codex.cmd',
    '/Users/u/.pixi/bin/codex',
  ]) {
    assert.equal(isDynamicShimPath(shimPath), true, `expected shim: ${shimPath}`)
  }
  for (const staticPath of [
    '/usr/local/bin/codex',
    '/Users/aqua/bin/codex',
    '/Users/mise/bin/codex',
    '/Users/u/.local/share/mise/installs/node/22.14.0/bin/codex',
    '/Users/u/.asdf/installs/nodejs/22.0.0/bin/claude',
    '/Users/u/Library/Application Support/fnm/node-versions/v22.0.0/installation/bin/codex',
  ]) {
    assert.equal(isDynamicShimPath(staticPath), false, `expected static (not shim): ${staticPath}`)
  }

  const dir = mkdtempSync(join(tmpdir(), 'aa-wrapper-fp-'))
  try {
    // 1. Windows .cmd wrapper: skips node.exe, stamps target JS script + ancestor package.json
    const pkgDir = join(dir, 'node_modules', '@acme', 'cli')
    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    const cmdTarget = join(pkgDir, 'dist', 'index.js')
    const pkgJson = join(pkgDir, 'package.json')
    writeFileSync(join(dir, 'node.exe'), 'fake-node')
    writeFileSync(cmdTarget, 'console.log("v1")\n')
    writeFileSync(pkgJson, '{"version":"1.0.0"}\n')
    const cmdShim = join(dir, 'acme.cmd')
    writeFileSync(
      cmdShim,
      [
        '@ECHO off',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        ')',
        '"%_prog%" "%dp0%\\node_modules\\@acme\\cli\\dist\\index.js" %*',
      ].join('\r\n'),
    )
    const cmdFp1 = await statExecutableFingerprint(cmdShim)
    const cmdFpSync = statExecutableFingerprintSync(cmdShim)
    assert.ok(cmdFp1?.stamp.includes(cmdTarget), `expected .cmd stamp to reference index.js, got ${cmdFp1?.stamp}`)
    assert.ok(cmdFp1?.stamp.includes(pkgJson), `expected .cmd stamp to reference package.json, got ${cmdFp1?.stamp}`)
    assert.equal(cmdFp1?.stamp, cmdFpSync?.stamp)
    // Editing package.json without touching acme.cmd immediately changes stamp!
    writeFileSync(pkgJson, '{"version":"2.0.0-upgraded"}\n')
    const cmdFp2 = await statExecutableFingerprint(cmdShim)
    assert.notEqual(cmdFp1?.stamp, cmdFp2?.stamp)

    // 2. POSIX shell wrappers: $basedir, $(dirname "$0"), ${0%/*}
    const shWrap1 = join(dir, 'acme-sh1')
    writeFileSync(shWrap1, '#!/bin/sh\nexec "$basedir/node" "$basedir/node_modules/@acme/cli/dist/index.js" "$@"\n')
    const shWrap2 = join(dir, 'acme-sh2')
    writeFileSync(shWrap2, '#!/bin/sh\nexec /usr/bin/env node "$(dirname "$0")/node_modules/@acme/cli/dist/index.js" "$@"\n')
    const shWrap3 = join(dir, 'acme-sh3')
    writeFileSync(shWrap3, '#!/bin/sh\nexec "${0%/*}/node_modules/@acme/cli/dist/index.js" "$@"\n')
    for (const w of [shWrap1, shWrap2, shWrap3]) {
      const fp = await statExecutableFingerprint(w)
      assert.ok(fp?.stamp.includes(cmdTarget), `expected ${w} stamp to include index.js, got ${fp?.stamp}`)
      assert.ok(fp?.stamp.includes(pkgJson), `expected ${w} stamp to include package.json, got ${fp?.stamp}`)
    }

    // 3. Static ESM import with extensionless target
    const esmWrap = join(dir, 'acme-esm.mjs')
    writeFileSync(esmWrap, `import './node_modules/@acme/cli/dist/index'\n`)
    const esmFp = await statExecutableFingerprint(esmWrap)
    assert.ok(esmFp?.stamp.includes(cmdTarget), `expected ESM extensionless stamp to resolve index.js, got ${esmFp?.stamp}`)

    // 4. probeCliVersion: deduplicates '--version', isolates customParser, guards against clearCliVersionCaches() race
    const argsEcho = join(dir, 'args-echo.sh')
    writeFileSync(argsEcho, '#!/bin/sh\necho "args=$* 1.2.3"\n')
    chmodSync(argsEcho, 0o755)
    const dedupRes = await probeCliVersion({
      agentId: 'test-dedup',
      executable: argsEcho,
      versionArgs: ['acp', '--version'],
    })
    assert.equal(dedupRes.ok, true)
    assert.equal(dedupRes.rawVersion, 'args=acp --version 1.2.3')

    const pCustomA = await probeCliVersion({
      agentId: 'test-parser',
      executable: argsEcho,
      customParser: () => '9.0.1',
    })
    const pCustomB = await probeCliVersion({
      agentId: 'test-parser',
      executable: argsEcho,
      customParser: () => '9.0.2',
    })
    assert.equal(pCustomA.parsedVersion, '9.0.1')
    assert.equal(pCustomB.parsedVersion, '9.0.2')

    // Clear-race guard: clearing caches while slow probe is in flight prevents repopulating cache
    const raceCounter = join(dir, 'race-count.txt')
    const slowBin = join(dir, 'slow-race.sh')
    writeFileSync(slowBin, `#!/bin/sh\necho x >> "${raceCounter}"\nsleep 0.15\necho "slow 1.0.0"\n`)
    chmodSync(slowBin, 0o755)
    const inFlight = probeCliVersion({ agentId: 'race-tool', executable: slowBin })
    await new Promise((r) => setTimeout(r, 40))
    clearCliVersionCaches()
    const rFirst = await inFlight
    assert.equal(rFirst.parsedVersion, '1.0.0')
    const rSecond = await probeCliVersion({ agentId: 'race-tool', executable: slowBin })
    assert.equal(rSecond.parsedVersion, '1.0.0')
    assert.equal(readFileSync(raceCounter, 'utf8').trim().split('\n').length, 2)

    // 5. findExecutablePastNamesakes: refuses-only returns undefined (never falls back to refusing namesake!)
    const refuseOnlyDir = join(dir, 'refuse-only')
    mkdirSync(refuseOnlyDir)
    const refusingDsh = join(refuseOnlyDir, 'dsh')
    writeFileSync(refusingDsh, '#!/bin/sh\necho "freesurfer error" >&2\nexit 1\n')
    chmodSync(refusingDsh, 0o755)
    const noMatch = await findExecutablePastNamesakes({
      commands: ['dsh'],
      searchPath: refuseOnlyDir,
      skipRefusedVersion: true,
    })
    assert.equal(noMatch, undefined)
    // Even on second call hitting refusal cache, still returns undefined
    const noMatchCached = await findExecutablePastNamesakes({
      commands: ['dsh'],
      searchPath: refuseOnlyDir,
      skipRefusedVersion: true,
    })
    assert.equal(noMatchCached, undefined)

    // 6. Multi-call dispatcher symlink (same real target for two different commands): both aliases must be probed!
    const multiDir = join(dir, 'multi-call')
    mkdirSync(multiDir)
    const dispatcher = join(multiDir, 'volta-shim')
    writeFileSync(
      dispatcher,
      '#!/bin/sh\nbase="$(basename "$0")"\nif [ "$base" = "kilocode" ]; then echo "kilocode 2.0.0"; exit 0; fi\nexit 1\n',
    )
    chmodSync(dispatcher, 0o755)
    symlinkSync(dispatcher, join(multiDir, 'kilo'))
    symlinkSync(dispatcher, join(multiDir, 'kilocode'))
    const multiResolved = await findExecutablePastNamesakes({
      commands: ['kilo', 'kilocode'],
      searchPath: multiDir,
      skipRefusedVersion: true,
    })
    assert.equal(multiResolved?.command, 'kilocode')
    assert.equal(multiResolved?.path, join(multiDir, 'kilocode'))
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Orca-aligned Layer 2 fixes: buildVersionProbeArgs, custom Claude binary, script-arg cache bust, trailing RPC id, prerelease <2.0.0, CliDiagnosticsCollector', async () => {
  // 1. buildVersionProbeArgs never double-appends --version to explicit flags, still appends to subcommand prefixes
  assert.deepEqual(buildVersionProbeArgs(undefined), ['--version'])
  assert.deepEqual(buildVersionProbeArgs(['acp']), ['acp', '--version'])
  assert.deepEqual(buildVersionProbeArgs(['--version']), ['--version'])
  assert.deepEqual(buildVersionProbeArgs(['-V']), ['-V'])
  assert.deepEqual(buildVersionProbeArgs(['version']), ['version'])
  assert.deepEqual(buildVersionProbeArgs(['--version'], ['runner.mjs']), ['runner.mjs', '--version'])

  // 2. parseClaudeCliVersion accepts custom-named Claude binary while still blocking npx/mise wrappers
  assert.equal(parseClaudeCliVersion('2.1.50', { command: '/usr/local/bin/cc' }), '2.1.50')
  assert.equal(parseClaudeCliVersion('10.9.0', { command: '/usr/local/bin/npx' }), undefined)
  assert.equal(parseClaudeCliVersion('2.1.50 (Claude Code)', { command: '/usr/local/bin/npx' }), '2.1.50')

  // 3. extractRejectedCliFlag handles Commander, Clap, GNU, Go flags
  assert.equal(extractRejectedCliFlag("error: unknown option '--effort'"), '--effort')
  assert.equal(extractRejectedCliFlag('error: unexpected argument "--strict-mcp-config" found'), '--strict-mcp-config')
  assert.equal(extractRejectedCliFlag('flag provided but not defined: -acp'), '--acp')

  // 4. matchesVersionRange: 2.0.0-rc.1 does NOT match <2.0.0
  assert.equal(matchesVersionRange('2.0.0-rc.1', '<2.0.0'), false)
  assert.equal(matchesVersionRange('1.19.9', '<2.0.0'), true)

  // 5. StreamingOversizedJsonRpcScanner + lineSplitter recover trailing `"id"` in ANY key order across chunks
  //    AND reject spoofed nested `,"id":99}` inside strings or nested objects!
  const streamScanner = new StreamingOversizedJsonRpcScanner()
  streamScanner.feed('{"result":{"blob":"fake,\\"id\\":99}","nested":{"id":88}},')
  streamScanner.feed('"id":77,"jsonrpc":"2.0"}')
  const parsedTrailing = streamScanner.result()
  assert.equal(parsedTrailing.id, 77)
  assert.equal(parsedTrailing.hasResultOrError, true)

  const spoofScanner = new StreamingOversizedJsonRpcScanner()
  spoofScanner.feed('{"result":{"blob":"untrusted text,\\"id\\":99}"')
  assert.equal(spoofScanner.result().id, undefined)

  let oversizedInfo: { prefix: string; scanned?: { id?: number | string; method?: string; hasResultOrError: boolean }; maxLineChars: number } | undefined
  const split = lineSplitter(() => {}, 64, (info) => { oversizedInfo = info })
  // Feed across chunk boundaries so crossing happens mid-line
  split('{"jsonrpc":"2.0","result":{"blob":"' + 'x'.repeat(50))
  split('y'.repeat(150) + '"},"id":91,"extra":true}\n')
  assert.ok(oversizedInfo)
  assert.equal(oversizedInfo!.scanned?.id, 91)
  assert.equal(oversizedInfo!.scanned?.hasResultOrError, true)

  // Oversized server request with trailing id is also recovered!
  let oversizedReqInfo: { prefix: string; scanned?: { id?: number | string; method?: string; hasResultOrError: boolean }; maxLineChars: number } | undefined
  const splitReq = lineSplitter(() => {}, 64, (info) => { oversizedReqInfo = info })
  splitReq('{"jsonrpc":"2.0","method":"fs/write_text_file","params":{"content":"' + 'z'.repeat(120) + '"},"id":44}\n')
  const capturedReq = oversizedReqInfo as typeof oversizedInfo
  assert.equal(capturedReq?.scanned?.method, 'fs/write_text_file')
  assert.equal(capturedReq?.scanned?.id, 44)
  assert.equal(capturedReq?.scanned?.hasResultOrError, false)

  // JsonRpcPeer.closed rejects immediately after close() instead of hanging until timeout
  const closedPeer = new JsonRpcPeer(() => {})
  assert.equal(closedPeer.closed, false)
  closedPeer.close(new Error('peer exited'))
  assert.equal(closedPeer.closed, true)
  await assert.rejects(() => closedPeer.request('thread/delete', { threadId: 't1' }, { timeout: 60_000 }), /peer exited/)

  // evaluateCliVersionCompat only emits upgradeHint for too_old / outdated (never healthy supported!)
  const supCompat = evaluateCliVersionCompat('2.1.50 (Claude Code)', {
    agentId: 'claude',
    outdatedBelow: '2.0.0',
    installHint: 'npm install -g @anthropic-ai/claude-code',
  })
  assert.equal(supCompat.status, 'supported')
  assert.equal(supCompat.upgradeHint, undefined)
  const outCompat = evaluateCliVersionCompat('1.0.99 (Claude Code)', {
    agentId: 'claude',
    outdatedBelow: '2.0.0',
    installHint: 'npm install -g @anthropic-ai/claude-code',
  })
  assert.equal(outCompat.status, 'outdated')
  assert.equal(outCompat.upgradeHint, 'npm install -g @anthropic-ai/claude-code')

  // 6. CliDiagnosticsCollector deduplicates and bounds to 16 entries
  const collector = new CliDiagnosticsCollector()
  for (let i = 0; i < 20; i++) {
    collector.record(`diag_${i}`, 'warn', `warning ${i}`)
  }
  assert.equal(collector.snapshot().length, 16)
  assert.equal(collector.snapshot()[0]?.code, 'diag_4')

  // 7. Single declarative STRUCTURED_CLI_SPECS + mergeOpenCodeConfigJson
  assert.equal(STRUCTURED_CLI_SPECS.claude.outdatedBelow, '2.0.0')
  assert.equal(STRUCTURED_CLI_SPECS.codex.minimumVersions?.[0], '0.136.0')
  assert.equal(
    mergeOpenCodeConfigJson('{"a":1,"nested":{"x":1}}', '{"b":2,"nested":{"x":2,"y":3}}', { mode: 'preserve-existing' }),
    JSON.stringify({ b: 2, nested: { x: 1, y: 3 }, a: 1 }),
  )

  // 8. probeCliVersion invalidates cache when script file arg changes (even when executable is static `node`)
  const dir = mkdtempSync(join(tmpdir(), 'aa-cli-script-fp-'))
  try {
    clearCliVersionCaches()
    const scriptPath = join(dir, 'fake-cli.mjs')
    writeFileSync(scriptPath, 'console.log("2.1.10 (Claude Code)")\n')
    const r1 = await probeCliVersion({
      agentId: 'claude',
      executable: process.execPath,
      prefixArgs: [scriptPath],
      versionArgs: ['--version'],
    })
    assert.equal(r1.parsedVersion, '2.1.10')
    writeFileSync(scriptPath, 'console.log("2.1.99 (Claude Code)") // updated content\n')
    const r2 = await probeCliVersion({
      agentId: 'claude',
      executable: process.execPath,
      prefixArgs: [scriptPath],
      versionArgs: ['--version'],
    })
    assert.equal(r2.parsedVersion, '2.1.99')
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})
