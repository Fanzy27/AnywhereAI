// Own stdio fixture of Codex's actual notification dialect; no external API.
import { createInterface } from 'node:readline'
const write = value => process.stdout.write(JSON.stringify(value) + '\n')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let turn = 0
createInterface({ input: process.stdin }).on('line', async line => {
  const request = JSON.parse(line)
  const reply = result => write({ id: request.id, result })
  const notice = (method, params) => write({ method, params })
  if (request.method === 'initialize') { reply({}); return }
  if (request.method === 'initialized') return
  if (request.method === 'thread/start') { reply({ thread: { id: 'fixture-thread' }, model: 'fixture-codex' }); return }
  if (request.method !== 'turn/start') { reply({}); return }
  const tid = `turn-${++turn}`
  const params = { threadId: 'fixture-thread', turnId: tid }
  reply({ turn: { id: tid } })
  notice('turn/started', { threadId: 'fixture-thread', turn: { id: tid } })
  notice('turn/started', { threadId: 'fixture-thread', turn: { id: tid } })
  notice('item/reasoning/summaryTextDelta', { ...params, itemId: 'r1', summaryIndex: 0, delta: '检查' })
  notice('item/completed', { ...params, item: { type: 'reasoning', id: 'r1', summary: [{ type: 'summary_text', text: '检查完成' }], content: [] } })
  notice('turn/plan/updated', { ...params, plan: [{ step: 'Check stream', status: 'inProgress' }] })
  notice('item/started', { ...params, item: { type: 'commandExecution', id: 'shell1' } })
  notice('item/commandExecution/outputDelta', { ...params, itemId: 'shell1', delta: 'running' })
  notice('item/completed', { ...params, item: { type: 'commandExecution', id: 'shell1', status: 'completed', aggregatedOutput: 'running done', exitCode: 0 } })
  notice('item/agentMessage/delta', { ...params, itemId: 'm1', delta: '你' })
  await sleep(120)
  notice('item/agentMessage/delta', { ...params, itemId: 'm1', delta: '好' })
  notice('item/completed', { ...params, item: { type: 'agentMessage', id: 'm1', text: '你好。', phase: 'final_answer' } })
  notice('item/completed', { ...params, item: { type: 'agentMessage', id: 'm1', text: '你好。', phase: 'final_answer' } })
  notice('turn/completed', { threadId: 'fixture-thread', turn: { id: tid, status: 'completed' } })
  notice('turn/completed', { threadId: 'fixture-thread', turn: { id: tid, status: 'completed' } })
  notice('item/agentMessage/delta', { ...params, itemId: 'm1', delta: 'late' })
})
process.on('SIGTERM', () => process.exit(0))
