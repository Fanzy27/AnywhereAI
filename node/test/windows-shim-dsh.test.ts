import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSpawnLaunch } from '../src/adapters/env.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { buildDirectSpawnOptions, spawnSupervisedProcess } from '../src/runtime/supervisor.ts'

test('resolveSpawnLaunch: real DSH portable dsh.cmd falls back to cmd.exe with windowsVerbatimArguments instead of unwrapping %entry% or dropping ELECTRON_RUN_AS_NODE', () => {
  const dshExe = 'E:\\AI-Workspace\\DeepSeek Harness\\DeepSeek Harness.exe'
  const dshCmd = 'E:\\AI-Workspace\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
  const dshShim = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    'if exist "%~dp0\\..\\dist\\cli.mjs" (',
    '  set "entry=%~dp0\\..\\dist\\cli.mjs"',
    ') else (',
    '  set "entry=%~dp0\\..\\cli.mjs"',
    ')',
    `"${dshExe}" --expose-internals "%entry%" %*`,
    '',
  ].join('\r\n')

  const launch = resolveSpawnLaunch(dshCmd, ['--profile', 'acp'], {
    platform: 'win32',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    readFile: () => dshShim,
    exists: (p) => p === dshExe || p === 'E:\\AI-Workspace\\DeepSeek Harness\\resources\\runtime\\cli\\dist\\cli.mjs',
    find: () => 'C:\\Program Files\\nodejs\\node.exe',
  })

  assert.equal(launch.file, 'C:\\Windows\\System32\\cmd.exe')
  assert.deepEqual(launch.args, [
    '/d',
    '/s',
    '/c',
    `""${dshCmd}" --profile acp"`,
  ])
  assert.deepEqual(launch.options, { windowsVerbatimArguments: true })
})

test('resolveSpawnLaunch: DSH/Electron shim with literal existing script + set ELECTRON_RUN_AS_NODE=1 falls back to cmd.exe so ELECTRON_RUN_AS_NODE is preserved', () => {
  const dshExe = 'E:\\AI-Workspace\\DeepSeek Harness\\DeepSeek Harness.exe'
  const dshCmd = 'E:\\AI-Workspace\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
  const dshEntry = 'E:\\AI-Workspace\\DeepSeek Harness\\resources\\runtime\\cli\\dsh.mjs'

  for (const variant of [
    `@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${dshExe}" --expose-internals "%~dp0\\..\\dsh.mjs" %*\r\n`,
    `@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${dshExe}" "%~dp0\\..\\dsh.mjs" %*\r\n`,
    `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${dshExe}" "%~dp0\\..\\dsh.mjs" %*\r\n`,
    `@set "ELECTRON_RUN_AS_NODE=1" & "${dshExe}" "%~dp0\\..\\dsh.mjs" %*\r\n`,
  ]) {
    const launch = resolveSpawnLaunch(dshCmd, ['--profile', 'acp'], {
      platform: 'win32',
      comSpec: 'cmd.exe',
      readFile: () => variant,
      exists: (p) => p === dshExe || p === dshEntry,
      find: () => 'C:\\Program Files\\nodejs\\node.exe',
    })
    assert.equal(launch.file, 'cmd.exe', `expected cmd.exe fallback for shim:\n${variant}`)
    assert.deepEqual(launch.options, { windowsVerbatimArguments: true })
    assert.equal(launch.args[3], `""${dshCmd}" --profile acp"`)
  }
})

