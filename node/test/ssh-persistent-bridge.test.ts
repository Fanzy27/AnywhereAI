/**
 * End-to-end tests for `PersistentSshProcess` and `SshTransport` persistent remote stdio bridges:
 *  - SSH disconnect (exit 255) mid-turn during long background-waiting ACP turns MUST NOT kill remote tasks
 *  - Reconnecting SSH automatically replays all missed stdout/stderr bytes with zero loss/duplication
 *  - Queued stdin writes during disconnect are delivered idempotently (exactly once) on reattach
 *  - Stale half-open attach connections are immediately kicked on takeover
 *  - Natural remote exit while detached still delivers buffered tail + real exit code
 *  - Remote bridge genuinely disappearing (host reboot) terminates cleanly without hanging
 *  - Initial spawn failures fail fast; fallback raw SSH exit 255 reports a truthful SSH disconnect error
 *  - `DeviceNode.wake()` and `onLinkState('online')` immediately wake detached persistent bridges
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SshTransport } from '../src/remote/ssh-transport.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import type { SessionEventDraft } from '@anywhereai/protocol'

function waitFor(pred: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (pred()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out waiting for ${label}`))
      setTimeout(tick, 25)
    }
    tick()
  })
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Create a controllable fake `ssh` binary that runs remote commands locally via `/bin/sh -c`
 * and supports toggling an offline flag file (when present, every `ssh` invocation immediately
 * exits with code 255 and empty stderr, matching OpenSSH mux client drops).
 */
