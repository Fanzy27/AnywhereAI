#!/usr/bin/env node
// Fake codex app-server: speaks JSON-RPC over stdio. Scenario driven by input.
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
let nextId = 100
const peer = { pending: new Map() }
const send = (method, params, timeout = 30000) => new Promise((resolve, reject) => {
  const id = ++nextId; peer.pending.set(id, { resolve, reject })
  write({ jsonrpc: '2.0', id, method, params }); setTimeout(() => { if (peer.pending.delete(id)) reject(new Error('timeout')) }, timeout)
})
const notify = (method, params) => write({ jsonrpc: '2.0', method, params })
let threadSeq = 0
const threads = new Map()
rl.on('line', async (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) { const c = peer.pending.get(m.id); if (c) { peer.pending.delete(m.id); m.error ? c.reject(Object.assign(new Error(m.error.message), m.error)) : c.resolve(m.result) } return }
  if (typeof m.method !== 'string') return
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  const refuse = (c, msg) => write({ jsonrpc: '2.0', id: m.id, error: { code: c, message: msg } })
  if (m.method === 'initialize') { respond({ serverInfo: { name: 'fake-codex', version: '0.1' } }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') {
    const id = `thread-${++threadSeq}`; threads.set(id, { cwd: m.params?.cwd, turn: null })
    respond({ thread: { id } }); return
  }
  if (m.method === 'thread/resume') { respond({}); return }
  if (m.method === 'thread/list') { respond({ threads: [...threads.entries()].map(([id, t]) => ({ id, cwd: t.cwd })) }); return }
  if (m.method === 'turn/start') {
    const tid = m.params?.threadId; const text = (m.params?.input ?? []).map(b => b.text ?? '').join('')
    const turnId = `turn-${String(Date.now())}`; const thread = threads.get(tid) ?? {}; thread.turn = turnId
    respond({ turn: { id: turnId } })
    notify('turn/started', { threadId: tid, turn: { id: turnId } })
    if (text.includes('NEEDAPPROVAL')) {
      const r = await send('item/commandExecution/requestApproval', { threadId: tid, reason: `run: ${text}`, command: 'dangerous-cmd', availableDecisions: ['accept', 'decline'], itemId: 'item-1' })
      if (r?.decision === 'accept') {
        notify('item/started', { threadId: tid, item: { type: 'commandExecution', id: 'item-1' } })
        notify('item/completed', { threadId: tid, item: { type: 'commandExecution', id: 'item-1', aggregatedOutput: 'done' } })
      }
    }
    notify('item/started', { threadId: tid, item: { type: 'agentMessage' } })
    notify('item/completed', { threadId: tid, item: { type: 'agentMessage', text: `echo:${text}` } })
    notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'success' } })
    return
  }
  if (m.method === 'turn/interrupt') { notify('turn/completed', { threadId: m.params?.threadId, turn: { id: m.params?.turnId, status: 'interrupted' } }); respond({}); return }
  if (m.method === 'turn/steer') { respond({}); return }
  refuse(-32601, `unknown method: ${m.method}`)
})
rl.on('close', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
