/**
 * Device-side workspace facts of the 2026-11-22 workspace round (§设备节点): `node.workspace.list` reports the device
 * home, `node.workspace.browse` is a read-only directory browser over the DEVICE's filesystem, `node.workspace.create`
 * can land inside a browsed parent, and `node.session.configure` keeps the recents list ordered.
 * Over real WS + a fake hub; tmp directories only (the real ~/.dsh|.claude|.codex are never touched).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { parseResult, type MethodName, type ParamsOf, type ResultOf } from '@anywhereai/protocol'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

/** An in-process device whose default workspace sits inside its home (so browse crumbs start at home). */
async function device() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-ws-browse-')))
  const homeDir = join(root, 'home')
  const workspace = join(homeDir, 'AnywhereAI Workspace')
  mkdirSync(workspace, { recursive: true })
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const hub = await FakeHub.start()
  const adapter: AgentAdapter = {
    kind: 'test', detect: async () => ({ found: true, signedIn: 'yes' }), listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => {},
    async open(o) {
      const emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId, engineRef: () => o.engineRef ?? 'native-root', whenEngineRef: async () => o.engineRef ?? 'native-root',
        state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0, onEvent: cb => emitter.onEvent(cb),
        prompt: async () => {}, cancel: async () => {}, answer: async () => false, close: async () => {},
      }
    },
  }
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations, store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux' as const, os: { name: 'test' }, app: { name: 'test', version: '0' } }, agents: [{ id: 'test', adapter }],
  })
  hub.pairCodes.add('browse-code'); await node.link.pair('browse-code'); await node.start(); await waitFor(() => hub.hellos.length > 0)
  return {
    root, homeDir, workspace, node, hub,
    /** Hub -> node RPC whose result is required to satisfy the protocol schema, exactly as the real hub requires. */
    call: <M extends MethodName>(method: M, params: ParamsOf<M>) => hub.call(method, params).then((raw: unknown) => checked(method, raw)),
    cleanup: async () => { await node.stop(); await hub.close(); rmSync(root, { recursive: true, force: true }) },
  }
}

/** Assert a rejected hub call carries the given protocol error code. */
const rejectsWith = (p: Promise<unknown>, code: string): Promise<void> =>
  assert.rejects(p, (e: unknown) => (e as { code?: string }).code === code) as Promise<void>

/** The real hub parses every device result against the method schema; mirror it so a malformed shape fails here too. */
function checked<M extends MethodName>(method: M, result: unknown): ResultOf<M> {
  const parsed = parseResult(method, result)
  assert.ok(parsed.ok, `${method} result violates the protocol schema`)
  return parsed.value as ResultOf<M>
}

test('node.workspace.list reports the device account home next to the defaults', async () => {
  const d = await device()
  try {
    const list = await d.call('node.workspace.list', {})
    assert.equal(list.home, d.homeDir)
    assert.equal(list.defaultCwd, d.workspace)
    assert.equal(list.permissionMode, 'write')
    assert.deepEqual(list.recentProjects, [])
  } finally { await d.cleanup() }
})

test('browse defaults to the workspace: directories only, dot-directories hidden, case-insensitive order', async () => {
  const d = await device()
  try {
    mkdirSync(join(d.workspace, 'zeta')); mkdirSync(join(d.workspace, 'Alpha')); mkdirSync(join(d.workspace, 'beta')); mkdirSync(join(d.workspace, '.hidden'))
    writeFileSync(join(d.workspace, 'notes.txt'), 'x')
    const recentsBefore = (await d.call('node.workspace.list', {})).recentProjects
    const b = await d.call('node.workspace.browse', {})
    assert.equal(b.path, d.workspace)
    assert.equal(b.home, d.homeDir)
    assert.equal(b.parent, d.homeDir)
    assert.equal(b.crumbs[0]!.path, '/', 'crumbs always reach the filesystem root')
    assert.deepEqual(b.crumbs.slice(-2), [{ name: 'home', path: d.homeDir }, { name: 'AnywhereAI Workspace', path: d.workspace }])
    assert.deepEqual(b.entries.map((e: { name: string }) => e.name), ['Alpha', 'beta', 'zeta'], 'files are not choices; dot dirs hidden; case-insensitive order')
    assert.deepEqual(b.entries.map((e: { path: string }) => e.path), ['Alpha', 'beta', 'zeta'].map((n) => join(d.workspace, n)))
    assert.ok(b.entries.every((e: { hidden?: boolean }) => e.hidden === undefined))
    assert.deepEqual((await d.call('node.workspace.list', {})).recentProjects, recentsBefore, 'browse has no side effect')
  } finally { await d.cleanup() }
})