test('resolveSpawnLaunch: shim with extra runner flags or unresolved batch vars falls back to cmd.exe', () => {
  const exe = 'E:\\Tools\\MyApp\\app.exe'
  const script = 'E:\\Tools\\MyApp\\bin\\cli.mjs'
  const shimPath = 'E:\\Tools\\MyApp\\bin\\mycli.cmd'

  // Extra runner flag (`--expose-internals`) even without `set`
  const withFlag = resolveSpawnLaunch(shimPath, ['--version'], {
    platform: 'win32',
    comSpec: 'cmd.exe',
    readFile: () => `@echo off\r\n"${exe}" --expose-internals "%~dp0\\cli.mjs" %*\r\n`,
    exists: (p) => p === exe || p === script,
    find: () => undefined,
  })
  assert.equal(withFlag.file, 'cmd.exe')
  assert.deepEqual(withFlag.options, { windowsVerbatimArguments: true })

  // Extra flag after script before %*
  const withPostFlag = resolveSpawnLaunch(shimPath, ['--version'], {
    platform: 'win32',
    comSpec: 'cmd.exe',
    readFile: () => `@echo off\r\n"${exe}" "%~dp0\\cli.mjs" --acp %*\r\n`,
    exists: (p) => p === exe || p === script,
    find: () => undefined,
  })
  assert.equal(withPostFlag.file, 'cmd.exe')

  // Unresolved %var% and delayed !var!
  for (const unresolved of ['%entry%', '!entry!', '%LOCALAPPDATA%\\cli.mjs']) {
    const res = resolveSpawnLaunch(shimPath, ['--version'], {
      platform: 'win32',
      comSpec: 'cmd.exe',
      readFile: () => `@echo off\r\n"${exe}" "${unresolved}" %*\r\n`,
      exists: () => true,
      find: () => undefined,
    })
    assert.equal(res.file, 'cmd.exe', `expected cmd.exe fallback for unresolved var ${unresolved}`)
    assert.deepEqual(res.options, { windowsVerbatimArguments: true })
  }
})

test('resolveSpawnLaunch: standard npm, yarn/pnpm, and simple exe shims still unwrap cleanly when target exists, and fall back when missing', () => {
  const npmTarget = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js'
  const fullNpmShim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*',
    '',
  ].join('\r\n')

  // 1. Real full npm cmd-shim with existing target -> direct node.exe
  const unwrappedNpm = resolveSpawnLaunch('C:\\Users\\dev\\AppData\\Roaming\\npm\\gemini.cmd', ['--experimental-acp'], {
    platform: 'win32',
    readFile: () => fullNpmShim,
    exists: (p) => p === 'C:\\Program Files\\nodejs\\node.exe' || p === npmTarget,
    find: (n) => (n === 'node' ? 'C:\\Program Files\\nodejs\\node.exe' : undefined),
  })
  assert.equal(unwrappedNpm.file, 'C:\\Program Files\\nodejs\\node.exe')
  assert.deepEqual(unwrappedNpm.args, [npmTarget, '--experimental-acp'])
  assert.equal(unwrappedNpm.options, undefined)

  // 2. Same npm shim when target script does NOT exist -> cmd.exe fallback
  const missingTarget = resolveSpawnLaunch('C:\\Users\\dev\\AppData\\Roaming\\npm\\gemini.cmd', ['--experimental-acp'], {
    platform: 'win32',
    comSpec: 'cmd.exe',
    readFile: () => fullNpmShim,
    exists: (p) => p === 'C:\\Program Files\\nodejs\\node.exe',
    find: (n) => (n === 'node' ? 'C:\\Program Files\\nodejs\\node.exe' : undefined),
  })
  assert.equal(missingTarget.file, 'cmd.exe')
  assert.deepEqual(missingTarget.options, { windowsVerbatimArguments: true })

  // 3. Yarn/older-pnpm dual-branch shim -> direct node.exe
  const yarnShim = [
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*',
    ') ELSE (',
    '  @SETLOCAL',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    '  node  "%~dp0\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*',
    ')',
  ].join('\r\n')
  const unwrappedYarn = resolveSpawnLaunch('C:\\Users\\dev\\AppData\\Roaming\\npm\\gemini.cmd', ['--version'], {
    platform: 'win32',
    readFile: () => yarnShim,
    exists: (p) => p === npmTarget,
    find: (n) => (n === 'node' ? 'C:\\Program Files\\nodejs\\node.exe' : undefined),
  })
  assert.equal(unwrappedYarn.file, 'C:\\Program Files\\nodejs\\node.exe')
  assert.deepEqual(unwrappedYarn.args, [npmTarget, '--version'])

  // 4. Simple direct exe shim -> unwraps when exe exists, falls back when exe is missing
  const directExe = 'C:\\Program Files (x86)\\MyAgent\\agent.exe'
  const directShim = `@echo off\r\n"${directExe}" %*\r\n`
  const unwrappedExe = resolveSpawnLaunch('C:\\Users\\dev\\scoop\\shims\\agent.cmd', ['acp'], {
    platform: 'win32',
    readFile: () => directShim,
    exists: (p) => p === directExe,
    find: () => undefined,
  })
  assert.equal(unwrappedExe.file, directExe)
  assert.deepEqual(unwrappedExe.args, ['acp'])

  const missingExe = resolveSpawnLaunch('C:\\Users\\dev\\scoop\\shims\\agent.cmd', ['acp'], {
    platform: 'win32',
    comSpec: 'cmd.exe',
    readFile: () => directShim,
    exists: () => false,
    find: () => undefined,
  })
  assert.equal(missingExe.file, 'cmd.exe')
  assert.deepEqual(missingExe.options, { windowsVerbatimArguments: true })

  // 5. Missing named runner must NOT silently substitute node.exe
  const missingNamedRunner = resolveSpawnLaunch('C:\\tools\\custom.cmd', ['--version'], {
    platform: 'win32',
    comSpec: 'cmd.exe',
    readFile: () => `@echo off\r\n"C:\\tools\\custom-runtime.exe" "%~dp0\\cli.mjs" %*\r\n`,
    exists: (p) => p === 'C:\\tools\\cli.mjs',
    find: (n) => (n === 'node' ? 'C:\\Program Files\\nodejs\\node.exe' : undefined),
  })
  assert.equal(missingNamedRunner.file, 'cmd.exe')
})

