/**
 * Built-in device tools: declaration, path whitelist, and `node.tool.call` over a real WS.
 * tmp dirs only; no real ~/.claude / ~/.codex / ~/.dsh is touched.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { buildDeviceTools } from '../src/tools.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-tools-')))

async function setup(exec = false) {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const vault = join(root, 'vault'); mkdirSync(vault)
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault, workspace } })
  return { root, homeDir, workspace, vault, locations, tools: buildDeviceTools({ locations, homeDir, exec, notify: async (title, body) => ({ shown: true, reason: `${title}:${body}` }) }) }
}

test('device tools: declared minimum set, absolute+.. validation, any OS path allowed, exec only on opt-in', async () => {
  const { root, homeDir, workspace, tools, locations } = await setup()
  assert.deepEqual(tools.map((t) => t.decl.name), ['fs.read', 'fs.list', 'fs.write', 'notify'])
  assert.deepEqual(tools.map((t) => t.decl.tier), ['read', 'read', 'act', 'act'])
  const read = tools[0]!.run, list = tools[1]!.run, write = tools[2]!.run, notify = tools[3]!.run
  await write({ path: join(workspace, 'a.txt'), content: 'hello device' })
  assert.deepEqual(await read({ path: join(workspace, 'a.txt') }), { path: join(workspace, 'a.txt'), text: 'hello device', bytes: 12, truncated: false })
  const listed = await list({ path: workspace }) as { entries: Array<{ name: string }> }
  assert.deepEqual(listed.entries.map((e) => e.name), ['a.txt'])
  assert.deepEqual(await notify({ title: 'hi', body: 'there' }), { shown: true, reason: 'hi:there' })
  await assert.rejects(read({ path: 'relative/path' }), (e: any) => e.code === 'E_VALIDATION')
  await assert.rejects(read({ path: `${workspace}/../home/x` }), (e: any) => e.code === 'E_VALIDATION')
  // Non-sensitive OS-readable paths remain allowed, while sensitive credential/agent-config dirs and Vault writes are blocked
  const passwd = await read({ path: '/etc/passwd' }) as { text: string }
  assert.match(passwd.text, /root/)
  mkdirSync(join(homeDir, '.claude'))
  writeFileSync(join(homeDir, '.claude', 'x.json'), '{}')
  await assert.rejects(read({ path: join(homeDir, '.claude', 'x.json') }), (e: any) => e.code === 'E_FORBIDDEN')
  mkdirSync(join(homeDir, '.codex'))
  await assert.rejects(write({ path: join(homeDir, '.codex', 'config.toml'), content: 'x' }), (e: any) => e.code === 'E_FORBIDDEN')
  assert.ok(tools.every((t) => t.decl.name !== 'shell.exec'), 'control tools are not declared without AA_DEVICE_EXEC=1')
  const withExec = buildDeviceTools({ locations, homeDir, exec: true })
  const exec = withExec.find((t) => t.decl.name === 'shell.exec')!
  assert.equal(exec.decl.tier, 'control')
  const out = await exec.run({ command: process.execPath, args: ['-e', 'process.stdout.write("ok")'], cwd: workspace }) as { exitCode: number; stdout: string; timedOut: boolean }
  assert.equal(out.exitCode, 0); assert.equal(out.stdout, 'ok'); assert.equal(out.timedOut, false)
  // the tools resolve within the roots it was built with, never the process cwd
  writeFileSync(join(root, 'outside.txt'), 'x')
  assert.equal((await read({ path: join(root, 'outside.txt') }) as { text: string }).text, 'x')
})

test('node.tool.call: declared tools run, undeclared ones answer E_TOOL_NOT_DECLARED', async () => {
  const { root, homeDir, workspace, locations, tools } = await setup()
  const hub = await FakeHub.start()
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [], tools, backoff: { baseMs: 20, capMs: 100 },
  })
  try {
    hub.pairCodes.add('tools-code-1234'); await node.link.pair('tools-code-1234'); await node.start()
    await waitFor(() => hub.hellos.length > 0)
    assert.deepEqual((hub.hellos[0] as any).node.tools.map((t: any) => [t.name, t.tier]), [['fs.read', 'read'], ['fs.list', 'read'], ['fs.write', 'act'], ['notify', 'act']])
    await hub.call('node.tool.call', { tool: 'fs.write', args: { path: join(workspace, 'b.txt'), content: 'via hub' }, requestId: 'r1' })
    const read = await hub.call('node.tool.call', { tool: 'fs.read', args: { path: join(workspace, 'b.txt') }, requestId: 'r2' })
    assert.equal(read.result.text, 'via hub')
    await assert.rejects(hub.call('node.tool.call', { tool: 'shell.exec', args: { command: 'id' }, requestId: 'r3' }), (e: any) => e.code === 'E_TOOL_NOT_DECLARED')
  } finally { await node.stop(); await hub.close() }
})