test('browse descends into a subdirectory, offers the way up, follows links and skips broken ones', async () => {
  const d = await device()
  try {
    const child = join(d.workspace, 'Alpha'); mkdirSync(child)
    const below = join(child, 'nested'); mkdirSync(below)
    const outside = join(d.root, 'outside'); mkdirSync(outside)
    symlinkSync(outside, join(d.workspace, 'linked'))
    symlinkSync(join(d.root, 'gone'), join(d.workspace, 'broken'))
    const b = await d.call('node.workspace.browse', { path: child })
    assert.equal(b.path, child)
    assert.equal(b.parent, d.workspace)
    assert.deepEqual(b.crumbs.slice(-3).map((c: { path: string }) => c.path), [d.homeDir, d.workspace, child])
    assert.deepEqual(b.entries.map((e: { name: string }) => e.name), ['nested'])
    const up = await d.call('node.workspace.browse', { path: b.parent })
    assert.equal(up.path, d.workspace)
    const linked = up.entries.find((e: { name: string }) => e.name === 'linked')
    assert.ok(linked !== undefined)
    assert.equal(linked.path, outside, 'a linked directory is listed by the directory it actually opens')
    assert.ok(!up.entries.some((e: { name: string }) => e.name === 'broken'))
  } finally { await d.cleanup() }
})

test('browse shows dot-directories only on request and flags them hidden', async () => {
  const d = await device()
  try {
    mkdirSync(join(d.workspace, '.secret')); mkdirSync(join(d.workspace, 'plain'))
    const hidden = await d.call('node.workspace.browse', { path: d.workspace })
    assert.deepEqual(hidden.entries.map((e: { name: string }) => e.name), ['plain'])
    const shown = await d.call('node.workspace.browse', { path: d.workspace, showHidden: true })
    assert.deepEqual(shown.entries.map((e: { name: string }) => e.name), ['.secret', 'plain'])
    assert.equal(shown.entries[0]!.hidden, true)
    assert.equal(shown.entries[1]!.hidden, undefined)
  } finally { await d.cleanup() }
})

test('browse allows reaching the filesystem root, expanding ~, and refuses invalid paths', async () => {
  const d = await device()
  try {
    await rejectsWith(d.call('node.workspace.browse', { path: 'home' }), 'E_VALIDATION')
    await rejectsWith(d.call('node.workspace.browse', { path: join(d.root, 'missing') }), 'E_VALIDATION')
    writeFileSync(join(d.workspace, 'notes.txt'), 'x')
    await rejectsWith(d.call('node.workspace.browse', { path: join(d.workspace, 'notes.txt') }), 'E_VALIDATION')
    // `..` is refused even when the resolved target is a perfectly valid directory (home exists).
    await rejectsWith(d.call('node.workspace.browse', { path: `${d.workspace}/../home` }), 'E_VALIDATION')
    await rejectsWith(d.call('node.workspace.browse', { path: `${d.workspace}\0` }), 'E_VALIDATION')

    // Filesystem root `/` is browsable and has no parent; first-level children report parent `/`.
    const rootListing = await d.call('node.workspace.browse', { path: '/', showHidden: true })
    assert.equal(rootListing.path, '/')
    assert.equal(rootListing.parent, undefined)
    assert.deepEqual(rootListing.crumbs, [{ name: '/', path: '/' }])
    assert.ok(rootListing.entries.length > 0, 'root filesystem lists top-level directories')
    const topDir = rootListing.entries.find((e: { path: string }) => e.path.startsWith('/') && !e.path.slice(1).includes('/'))
    assert.ok(topDir !== undefined, 'at least one direct top-level directory exists under /')
    const topListing = await d.call('node.workspace.browse', { path: topDir.path })
    assert.equal(topListing.parent, '/', 'first-level directories can navigate up to /')

    // `~` expands to device home directory.
    const tilde = await d.call('node.workspace.browse', { path: '~' })
    assert.equal(tilde.path, d.homeDir)
  } finally { await d.cleanup() }
})