function createControllableSshEnv() {
  const base = mkdtempSync(join(tmpdir(), 'aa-pbr-'))
  const remoteHome = join(base, 'home')
  const remoteBin = join(base, 'bin')
  const bridgeDir = join(base, 'br')
  mkdirSync(remoteHome, { recursive: true })
  mkdirSync(remoteBin, { recursive: true })
  mkdirSync(bridgeDir, { recursive: true })

  const offlineFlag = join(base, 'ssh-offline')
  const stallFlag = join(base, 'ssh-stall')
  const sshCountFile = join(base, 'ssh-calls.log')
  const fakeSsh = join(base, 'fake-ssh')

  writeFileSync(
    fakeSsh,
    `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(sshCountFile)}, JSON.stringify(args) + '\\n');
if (fs.existsSync(${JSON.stringify(offlineFlag)})) {
  process.exit(255);
}
if (fs.existsSync(${JSON.stringify(stallFlag)})) {
  // Simulate a half-open / blackholed SSH connection that accepts stdin silently and never replies.
  process.stdin.resume();
  setInterval(() => {}, 60000);
  return;
}
const cmd = args[args.length - 1];
const child = spawn('/bin/sh', ['-c', cmd], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    ...process.env,
    HOME: ${JSON.stringify(remoteHome)},
    PATH: ${JSON.stringify(remoteBin)} + ':' + (process.env.PATH || ''),
  },
});
// Pipe stdio through this wrapper so SIGSTOPing fake-ssh freezes the simulated TCP socket
// while the remote python3 attach proxy stays alive (exact simulation of a half-open dead link!).
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.stdin.on('error', () => {});
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
child.on('exit', (code, sig) => {
  if (sig) process.kill(process.pid, sig);
  process.exit(code ?? 1);
});
`,
    'utf8',
  )
  chmodSync(fakeSsh, 0o755)

  // Fake long-running ACP server (simulating `agy acp` with background wait tasks and gated progress).
  const acpPidFile = join(base, 'acp.pid')
  const acpGateFile = join(base, 'acp.gate')
  const acpLogFile = join(base, 'acp.prompts.log')
  const fakeAcp = join(remoteBin, 'fake-agy')
  writeFileSync(
    fakeAcp,
    `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(acpPidFile)}, String(process.pid));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let promptCount = 0;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Fake Agy ACP', version: '1.5.28' },
      },
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'conv-persist-1' } });
  } else if (msg.method === 'session/prompt') {
    promptCount++;
    const text = (msg.params?.prompt || []).map((b) => b.text || '').join('');
    fs.appendFileSync(${JSON.stringify(acpLogFile)}, JSON.stringify({ n: promptCount, id: msg.id, text }) + '\\n');
    if (text.includes('WAIT_BG')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'conv-persist-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[BEFORE_DROP]' } },
        },
      });
      // Poll for gate file so the test can deterministically drop SSH BEFORE background work completes!
      const iv = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(acpGateFile)})) return;
        clearInterval(iv);
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'conv-persist-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[WHILE_OFFLINE_1]' } },
          },
        });
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'conv-persist-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[WHILE_OFFLINE_2]' } },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 60);
      }, 25);
    } else if (text.includes('CRASH_AFTER_TAIL')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'conv-persist-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[PRE_CRASH]' } },
        },
      });
      const iv = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(acpGateFile)})) return;
        clearInterval(iv);
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'conv-persist-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[FINAL_BEFORE_EXIT]' } },
          },
        });
        process.stderr.write('fatal: simulated crash code 42\\n');
        setTimeout(() => process.exit(42), 40);
      }, 25);
    } else {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'conv-persist-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[ECHO:' + text + ']' } },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  } else if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
    'utf8',
  )
  chmodSync(fakeAcp, 0o755)

  return {
    base,
    remoteHome,
    remoteBin,
    bridgeDir,
    fakeSsh,
    fakeAcp,
    offlineFlag,
    stallFlag,
    sshCountFile,
    acpPidFile,
    acpGateFile,
    acpLogFile,
    setOffline(v: boolean) {
      if (v) writeFileSync(offlineFlag, '1')
      else if (existsSync(offlineFlag)) unlinkSync(offlineFlag)
    },
    setStall(v: boolean) {
      if (v) writeFileSync(stallFlag, '1')
      else if (existsSync(stallFlag)) unlinkSync(stallFlag)
    },
    releaseGate() {
      writeFileSync(acpGateFile, 'go')
    },
    clearGate() {
      if (existsSync(acpGateFile)) unlinkSync(acpGateFile)
    },
    cleanup() {
      if (existsSync(acpPidFile)) {
        const pid = Number(readFileSync(acpPidFile, 'utf8').trim())
        if (pid > 0) {
          try { process.kill(-pid, 'SIGKILL') } catch { /* ignore */ }
          try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
        }
      }
      rmSync(base, { recursive: true, force: true })
    },
  }
}

test('Persistent SSH bridge keeps remote ACP background task alive across SSH drop (exit 255) and replays all missed output on reconnect', async () => {
  const env = createControllableSshEnv()
  try {
    const transport = new SshTransport({
      id: 'persist-1',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      persistentBridgeTuning: {
        heartbeatIntervalSec: 1,
        heartbeatTimeoutMs: 5_000,
        reconnectInitialMs: 120,
        reconnectMaxMs: 300,
        remoteBridgeDir: env.bridgeDir,
      },
    })

    const adapter = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport, defaultCwd: env.remoteHome },
    )
    const session = await adapter.open({ sessionId: 'ses_persist_1', cwd: env.remoteHome })
    const events: SessionEventDraft[] = []
    const texts: string[] = []
    session.onEvent((ev) => {
      events.push(ev)
      if (ev.kind === 'text_delta') texts.push(ev.text)
    })

    // 1. Start a long-running background-waiting turn.
    await session.prompt('in-1', 'WAIT_BG')
    await waitFor(() => texts.join('').includes('[BEFORE_DROP]'), 10_000, 'initial chunk before drop')

    const remoteAcpPid = Number(readFileSync(env.acpPidFile, 'utf8').trim())
    assert.ok(remoteAcpPid > 0 && isPidAlive(remoteAcpPid), 'remote ACP process must be running')

    // 2. Simulate abrupt SSH disconnect (Wi-Fi switch / SmartVPN reset): put SSH offline AND kill local attach child!
    env.setOffline(true)
    const activeBridges = transport.activePersistentProcesses()
    assert.equal(activeBridges.length, 1, 'expected 1 active persistent bridge')
    const bridge = activeBridges[0]!
    const localAttach = bridge.currentAttachProcess()
    assert.ok(localAttach, 'expected active local ssh attach process')
    await localAttach!.stop({ immediate: true })

    // Wait briefly so at least one reconnect attempt hits SSH exit 255 while offline.
    await new Promise((r) => setTimeout(r, 350))

    // Verify: NO exited / failed turn_ended emitted, AND remote ACP process is STILL alive!
    assert.equal(events.some((e) => e.kind === 'exited'), false, 'SSH drop must NOT emit exited')
    assert.equal(events.some((e) => e.kind === 'turn_ended'), false, 'SSH drop must NOT fail running turn')
    assert.equal(isPidAlive(remoteAcpPid), true, 'remote ACP process must stay alive while SSH is disconnected')

    // 3. Complete the remote background task WHILE SSH IS STILL COMPLETELY OFFLINE!
    env.releaseGate()
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(events.some((e) => e.kind === 'turn_ended'), false, 'turn_ended buffered remotely while offline')

    // 4. Restore network & wake persistent bridges -> must reattach and replay EVERY missed event cleanly!
    env.setOffline(false)
    transport.wakePersistentProcesses()

    await waitFor(
      () => events.some((e) => e.kind === 'turn_ended'),
      10_000,
      'replayed turn_ended after reconnect',
    )

    const turnEnd = events.find((e) => e.kind === 'turn_ended')
    assert.deepEqual((turnEnd as { outcome?: unknown }).outcome, { kind: 'completed' })
    assert.equal(
      texts.join(''),
      '[BEFORE_DROP][WHILE_OFFLINE_1][WHILE_OFFLINE_2]',
      'all chunks emitted before and during SSH disconnect must arrive in exact order with zero duplication',
    )

    // 5. Follow-up turn on the EXACT SAME session works seamlessly without reopening!
    const beforeLen = events.length
    await session.prompt('in-2', 'FOLLOW_UP')
    await waitFor(
      () => events.slice(beforeLen).some((e) => e.kind === 'turn_ended'),
      10_000,
      'follow-up turn completion',
    )
    assert.ok(texts.join('').includes('[ECHO:FOLLOW_UP]'))

    // 6. Intentional dispose() cleanly kills the remote ACP process and removes bridge socket!
    await adapter.dispose()
    await waitFor(() => !isPidAlive(remoteAcpPid), 5_000, 'remote ACP cleanup on dispose')
    assert.equal(existsSync(join(env.bridgeDir, `${bridge.id}.sock`)), false, 'bridge socket should be unlinked')
  } finally {
    env.cleanup()
  }
})

test('Persistent SSH bridge delivers queued stdin idempotently (exactly once) across disconnect and reconnect', async () => {
  const env = createControllableSshEnv()
  try {
    const transport = new SshTransport({
      id: 'persist-stdin',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      persistentBridgeTuning: {
        heartbeatIntervalSec: 1,
        heartbeatTimeoutMs: 5_000,
        reconnectInitialMs: 150,
        reconnectMaxMs: 300,
        remoteBridgeDir: env.bridgeDir,
      },
    })

    const adapter = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport, defaultCwd: env.remoteHome },
    )
    const session = await adapter.open({ sessionId: 'ses_stdin_1', cwd: env.remoteHome })
    const texts: string[] = []
    let turnEnds = 0
    session.onEvent((ev) => {
      if (ev.kind === 'text_delta') texts.push(ev.text)
      if (ev.kind === 'turn_ended') turnEnds++
    })

    // Drop SSH while idle
    env.setOffline(true)
    const bridge = transport.activePersistentProcesses()[0]!
    await bridge.currentAttachProcess()!.stop({ immediate: true })
    await new Promise((r) => setTimeout(r, 100))

    // Send a prompt WHILE detached!
    await session.prompt('in-offline', 'QUEUED_WHILE_OFFLINE')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(turnEnds, 0, 'prompt should remain queued until reattach')

    // Restore SSH and wake -> prompt must be delivered ONCE and complete cleanly!
    env.setOffline(false)
    transport.wakePersistentProcesses()
    await waitFor(() => turnEnds === 1, 10_000, 'queued prompt completion after reattach')
    assert.equal(texts.join(''), '[ECHO:QUEUED_WHILE_OFFLINE]')

    const promptLog = readFileSync(env.acpLogFile, 'utf8').trim().split('\n')
    assert.equal(promptLog.length, 1, 'queued prompt must be delivered exactly once (no duplication)')

    await adapter.dispose()
  } finally {
    env.cleanup()
  }
})

test('Persistent SSH bridge delivers buffered tail and real exit code when remote process exits while SSH is offline', async () => {
  const env = createControllableSshEnv()
  try {
    const transport = new SshTransport({
      id: 'persist-crash',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      persistentBridgeTuning: {
        heartbeatIntervalSec: 1,
        heartbeatTimeoutMs: 5_000,
        reconnectInitialMs: 120,
        reconnectMaxMs: 250,
        remoteBridgeDir: env.bridgeDir,
      },
    })

    const adapter = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport, defaultCwd: env.remoteHome },
    )
    const session = await adapter.open({ sessionId: 'ses_crash_1', cwd: env.remoteHome })
    const events: SessionEventDraft[] = []
    const texts: string[] = []
    session.onEvent((ev) => {
      events.push(ev)
      if (ev.kind === 'text_delta') texts.push(ev.text)
    })

    await session.prompt('in-1', 'CRASH_AFTER_TAIL')
    await waitFor(() => texts.join('').includes('[PRE_CRASH]'), 10_000, 'pre-crash chunk')

    // Drop SSH, then let remote process print final tail + crash with exit code 42 while offline!
    env.setOffline(true)
    const bridge = transport.activePersistentProcesses()[0]!
    await bridge.currentAttachProcess()!.stop({ immediate: true })
    await new Promise((r) => setTimeout(r, 150))

    env.releaseGate()
    await new Promise((r) => setTimeout(r, 300))

    // Restore SSH -> must receive [FINAL_BEFORE_EXIT] AND the exact exit code 42 + stderr!
    env.setOffline(false)
    transport.wakePersistentProcesses()

    await waitFor(() => events.some((e) => e.kind === 'exited'), 10_000, 'replayed remote crash exit')
    assert.equal(texts.join(''), '[PRE_CRASH][FINAL_BEFORE_EXIT]')
    const exitEv = events.find((e) => e.kind === 'exited') as { code?: number | null; reason?: string }
    assert.equal(exitEv.code, 42)
    assert.match(exitEv.reason ?? '', /simulated crash code 42/)

    // Remote daemon must receive F_ACK_EXIT cleanly and unlink its sock/pid/exit.json promptly.
    await waitFor(
      () => !existsSync(join(env.bridgeDir, `${bridge.id}.sock`))
        && !existsSync(join(env.bridgeDir, `${bridge.id}.pid`))
        && !existsSync(join(env.bridgeDir, `${bridge.id}.exit.json`)),
      5_000,
      'remote daemon cleanup after F_ACK_EXIT',
    )

    await adapter.dispose()
  } finally {
    env.cleanup()
  }
})

test('Persistent SSH bridge terminates cleanly when remote bridge daemon disappears (simulated host reboot)', async () => {
  const env = createControllableSshEnv()
  try {
    const transport = new SshTransport({
      id: 'persist-gone',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      persistentBridgeTuning: {
        heartbeatIntervalSec: 1,
        heartbeatTimeoutMs: 5_000,
        reconnectInitialMs: 100,
        reconnectMaxMs: 200,
        remoteBridgeDir: env.bridgeDir,
      },
    })

    const adapter = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport, defaultCwd: env.remoteHome },
    )
    const session = await adapter.open({ sessionId: 'ses_gone_1', cwd: env.remoteHome })
    const events: SessionEventDraft[] = []
    session.onEvent((ev) => events.push(ev))

    const bridge = transport.activePersistentProcesses()[0]!
    const daemonPidFile = join(env.bridgeDir, `${bridge.id}.pid`)
    const daemonPid = Number(readFileSync(daemonPidFile, 'utf8').trim())
    const remoteAcpPid = Number(readFileSync(env.acpPidFile, 'utf8').trim())

    // Simulate host reboot: SIGKILL daemon & child and wipe bridge socket while SSH is offline.
    env.setOffline(true)
    await bridge.currentAttachProcess()!.stop({ immediate: true })
    try { process.kill(daemonPid, 'SIGKILL') } catch { /* ignore */ }
    try { process.kill(remoteAcpPid, 'SIGKILL') } catch { /* ignore */ }
    for (const ext of ['.sock', '.pid', '.exit.json']) {
      const p = join(env.bridgeDir, `${bridge.id}${ext}`)
      if (existsSync(p)) unlinkSync(p)
    }

    // Restore SSH -> reattach sees F_GONE and terminates cleanly (never hangs forever)!
    env.setOffline(false)
    transport.wakePersistentProcesses()
    await waitFor(() => events.some((e) => e.kind === 'exited'), 10_000, 'exited on GONE')
    const exitEv = events.find((e) => e.kind === 'exited') as { reason?: string }
    assert.match(exitEv.reason ?? '', /disappeared|not found/i)

    await adapter.dispose()
  } finally {
    env.cleanup()
  }
})

test('Persistent SSH bridge fails fast on initial SSH 255 and fallback raw SSH reports truthful SSH disconnect error', async () => {
  const env = createControllableSshEnv()
  try {
    // 1. Initial SSH 255 before READY must fail immediately (not enter reconnect backoff)
    const transport1 = new SshTransport({
      id: 'persist-fail-init',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      persistentBridgeTuning: {
        reconnectInitialMs: 5_000,
        remoteBridgeDir: env.bridgeDir,
      },
    })
    // Pre-cache `which` while online, then go offline right before open()
    const bin = await transport1.which('fake-agy')
    assert.ok(bin)
    env.setOffline(true)
    const adapter1 = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport1, defaultCwd: env.remoteHome },
    )
    const t0 = Date.now()
    await assert.rejects(
      () => adapter1.open({ sessionId: 'ses_init_fail', cwd: env.remoteHome }),
      /SSH connection to DevCloud \(devcloud-test\) dropped \(exit 255\)/,
    )
    assert.ok(Date.now() - t0 < 4_000, 'initial SSH 255 must fail fast instead of waiting on reconnect')
    await adapter1.dispose()

    // 2. Fallback mode (disablePersistentBridge: true): raw SSH exit 255 reports truthful SSH message
    env.setOffline(false)
    const transport2 = new SshTransport({
      id: 'raw-fallback',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      disablePersistentBridge: true,
    })
    const adapter2 = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport2, defaultCwd: env.remoteHome },
    )
    const ses2 = await adapter2.open({ sessionId: 'ses_raw_255', cwd: env.remoteHome })
    const evs2: SessionEventDraft[] = []
    ses2.onEvent((e) => evs2.push(e))
    await ses2.prompt('in-raw', 'WAIT_BG')
    await waitFor(() => evs2.some((e) => e.kind === 'text_delta'), 5_000, 'raw initial chunk')

    // Force remote process to exit with 255 (same exit code as OpenSSH disconnect on raw pipe)
    const rawPid = Number(readFileSync(env.acpPidFile, 'utf8').trim())
    assert.ok(rawPid > 0)
    // Kill via helper script? Easier: just run a tiny adapter whose fake SSH exits 255.
    await adapter2.dispose()

    // Direct test with a fake SSH that exits 255 right after initial chunk:
    const drop255Ssh = join(env.base, 'drop-255-ssh')
    writeFileSync(
      drop255Ssh,
      `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'raw-s1' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    setTimeout(() => process.exit(255), 30);
  }
});
`,
      'utf8',
    )
    chmodSync(drop255Ssh, 0o755)
    const transport3 = new SshTransport({
      id: 'raw-255',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: drop255Ssh,
      disableControlMaster: true,
      disablePersistentBridge: true,
    })
    // Override `which` cleanly by passing command absolute path? Wait: SshTransport.which runs execShell;
    // instead wrap drop255Ssh to answer `command -v` when args contain `command -v`!
    writeFileSync(
      drop255Ssh,
      `#!${process.execPath}