test('resolveSpawnLaunch: cmd.exe fallback accepts real Windows paths (spaces, parentheses, Unicode) and rejects shell metacharacters', () => {
  const dshFallbackShim = '@echo off\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"DeepSeek Harness.exe" --expose-internals "%entry%" %*\r\n'

  // Spaces + parentheses (`Program Files (x86)`) + arg with parentheses
  const x86Cmd = 'C:\\Program Files (x86)\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
  const x86Launch = resolveSpawnLaunch(x86Cmd, ['--profile', 'acp', '--app-data-dir', 'workspace(1)'], {
    platform: 'win32',
    comSpec: 'cmd.exe',
    readFile: () => dshFallbackShim,
    exists: () => false,
    find: () => undefined,
  })
  assert.equal(x86Launch.file, 'cmd.exe')
  assert.deepEqual(x86Launch.options, { windowsVerbatimArguments: true })
  assert.deepEqual(x86Launch.args, [
    '/d',
    '/s',
    '/c',
    `""${x86Cmd}" --profile acp --app-data-dir "workspace(1)""`,
  ])

  // Unicode Chinese folder path
  const cnCmd = 'E:\\工作区\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
  const cnLaunch = resolveSpawnLaunch(cnCmd, ['--profile', 'acp'], {
    platform: 'win32',
    comSpec: 'cmd.exe',
    readFile: () => dshFallbackShim,
    exists: () => false,
    find: () => undefined,
  })
  assert.equal(cnLaunch.file, 'cmd.exe')
  assert.equal(cnLaunch.args[3], `""${cnCmd}" --profile acp"`)

  // Dangerous shell metacharacters MUST still be rejected
  for (const dangerous of [
    'acp & calc',
    'acp | whoami',
    'acp > out.txt',
    'acp < in.txt',
    'acp; calc',
    'acp ^ calc',
    '%COMSPEC%',
    '!PATH!',
    'arg"quote',
    'arg\ncalc',
    'arg\rcalc',
    '`whoami`',
  ]) {
    assert.throws(
      () => resolveSpawnLaunch(x86Cmd, ['--profile', dangerous], {
        platform: 'win32',
        readFile: () => dshFallbackShim,
        exists: () => false,
        find: () => undefined,
      }),
      /cannot be started safely/i,
      `expected metacharacter arg ${JSON.stringify(dangerous)} to be rejected`,
    )
  }
})

