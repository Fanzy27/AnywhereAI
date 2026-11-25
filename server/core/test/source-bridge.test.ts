/** Own file-bridge smoke: real Core HTTP, real embedded PG, real child process. */
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeEnv, stopShared, waitFor, type Env } from './helpers.ts'

let env: Env, dir: string, fixture: string, sourceId: string, token: string
const processes = new Set<ChildProcess>()
const output: string[] = []
const marker = 'bridge-body-must-not-appear-in-logs'
const bridge = fileURLToPath(new URL('../../../bridges/source-feed.mjs', import.meta.url))
const chatlab = {
  chatlab: { version: '0.0.2', generator: 'Test export' },
  meta: { name: 'Synthetic conversation', platform: 'wechat', type: 'private' },
  messages: [{ sender: 'test-sender', timestamp: 1763632800, type: 0, content: marker, platformMessageId: '18446744073709551615' }],
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aa-source-bridge-'))
  await mkdir(join(dir, 'home'))
  fixture = join(dir, 'export.json')
  await writeFile(fixture, JSON.stringify(chatlab))
  env = await makeEnv({ AA_DATA_DIR: join(dir, 'data') })
  const created = await env.http('POST', '/api/v1/sources', { body: { kind: 'wechat', name: 'Bridge test',connectionMode:'bridge',monitoring:{mode:'selected',targets:[{id:'wechat:private:Synthetic conversation',kind:'person',label:'Synthetic conversation',enabled:true,note:''}]} } })
  assert.equal(created.status, 201)
  sourceId = created.body.source.id
  token = created.body.token
})
after(async () => {
  await Promise.all([...processes].map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return }
    const force = setTimeout(() => child.kill('SIGKILL'), 3000)
    child.once('exit', () => { clearTimeout(force); resolve() })
    child.kill('SIGTERM')
  })))
  await env?.close()
  await stopShared()
  if (dir) await rm(dir, { recursive: true, force: true })
})

function start(extra: { watch?: boolean; env?: Record<string, string> } = {}) {
  const child = spawn(process.execPath, [bridge, fixture, ...(extra.watch ? ['--watch'] : [])], {
    cwd: dir,
    // No real CLI/model credentials, NODE_OPTIONS, or user proxy settings.
    env: { PATH: process.env.PATH, HOME: join(dir, 'home'), AA_HUB_URL: env.base, AA_SOURCE_TOKEN: token, ...extra.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  processes.add(child)
  let stdout = '', stderr = ''
  child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString(); output.push(chunk.toString()) })
  child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); output.push(chunk.toString()) })
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => { processes.delete(child); resolve({ code, signal, stdout, stderr }) })
  })
  return { child, done, get stdout() { return stdout } }
}

test('real bridge imports ChatLab and preserves a uint64 message id; rerun is idempotent', async () => {
  const first = await start().done
  assert.equal(first.code, 0)
  const firstReceipt=first.stdout.trim().split('\n').map(line=>JSON.parse(line)).find(r=>r.message==='export_received'); assert.equal(firstReceipt.accepted,1);assert.equal(firstReceipt.duplicates,0)
  const second = await start().done
  assert.equal(second.code, 0)
  assert.equal(second.stdout.trim().split('\n').map(line=>JSON.parse(line)).find(r=>r.message==='export_received').duplicates, 1)
  const page = await env.http('GET', `/api/v1/sources/${sourceId}/events`)
  assert.equal(page.status, 200)
  assert.equal(page.body.events.length, 1)
  assert.ok(page.body.events[0].externalId.endsWith('18446744073709551615'))
  assert.equal(page.body.events[0].text, marker)
})

test('paused source rejects bridge input rather than reporting success', async () => {
  assert.equal((await env.http('PATCH', `/api/v1/sources/${sourceId}`, { body: { paused: true } })).status, 200)
  const result = await start().done
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  assert.equal(JSON.parse(result.stderr).code, 'E_FORBIDDEN')
  await env.http('PATCH', `/api/v1/sources/${sourceId}`, { body: { paused: false } })
})