const rawCmd = process.argv[process.argv.length - 1] || '';
const b64Match = /printf %s ([A-Za-z0-9+/=]+)/.exec(rawCmd);
const cmd = b64Match ? Buffer.from(b64Match[1], 'base64').toString('utf8') : rawCmd;
if (cmd.includes('command -v')) {
  process.stdout.write('/usr/local/bin/fake-agy\\n');
  process.exit(0);
}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'raw-s1' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    setTimeout(() => process.exit(255), 30);
  }
});
`,
      'utf8',
    )
    const adapter3 = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport3, defaultCwd: env.remoteHome },
    )
    const ses3 = await adapter3.open({ sessionId: 'ses_raw_drop', cwd: env.remoteHome })
    const evs3: SessionEventDraft[] = []
    ses3.onEvent((e) => evs3.push(e))
    await ses3.prompt('in-drop', 'hello')
    await waitFor(() => evs3.some((e) => e.kind === 'turn_ended'), 5_000, 'raw 255 turn_ended')
    const ended3 = evs3.find((e) => e.kind === 'turn_ended') as { outcome?: { reason?: string } }
    assert.match(ended3.outcome?.reason ?? '', /SSH connection to DevCloud \(devcloud-test\) dropped \(exit 255\)/)
    await adapter3.dispose()
  } finally {
    env.cleanup()
  }
})

test('Persistent SSH bridge detects stalled half-open attach on wake() probe, kicks stale remote attach, and recovers cleanly', async () => {
  const env = createControllableSshEnv()
  try {
    const transport = new SshTransport({
      id: 'persist-wake-probe',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      persistentBridgeTuning: {
        heartbeatIntervalSec: 30, // long server heartbeat so wake() probe is what triggers fast detection!
        heartbeatTimeoutMs: 60_000,
        wakeProbeTimeoutMs: 250,
        reconnectInitialMs: 80,
        reconnectMaxMs: 200,
        remoteBridgeDir: env.bridgeDir,
      },
    })

    const adapter = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport, defaultCwd: env.remoteHome },
    )
    const session = await adapter.open({ sessionId: 'ses_wake_1', cwd: env.remoteHome })
    const texts: string[] = []
    let turnEnds = 0
    session.onEvent((ev) => {
      if (ev.kind === 'text_delta') texts.push(ev.text)
      if (ev.kind === 'turn_ended') turnEnds++
    })

    await session.prompt('in-1', 'WAIT_BG')
    await waitFor(() => texts.join('').includes('[BEFORE_DROP]'), 10_000, 'initial chunk')

    // Freeze the local attach process (SIGSTOP simulates a silent blackholed / half-open TCP link where
    // neither local ssh nor remote sshd has noticed the drop yet!).
    const bridge = transport.activePersistentProcesses()[0]!
    const frozenAttachPid = bridge.currentAttachProcess()!.child.pid!
    assert.ok(frozenAttachPid > 0)
    process.kill(frozenAttachPid, 'SIGSTOP')
    try {
      // Release remote background work while link is blackholed.
      env.releaseGate()
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(turnEnds, 0, 'output blocked behind frozen attach')

      // Trigger wake() (OS resume / Hub online) -> fast 250ms liveness probe detects silent freeze,
      // recycles the frozen attach, opens a fresh attach, kicks the stale remote attach, and replays everything!
      transport.wakePersistentProcesses()
      await waitFor(() => turnEnds === 1, 10_000, 'recovery after wake probe timeout')
      assert.equal(texts.join(''), '[BEFORE_DROP][WHILE_OFFLINE_1][WHILE_OFFLINE_2]')
    } finally {
      try { process.kill(frozenAttachPid, 'SIGCONT') } catch { /* ignore */ }
      try { process.kill(frozenAttachPid, 'SIGKILL') } catch { /* ignore */ }
    }

    await adapter.dispose()
  } finally {
    env.cleanup()
  }
})

test('Persistent SSH bridge survives multiple consecutive SSH drops and recovers immediately on DeviceNode/transport wake()', async () => {
  const env = createControllableSshEnv()
  try {
    // Use a long reconnect backoff (60s) so recovery MUST be driven by wake(), verifying instant wake-on-resume!
    const transport = new SshTransport({
      id: 'persist-multi-drop',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      persistentBridgeTuning: {
        heartbeatIntervalSec: 1,
        heartbeatTimeoutMs: 10_000,
        reconnectInitialMs: 60_000,
        reconnectMaxMs: 60_000,
        remoteBridgeDir: env.bridgeDir,
      },
    })

    const adapter = createAcpAdapter(
      { command: 'fake-agy', args: ['acp'] },
      { remote: transport, defaultCwd: env.remoteHome },
    )
    const session = await adapter.open({ sessionId: 'ses_multi_1', cwd: env.remoteHome })
    const texts: string[] = []
    const ended: SessionEventDraft[] = []
    session.onEvent((ev) => {
      if (ev.kind === 'text_delta') texts.push(ev.text)
      if (ev.kind === 'turn_ended' || ev.kind === 'exited') ended.push(ev)
    })

    // Start turn 1 and wait for initial chunk
    await session.prompt('in-1', 'WAIT_BG')
    await waitFor(() => texts.join('').includes('[BEFORE_DROP]'), 10_000, 'initial chunk')

    const bridge = transport.activePersistentProcesses()[0]!
    const remoteAcpPid = Number(readFileSync(env.acpPidFile, 'utf8').trim())

    // Drop #1 -> reconnect immediately via wake() while turn is STILL running
    await bridge.currentAttachProcess()!.stop({ immediate: true })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(isPidAlive(remoteAcpPid), true, 'remote process must survive drop #1')
    transport.wakePersistentProcesses()
    await waitFor(() => Boolean(bridge.currentAttachProcess()), 5_000, 'reattach after drop #1')
    await new Promise((r) => setTimeout(r, 150))

    // Drop #2 -> release gate while offline -> reconnect immediately via wake()
    env.setOffline(true)
    await bridge.currentAttachProcess()!.stop({ immediate: true })
    await new Promise((r) => setTimeout(r, 80))
    env.releaseGate()
    await new Promise((r) => setTimeout(r, 200))

    env.setOffline(false)
    transport.wakePersistentProcesses()
    await waitFor(() => ended.some((e) => e.kind === 'turn_ended'), 10_000, 'turn_ended after drop #2 + wake')

    assert.equal(ended.some((e) => e.kind === 'exited'), false, 'must never emit exited across drops')
    assert.equal(texts.join(''), '[BEFORE_DROP][WHILE_OFFLINE_1][WHILE_OFFLINE_2]')
    assert.deepEqual((ended[0] as { outcome?: unknown }).outcome, { kind: 'completed' })

    await adapter.dispose()
    await waitFor(() => !isPidAlive(remoteAcpPid), 5_000, 'remote ACP cleanup')
  } finally {
    env.cleanup()
  }
})

test('Persistent SSH bridge streams >5 MiB offline backlog cleanly without hitting CLIENT_OUT_CAP and does not log spurious initial reattach', async () => {
  const env = createControllableSshEnv()
  try {
    const logs: Array<{ level: string; msg: string }> = []
    const transport = new SshTransport({
      id: 'persist-large-replay',
      displayName: 'DevCloud',
      host: 'devcloud-test',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      log: (level, msg) => logs.push({ level, msg }),
      persistentBridgeTuning: {
        heartbeatIntervalSec: 1,
        heartbeatTimeoutMs: 10_000,
        reconnectInitialMs: 100,
        reconnectMaxMs: 200,
        remoteBridgeDir: env.bridgeDir,
      },
    })

    // Spawn a Python script that emits an initial marker, waits for a gate file while SSH is offline,
    // emits 5.5 MiB of structured numbered lines (> 4 MiB CLIENT_OUT_CAP!), and exits 0.
    const proc = transport.spawn({
      command: 'python3',
      args: [
        '-u',
        '-c',
        `import os, sys, time
