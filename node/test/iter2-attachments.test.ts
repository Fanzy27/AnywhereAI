import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { AttachmentCache, stripLocalAttachments } from '../src/attachments.ts'
import { buildClaudeUserContent } from '../src/adapters/claude-sdk.ts'
import { buildCodexUserInputs } from '../src/adapters/codex.ts'
import { buildAcpPromptBlocks } from '../src/adapters/acp.ts'
import { appendOarAttachmentNotes, createOarAdapter } from '../src/adapters/oar.ts'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter, AdapterSession, LocalAttachment } from '../src/adapters/types.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-att-')))
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

test('AttachmentCache downloads with device token, sanitizes traversal paths, enforces size/origin caps, and aligns 10 MiB base64Image limit', async () => {
  const root = tmp()
  const blobs = new Map<string, { data: Buffer; contentType: string }>([
    ['/api/v1/attachments/att_img', { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), contentType: 'image/png' }],
    ['/api/v1/attachments/att_doc', { data: Buffer.from('hello file', 'utf8'), contentType: 'text/plain' }],
    ['/api/v1/attachments/att_big', { data: Buffer.alloc(6 * 1024 * 1024, 0x41), contentType: 'image/png' }],
    ['/api/v1/attachments/att_gif', { data: Buffer.concat([Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]), Buffer.alloc(6 * 1024 * 1024 - 4, 0x42)]), contentType: 'image/gif' }],
    ['/api/v1/attachments/att_huge', { data: Buffer.alloc(11 * 1024 * 1024, 0x43), contentType: 'image/png' }],
  ])
  const authSeen: string[] = []
  const srv = createServer((req: IncomingMessage, res) => {
    authSeen.push(String(req.headers.authorization ?? ''))
    const entry = blobs.get(req.url ?? '')
    if (!entry) { res.statusCode = 404; res.end('missing'); return }
    res.setHeader('content-type', entry.contentType)
    res.setHeader('content-length', String(entry.data.length))
    res.end(entry.data)
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as { port: number }).port

  try {
    const cache = new AttachmentCache({
      rootDir: join(root, 'attachments'),
      hubUrl: `ws://127.0.0.1:${String(port)}/api/v1/link`,
      getToken: () => 'dev-tok-123',
      maxBytes: 12 * 1024 * 1024,
    })

    // Traversal names stay inside cache.rootDir
    const gifSize = 6 * 1024 * 1024 + 6
    const prepared = await cache.prepare('../../evil/ses_1', [
      { id: '../att_img', name: '../../../shot.png', kind: 'image', mediaType: 'image/png', size: 7, ref: '/api/v1/attachments/att_img' },
      { id: 'att_doc', name: 'notes.txt', kind: 'file', mediaType: 'text/plain', size: 10, ref: '/api/v1/attachments/att_doc' },
      { id: 'att_big', name: 'big.png', kind: 'image', mediaType: 'image/png', size: 6 * 1024 * 1024, ref: '/api/v1/attachments/att_big' },
      { id: 'att_gif', name: 'anim.gif', kind: 'image', mediaType: 'image/gif', size: gifSize, ref: '/api/v1/attachments/att_gif' },
      { id: 'att_huge', name: 'huge.png', kind: 'image', mediaType: 'image/png', size: 11 * 1024 * 1024, ref: '/api/v1/attachments/att_huge' },
    ])
    assert.equal(prepared.length, 5)
    assert.deepEqual(authSeen, ['Bearer dev-tok-123', 'Bearer dev-tok-123', 'Bearer dev-tok-123', 'Bearer dev-tok-123', 'Bearer dev-tok-123'])
    for (const p of prepared) {
      assert.ok(resolve(p.localPath).startsWith(cache.rootDir + sep), `path escaped root: ${p.localPath}`)
      assert.equal(existsSync(p.localPath), true)
    }
    assert.equal(prepared[0]!.base64Image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64'))
    assert.equal(prepared[1]!.base64Image, undefined)
    assert.ok(prepared[2]!.base64Image, 'images 5-10 MiB must compute base64Image under aligned 10 MiB cap')
    assert.equal(prepared[3]!.mediaType, 'image/gif', 'GIF animation must not be transcoded')
    assert.equal(prepared[3]!.base64Image, blobs.get('/api/v1/attachments/att_gif')!.data.toString('base64'))
    assert.equal(prepared[4]!.base64Image, undefined, 'images > 10 MiB must not compute base64Image')
    assert.equal(readFileSync(prepared[1]!.localPath, 'utf8'), 'hello file')
    await cache.cleanupSession('../../evil/ses_1')
    assert.equal(existsSync(prepared[0]!.localPath), false, 'cleanupSession removes cached session directory')

    // Rejects off-origin ref URLs (no bearer token leak)
    await assert.rejects(
      cache.prepare('ses_1', [{ id: 'x', name: 'x', kind: 'file', ref: 'https://evil.example.com/api/v1/attachments/x' }]),
      /connected hub/,
    )

    // Enforces maxBytes cap
    const smallCap = new AttachmentCache({
      rootDir: join(root, 'attachments2'),
      hubUrl: `ws://127.0.0.1:${String(port)}/api/v1/link`,
      getToken: () => 'dev-tok-123',
      maxBytes: 5,
    })
    await assert.rejects(
      smallCap.prepare('ses_1', [{ id: 'att_doc', name: 'notes.txt', kind: 'file', ref: '/api/v1/attachments/att_doc' }]),
      /maximum allowed size/,
    )

    // stripLocalAttachments drops localPath and base64Image
    const stripped = stripLocalAttachments(prepared)!
    assert.equal(stripped.length, 5)
    assert.equal('localPath' in stripped[0]!, false)
    assert.equal('base64Image' in stripped[0]!, false)
  } finally {
    await new Promise<void>((r) => srv.close(() => r()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('Adapters format LocalAttachment[] genuinely (Claude, Codex, ACP, OAR)', async () => {
  const img: LocalAttachment = {
    id: 'att_1',
    name: 'pic.png',
    kind: 'image',
    mediaType: 'image/png',
    size: 4,
    ref: '/api/v1/attachments/att_1',
    localPath: '/tmp/isolated/pic.png',
    base64Image: Buffer.from([1, 2, 3, 4]).toString('base64'),
  }
  const pdf: LocalAttachment = {
    id: 'att_2',
    name: 'spec.pdf',
    kind: 'file',
    mediaType: 'application/pdf',
    size: 100,
    ref: '/api/v1/attachments/att_2',
    localPath: '/tmp/isolated/spec.pdf',
  }

  // Claude: carries BOTH native base64 image block AND target-device localPath so the agent can view or script-process it
  const claudeBlocks = buildClaudeUserContent('Analyze', [img, pdf])
  assert.deepEqual(claudeBlocks, [
    { type: 'text', text: 'Analyze\n[Attachment: pic.png (/tmp/isolated/pic.png)]\n[Attachment: spec.pdf (/tmp/isolated/spec.pdf)]' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: img.base64Image } },
  ])

  // Codex: carries BOTH native localImage block AND target-device localPath note
  const codexInputs = buildCodexUserInputs('Analyze', [img, pdf])
  assert.deepEqual(codexInputs, [
    { type: 'text', text: 'Analyze\n[Attached image: pic.png at /tmp/isolated/pic.png]\n[Attached file: spec.pdf at /tmp/isolated/spec.pdf]', text_elements: [] },
    { type: 'localImage', path: '/tmp/isolated/pic.png' },
  ])

  // ACP (with image support vs without)
  assert.deepEqual(buildAcpPromptBlocks('', [img], true), [
    { type: 'text', text: '[Attached image: pic.png at /tmp/isolated/pic.png]' },
    { type: 'image', mimeType: 'image/png', data: img.base64Image },
  ])
  assert.deepEqual(buildAcpPromptBlocks('Look', [img], false), [
    { type: 'text', text: 'Look\n[Attached file: pic.png at /tmp/isolated/pic.png]' },
  ])

  // OAR note formatting & scripted OarSession event emission
  assert.equal(appendOarAttachmentNotes('Hi', [pdf]), 'Hi\n[Attached file: spec.pdf (application/pdf) at /tmp/isolated/spec.pdf]')
  const oar = createOarAdapter({ runtimeId: 'scripted' })
  const s = await oar.open({ sessionId: 'oar-att', cwd: tmpdir() })
  const events: SessionEventDraft[] = []
  s.onEvent((e) => events.push(e))
  await s.prompt(U(1), 'Read', { kind: 'user' }, [pdf])
  const userEv = events.find((e) => e.kind === 'user_message') as any
  assert.ok(userEv)
  assert.deepEqual(userEv.attachments, [{ id: 'att_2', name: 'spec.pdf', kind: 'file', mediaType: 'application/pdf', size: 100, ref: '/api/v1/attachments/att_2' }])
  await s.close()
})

test('DeviceNode + SessionQueue preserve attachments across prompt, after_turn flush, and queue_steer', async () => {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })

  // Start a tiny HTTP attachment server at the same port as FakeHub? Wait: FakeHub is WS-only,
  // so test attachment server separately or verify pass-through with no ref + real HTTP fetch on DeviceNode!
  const blobSrv = createServer((req, res) => {
    if (req.url === '/api/v1/attachments/att_q') {
      res.setHeader('content-type', 'image/png')
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      return
    }
    res.statusCode = 404; res.end()
  })
  await new Promise<void>((r) => blobSrv.listen(0, '127.0.0.1', () => r()))
  const blobPort = (blobSrv.address() as { port: number }).port

  const hub = await FakeHub.start()
  const receivedPrompts: Array<{ text: string; atts: readonly LocalAttachment[] | undefined }> = []
  const receivedSteers: Array<{ text: string; atts: readonly LocalAttachment[] | undefined }> = []
  let state: 'idle' | 'running' | 'closed' = 'idle'
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  let sid = 'S1'

  const session: AdapterSession = {
    sessionId: 'S1',
    engineRef: () => 'eng-1',
    whenEngineRef: () => Promise.resolve('eng-1'),
    state: () => state,
    canSteer: () => true,
    activeTasks: () => (state === 'running' ? 1 : 0),
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    prompt: async (id, text, _origin, atts) => {
      receivedPrompts.push({ text, atts })
      state = 'running'
      const wire = stripLocalAttachments(atts)
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', ...(wire ? { attachments: wire } : {}), receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    steer: async (id, text, _origin, atts) => {
      receivedSteers.push({ text, atts })
      const wire = stripLocalAttachments(atts)
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', ...(wire ? { attachments: wire } : {}), receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      return true
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({ fork: 'none', ask: [], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
    open: async (o) => { sid = o.sessionId; state = 'idle'; return session },
    dispose: async () => {},
  }

  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations,
    homeDir,
    store,
    device: { name: 'Att Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'stub-1', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  // Point AttachmentCache base URL to our HTTP blob test server while WS talks to FakeHub
  ;(node.attachments as unknown as { hubBaseUrl: string }).hubBaseUrl = `http://127.0.0.1:${String(blobPort)}`

  hub.pairCodes.add('pair-att-1')
  try {
    await node.link.pair('pair-att-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'hello')
    const work = join(root, 'work'); mkdirSync(work, { recursive: true })
    await hub.call('node.session.open', { agentId: 'stub-1', mode: 'new', cwd: work, writes: false, sessionId: 'SA1' })

    const attRef = { id: 'att_q', name: 'img.png', kind: 'image' as const, mediaType: 'image/png', size: 4, ref: '/api/v1/attachments/att_q' }
    await hub.call('node.session.send', { sessionId: 'SA1', inputId: U(1), text: '', when: 'now', attachments: [attRef] })
    assert.equal(receivedPrompts.length, 1)
    assert.equal(receivedPrompts[0]!.atts?.length, 1)
    assert.ok(receivedPrompts[0]!.atts![0]!.localPath.startsWith(join(root, 'aa-home', 'attachments')))
    assert.ok(receivedPrompts[0]!.atts![0]!.base64Image)

    // Queue while running (after_turn) + queue_steer
    await hub.call('node.session.send', { sessionId: 'SA1', inputId: U(2), text: '', when: 'after_turn', attachments: [attRef] })
    await hub.call('node.session.send', { sessionId: 'SA1', inputId: U(3), text: 'flush me', when: 'after_turn', attachments: [attRef] })
    const steerRes = await hub.call('node.session.queue_steer', { sessionId: 'SA1', inputId: U(2) })
    assert.equal(steerRes.steered, true)
    assert.equal(receivedSteers.length, 1)
    assert.equal(receivedSteers[0]!.atts?.length, 1)

    // Finish turn -> flushes U(3) with attachments
    state = 'idle'
    emit?.({ sessionId: 'SA1', agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    await waitFor(() => receivedPrompts.length === 2, 4000, 'flushed queued attachment')
    assert.equal(receivedPrompts[1]!.text, 'flush me')
    assert.equal(receivedPrompts[1]!.atts?.length, 1)
  } finally {
    await node.stop()
    await hub.close()
    await new Promise<void>((r) => blobSrv.close(() => r()))
    rmSync(root, { recursive: true, force: true })
  }
})