test('browse and session.configure allow all directories including dotfiles and root', async () => {
  const d = await device()
  try {
    for (const dir of ['.cache', '.dsh', '.claude', '.codex']) mkdirSync(join(d.homeDir, dir, 'inside'), { recursive: true })
    const claude = await d.call('node.workspace.browse', { path: join(d.homeDir, '.claude') })
    assert.equal(claude.path, join(d.homeDir, '.claude'))
    assert.deepEqual(claude.entries.map((e: { name: string }) => e.name), ['inside'])
    const home = await d.call('node.workspace.browse', { path: d.homeDir, showHidden: true })
    assert.equal(home.path, d.homeDir)
    assert.equal(home.crumbs[0]!.path, '/', 'crumbs walk all the way up to /')
    for (const dir of ['.cache', '.dsh', '.claude', '.codex', 'AnywhereAI Workspace']) {
      assert.ok(home.entries.some((e: { name: string }) => e.name === dir), `expected ${dir} in home entries`)
    }
    // Session cwd can also target the filesystem root or dotfiles.
    await d.call('node.session.open', { sessionId: 's-root', agentId: 'test', mode: 'new', writes: true, permissionMode: 'write', cwd: '/' })
    await d.call('node.session.configure', { sessionId: 's-root', cwd: join(d.homeDir, '.claude') })
  } finally { await d.cleanup() }
})

test('browse bounds one level at 2000 directories', async () => {
  const d = await device()
  try {
    for (let i = 0; i < 2_005; i++) mkdirSync(join(d.workspace, `d${String(i).padStart(4, '0')}`))
    const b = await d.call('node.workspace.browse', {})
    assert.equal(b.entries.length, 2_000)
    assert.equal(b.entries[0]!.name, 'd0000')
    assert.equal(b.entries.at(-1)!.name, 'd1999')
  } finally { await d.cleanup() }
})

test('workspace.create with a parent makes one 0700 folder inside it, remembers it, and keeps the legacy path', async () => {
  const d = await device()
  try {
    const created = await d.call('node.workspace.create', { name: 'notes', parent: d.workspace })
    assert.equal(created.cwd, join(d.workspace, 'notes'))
    assert.equal(statSync(created.cwd).mode & 0o777, 0o700)
    assert.deepEqual((await d.call('node.workspace.browse', {})).entries.map((e: { name: string }) => e.name), ['notes'])
    assert.equal((await d.call('node.workspace.list', {})).recentProjects[0], created.cwd)
    // No parent: the old `<workspace>/projects/<name>` shape is untouched.
    assert.equal((await d.call('node.workspace.create', { name: 'proj' })).cwd, join(d.workspace, 'projects', 'proj'))
    // A missing parent is a failure, never invented.
    await rejectsWith(d.call('node.workspace.create', { name: 'x', parent: join(d.workspace, 'missing') }), 'E_VALIDATION')
    writeFileSync(join(d.workspace, 'file.txt'), 'x')
    await rejectsWith(d.call('node.workspace.create', { name: 'x', parent: join(d.workspace, 'file.txt') }), 'E_VALIDATION')
    await rejectsWith(d.call('node.workspace.create', { name: '..', parent: d.workspace }), 'E_VALIDATION')
    // The target must really land inside the parent: an existing link that escapes it is refused.
    const outside = join(d.root, 'outside'); mkdirSync(outside)
    symlinkSync(outside, join(d.workspace, 'escape'))
    await rejectsWith(d.call('node.workspace.create', { name: 'escape', parent: d.workspace }), 'E_FORBIDDEN')
  } finally { await d.cleanup() }
})

test('session.configure remembers a switched directory first in recentProjects', async () => {
  const d = await device()
  try {
    await d.call('node.session.open', { sessionId: 's1', agentId: 'test', mode: 'new', writes: true, permissionMode: 'write' })
    const made = await d.call('node.workspace.create', { name: 'switched', parent: d.workspace })
    assert.equal((await d.call('node.workspace.list', {})).recentProjects[0], made.cwd, 'create already remembered it')
    await d.call('node.session.configure', { sessionId: 's1', cwd: made.cwd })
    assert.equal((await d.call('node.workspace.list', {})).recentProjects[0], made.cwd)
    await d.call('node.session.configure', { sessionId: 's1', cwd: null })
    let list = await d.call('node.workspace.list', {})
    assert.equal(list.recentProjects[0], d.workspace, 'switching to the default workspace moves it to the front')
    assert.ok(list.recentProjects.includes(made.cwd))
    await d.call('node.session.configure', { sessionId: 's1', cwd: made.cwd })
    list = await d.call('node.workspace.list', {})
    assert.equal(list.recentProjects[0], made.cwd)
    assert.equal(new Set(list.recentProjects).size, list.recentProjects.length, 'recents never duplicate a directory')
  } finally { await d.cleanup() }
})