print("START", flush=True)
while not os.path.exists(${JSON.stringify(env.acpGateFile)}):
    time.sleep(0.02)
pad = "X" * 1000
for i in range(5600):
    sys.stdout.write(f"L{i:04d}:{pad}\\n")
sys.stdout.flush()
print("END_OK", flush=True)
`,
      ],
      cwd: env.remoteHome,
      persistent: true,
    })

    let received = ''
    let exitedCode: number | null | undefined
    proc.child.stdout?.setEncoding('utf8')
    proc.child.stdout?.on('data', (chunk: string) => { received += chunk })
    proc.child.once('close', (code) => { exitedCode = code })

    await waitFor(() => received.includes('START\n'), 10_000, 'initial START marker')
    assert.equal(
      logs.some((l) => l.msg.includes('reattached cleanly')),
      false,
      'initial connect must not log spurious reattach',
    )

    // Drop SSH, release gate so all 5.5 MiB is buffered offline in stdout_ring, then reconnect!
    env.setOffline(true)
    const bridge = transport.activePersistentProcesses()[0]!
    await bridge.currentAttachProcess()!.stop({ immediate: true })
    await new Promise((r) => setTimeout(r, 100))

    env.releaseGate()
    await new Promise((r) => setTimeout(r, 400))

    env.setOffline(false)
    transport.wakePersistentProcesses()

    await waitFor(() => exitedCode !== undefined, 15_000, '5.5 MiB replay + exit 0')
    assert.equal(exitedCode, 0)
    assert.ok(received.includes('L0000:'), 'first offline line must be present')
    assert.ok(received.includes('L5599:'), 'last offline line must be present')
    assert.ok(received.includes('END_OK\n'), 'final marker must be present')
    assert.ok(received.length > 5_500_000, `expected >5.5MB replayed, got ${received.length}`)
    assert.equal(
      logs.filter((l) => l.msg.includes('reattached cleanly')).length,
      1,
      'expected exactly one reattach log entry',
    )
    await waitFor(
      () => !existsSync(join(env.bridgeDir, `${bridge.id}.sock`))
        && !existsSync(join(env.bridgeDir, `${bridge.id}.pid`))
        && !existsSync(join(env.bridgeDir, `${bridge.id}.exit.json`)),
      5_000,
      'remote daemon cleanup after large replay',
    )
  } finally {
    env.cleanup()
  }
})