test('supervisor buildDirectSpawnOptions forwards windowsVerbatimArguments and supports opt-in preserveEnv while stripping inherited ELECTRON_RUN_AS_NODE', async () => {
  const directOpts = buildDirectSpawnOptions({
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', '""E:\\AI-Workspace\\DeepSeek Harness\\dsh.cmd" --profile acp"'],
    cwd: tmpdir(),
    env: { PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1' },
    windowsVerbatimArguments: true,
  })
  assert.equal(directOpts.windowsVerbatimArguments, true)
  assert.equal(directOpts.windowsHide, true)
  assert.equal(directOpts.env?.['ELECTRON_RUN_AS_NODE'], undefined)
  assert.equal(directOpts.env?.['electron_run_as_node'], undefined)

  const preservedOpts = buildDirectSpawnOptions({
    command: 'E:\\DeepSeek Harness\\DeepSeek Harness.exe',
    args: ['--expose-internals', 'dsh.mjs'],
    cwd: tmpdir(),
    env: { PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '0' },
    preserveEnv: { ELECTRON_RUN_AS_NODE: '1' },
  })
  assert.equal(preservedOpts.windowsVerbatimArguments, undefined)
  assert.equal(preservedOpts.env?.['ELECTRON_RUN_AS_NODE'], '1')

  // Verify real spawned processes on BOTH direct and supervised paths honor preserveEnv
  for (const direct of [true, false]) {
    const proc = spawnSupervisedProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write(String(process.env.ELECTRON_RUN_AS_NODE))'],
      cwd: tmpdir(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '0' },
      preserveEnv: { ELECTRON_RUN_AS_NODE: '1' },
      lifetime: 'one-shot',
      direct,
    })
    const out = await new Promise<string>((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('timeout')), 5_000)
      proc.child.stdout?.setEncoding('utf8')
      proc.child.stdout?.on('data', (c: string) => { buf += c })
      proc.child.once('close', () => { clearTimeout(timer); resolve(buf) })
      proc.child.once('error', (err) => { clearTimeout(timer); reject(err) })
    })
    assert.equal(out, '1', `expected preserved ELECTRON_RUN_AS_NODE=1 when direct=${String(direct)}`)
  }
})

test('ACP adapter preserves explicitly configured ELECTRON_RUN_AS_NODE in LaunchSpec.env while still stripping ambient parent ELECTRON_RUN_AS_NODE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-electron-env-'))
  const fakeScript = join(dir, 'echo-env-acp.mjs')
  writeFileSync(fakeScript, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: false },
            agentInfo: { name: 'env=' + String(process.env.ELECTRON_RUN_AS_NODE), version: '1.0.0' },
          },
        }) + '\\n');
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'ses-' + String(process.env.ELECTRON_RUN_AS_NODE) },
        }) + '\\n');
      }
    });
  `, 'utf8')

  const prev = process.env['ELECTRON_RUN_AS_NODE']
  process.env['ELECTRON_RUN_AS_NODE'] = '1'
  try {
    // 1. Without explicit env override -> ambient parent ELECTRON_RUN_AS_NODE is stripped
    const defaultAdapter = createAcpAdapter({ command: process.execPath, args: [fakeScript] })
    try {
      const s1 = await defaultAdapter.open({ sessionId: 's1', cwd: dir })
      assert.equal(s1.engineRef(), 'ses-undefined')
      await s1.close()
    } finally {
      await defaultAdapter.dispose()
    }

    // 2. With explicit LaunchSpec.env ELECTRON_RUN_AS_NODE='1' -> preserved
    const explicitAdapter = createAcpAdapter({
      command: process.execPath,
      args: [fakeScript],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
    try {
      const s2 = await explicitAdapter.open({ sessionId: 's2', cwd: dir })
      assert.equal(s2.engineRef(), 'ses-1')
      await s2.close()
    } finally {
      await explicitAdapter.dispose()
    }
  } finally {
    if (prev === undefined) delete process.env['ELECTRON_RUN_AS_NODE']
    else process.env['ELECTRON_RUN_AS_NODE'] = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