test('watch sends real authenticated heartbeat and stops on SIGTERM without a remaining process', async () => {
  const run = start({ watch: true })
  await waitFor(async () => {
    const list = await env.http('GET', '/api/v1/sources')
    return list.body.sources.find((s: { id: string }) => s.id === sourceId)?.lastHeartbeatAt != null
  }, 5000)
  await writeFile(fixture, JSON.stringify({ ...chatlab, messages: [...chatlab.messages, { ...chatlab.messages[0], content: marker + '-updated', platformMessageId: '18446744073709551614' }] }))
  await waitFor(async () => { const page=await env.http('GET', `/api/v1/sources/${sourceId}/events`);assert.equal(page.status,200);return page.body.events.length === 2 }, 40000, 500)
  run.child.kill('SIGTERM')
  const stopped = await run.done
  assert.equal(stopped.code, 0)
  assert.equal(processes.has(run.child), false)
  assert.throws(() => process.kill(run.child.pid!, 0), { code: 'ESRCH' })
})

test('normalized file works and input/URL errors never leak a token or content', async () => {
  await writeFile(fixture, JSON.stringify([{ externalId: 'normalized-1', occurredAt: '2026-11-20T10:00:00Z', kind: 'email', text: marker,subject:{id:'wechat:private:Synthetic conversation',kind:'person',label:'Synthetic conversation'} }]))
  assert.equal((await start({ env: { AA_SOURCE_FORMAT: 'normalized' } }).done).code, 0)
  const badUrl = await start({ env: { AA_HUB_URL: 'malformed-' + token } }).done
  assert.equal(badUrl.code, 1)
  assert.deepEqual(JSON.parse(badUrl.stderr), { level: 'error', code: 'E_HUB_URL_INVALID' })
  const credentialUrl = await start({ env: { AA_HUB_URL: `http://${token}:secret@127.0.0.1/` } }).done
  assert.deepEqual(JSON.parse(credentialUrl.stderr), { level: 'error', code: 'E_HTTPS_REQUIRED' })
  await writeFile(fixture, '{broken ' + marker)
  const broken = await start().done
  assert.equal(broken.code, 1)
  assert.deepEqual(JSON.parse(broken.stderr), { level: 'error', code: 'E_EXPORT_JSON' })
  assert.ok(!output.join('').includes(token))
  assert.ok(!output.join('').includes(marker))
  assert.ok(!env.logs.join('').includes(token))
  assert.ok(!env.logs.join('').includes(marker))
  assert.equal(processes.size, 0)
})

test('watch filters locally, publishes only catalog, and new selection ingests unchanged file on next scan', async () => {
  await writeFile(fixture, JSON.stringify(chatlab))
  const created=await env.http('POST','/api/v1/sources',{body:{kind:'wechat',name:'Scope bridge test',connectionMode:'bridge',monitoring:{mode:'selected',targets:[{id:'wechat:group:other',kind:'group',label:'Other selected thread',enabled:true,note:''}]}}})
  assert.equal(created.status,201)
  const privateId=created.body.source.id,privateToken=created.body.token
  const run=start({watch:true,env:{AA_SOURCE_TOKEN:privateToken}})
  await waitFor(async()=> (await env.http('GET',`/api/v1/sources/${privateId}/catalog`)).body.subjects?.some((s:{id:string})=>s.id==='wechat:private:Synthetic conversation'),5000,100)
  assert.equal((await env.http('GET',`/api/v1/sources/${privateId}/events`)).body.events.length,0)
  await env.http('PATCH',`/api/v1/sources/${privateId}`,{body:{monitoring:{mode:'selected',targets:[{id:'wechat:private:Synthetic conversation',kind:'person',label:'Synthetic conversation',enabled:true,note:'Only this private conversation'}]}}})
  await waitFor(async()=>{const page=await env.http('GET',`/api/v1/sources/${privateId}/events`);assert.equal(page.status,200);return page.body.events.length===1},40000,500)
  run.child.kill('SIGTERM');assert.equal((await run.done).code,0)
  assert.equal((await env.http('GET',`/api/v1/sources/${privateId}/events`)).body.events[0].text,marker)
  assert.ok(!output.join('').includes(privateToken));assert.ok(!output.join('').includes(marker))
  await env.http('DELETE',`/api/v1/sources/${privateId}`)
})
