#!/usr/bin/env node
// Recording stand-in for `claude` used by the dialect pack: logs argv + every stdin line (FAKE_CLAUDE_LOG) and emits a scripted
// stream-json conversation. It encodes OUR ASSUMPTIONS about the dialect; it proves nothing about the real CLI.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const LOG = process.env.FAKE_CLAUDE_LOG
const log = (kind, v) => { if (LOG) appendFileSync(LOG, `${JSON.stringify({ kind, v })}\n`) }
log('argv', process.argv.slice(2))
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { log('bad', line); return }
  log('stdin', m)
  if (m.type === 'user') {
    out({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'm' })
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } })
    out({ type: 'control_request', request_id: 'rq1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'tu1' } })
  } else if (m.type === 'control_response') {
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'final' }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: 'final' })
  }
})
rl.on('close', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
