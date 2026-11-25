import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, openSse, waitFor } from './helpers.ts'
import { VaultReplica } from '../../../node/src/vault-replica.ts'
const body = (text: string) => `---\ntype: note\ncreated: 2026-11-22\n---\n# Shared\n\n${text}\n`
test('whole-library HTTP/SSE + two Markdown replicas: writes, deletes, revert, reconnect, conflicts and protected source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-document-sync-'))
  const env = await makeEnv({ AA_DATA_DIR: join(root, 'core'), AA_DOC_WRITES_PER_MIN: '1000' })
  const a = await env.pairDevice('replica-a', 'client', 'write'), b = await env.pairDevice('replica-b', 'client', 'write')
  const device = await env.pairDevice('agent-source', 'device', 'write')
  const replica = (name: string, token: string, human = true) => new VaultReplica({ root: join(root, name), stateDir: join(root, name + '-state'), hubUrl: env.base, token: () => token, ...(human ? { clientToken: () => token } : {}) })
  const ra = replica('a', a.token), rb = replica('b', b.token), rd = replica('device', device.token, false)
  const guarded = new VaultReplica({ root: join(root,'guarded'), stateDir:join(root,'guarded-state'), hubUrl:env.base, token:()=>device.token, clientToken:()=>a.token })
  let sse: Awaited<ReturnType<typeof openSse>> | undefined
  const exists = async (path: string, expected: string | null) => { try { return await readFile(path, 'utf8') === expected } catch { return expected === null } }
  const write = async (path: string, text: string, revision?: number) => {
    const r = await env.http('POST', '/api/v1/docs/commit', { token: a.token, body: { session: 'ui', lang: 'en', writes: [{ path, body: text, ...(revision === undefined ? {} : { base_revision: revision }) }] } })
    assert.equal(r.body.ok, true, JSON.stringify(r.body)); return r.body
  }
  try {
    await write('projects/x/y', body('one'), 0)
    const snap = await env.http('GET', '/api/v1/docs/sync', { token: b.token })
    assert.equal(snap.status, 200); assert.equal(snap.body.asOfSeq, 1); assert.equal(snap.body.docs[0].body, body('one'))
    const ticket = await env.http('POST', '/api/v1/docs/sync-ticket', { token: b.token, body: {} })
    sse = await openSse(env.base + '/api/v1/docs/stream?ticket=' + ticket.body.ticket + '&after=1', null)
    assert.equal(sse.status, 200)
    assert.equal((await env.http('GET', '/api/v1/docs/stream?ticket=' + ticket.body.ticket)).status, 401)
    await ra.start(); await rb.start(); await rd.start()
    await waitFor(async () => await exists(join(root, 'a/projects/x/y.md'), body('one')) && await exists(join(root, 'b/projects/x/y.md'), body('one')))
    const t0 = Date.now(); await writeFile(join(root, 'a/projects/x/y.md'), body('from ordinary file'))
    await waitFor(() => exists(join(root, 'b/projects/x/y.md'), body('from ordinary file')), 8000)
    console.log('ordinary-file-to-second-replica-ms=' + (Date.now() - t0))
    await waitFor(() => sse!.msgs.some(c => c.body === body('from ordinary file')))
    const revision = (await env.http('GET', '/api/v1/docs/projects/x/y')).body.doc.revision
    assert.equal(revision, 2)
    await rb.stop(); await write('projects/x/y', body('while offline'), revision)
    await rb.start(); await waitFor(() => exists(join(root, 'b/projects/x/y.md'), body('while offline')))
    await rb.stop(); await writeFile(join(root, 'b/projects/x/y.md'), body('offline local only')); await rb.start()
    await waitFor(() => exists(join(root, 'a/projects/x/y.md'), body('offline local only')), 8000)
    assert.equal((await env.http('GET','/api/v1/docs/projects/x/y')).body.doc.revision,4)
    await rb.stop(); await writeFile(join(root, 'b/projects/x/y.md'), body('unsent local'))
    await write('projects/x/y', body('remote conflict'), 4)
    await rb.start(); assert.equal(await readFile(join(root, 'b/projects/x/y.md'), 'utf8'), body('unsent local')); assert.equal(rb.diagnostics()['projects/x/y']?.code, 'E_CONFLICT')
    await writeFile(join(root, 'b/projects/x/y.md'), body('remote conflict')); await waitFor(() => !rb.diagnostics()['projects/x/y'])
    const del = await env.http('POST', '/api/v1/docs/commit', { token: a.token, body: { session: 'ui', lang: 'en', deletes: [{ path: 'projects/x/y', base_revision: 5 }] } }); assert.equal(del.body.ok, true)
    await waitFor(async () => await exists(join(root, 'a/projects/x/y.md'), null) && await exists(join(root, 'b/projects/x/y.md'), null))
    const reverted = await env.http('POST', '/api/v1/docs/revert/' + del.body.changeset_id, { token: a.token, body: { session: 'ui' } }); assert.equal(reverted.body.ok, true)
    await waitFor(() => exists(join(root, 'b/projects/x/y.md'), body('remote conflict')))
    const create = await write('projects/revert-delete', body('temporary'), 0)
    const undoCreate = await env.http('POST', '/api/v1/docs/revert/' + create.changeset_id, { token: a.token, body: { session: 'ui' } }); assert.equal(undoCreate.body.ok, true)
    await Promise.all(Array.from({length:10},(_,i)=>write('projects/concurrent/'+i,body('parallel '+i))))
    const changes = (await env.http('GET', '/api/v1/docs/changes?after=0&limit=500')).body.changes
    assert.equal(changes.findLast((c: {path:string}) => c.path === 'projects/revert-delete').body, null)
    assert.deepEqual(changes.map((c: {seq:number}) => c.seq), [...new Set(changes.map((c: {seq:number}) => c.seq))].sort((a,b) => Number(a)-Number(b)))
    assert.equal(changes.filter((c: {path:string;revision:number}) => c.path === 'projects/x/y' && c.revision === 2).length, 1)
    await write('AGENTS.md', '---\ntype: guide\ncreated: 2026-11-22\n---\n# Rules\nRead before writing.\n')
    await waitFor(() => exists(join(root, 'device/AGENTS.md'), '---\ntype: guide\ncreated: 2026-11-22\n---\n# Rules\nRead before writing.\n'))
    await waitFor(() => exists(join(root, 'device/projects/x/y.md'), body('remote conflict')))
    await writeFile(join(root, 'device/projects/x/y.md'), body('untrusted agent')); await waitFor(() => !!rd.diagnostics()['projects/x/y'])
    assert.equal((await env.http('GET', '/api/v1/docs/projects/x/y')).body.doc.body, body('remote conflict'))
    await guarded.start()
    guarded.claimAgentWrites([{path:'projects/x/y',body:body('claimed native rejected')}])
    await writeFile(join(root,'guarded/projects/x/y.md'),body('claimed native rejected'))
    await waitFor(()=>!!guarded.diagnostics()['projects/x/y'])
    assert.equal((await env.http('GET','/api/v1/docs/projects/x/y')).body.doc.body,body('remote conflict'),'client token must not elevate an observed agent write')
    await guarded.stop();await guarded.start()
    await new Promise(r=>setTimeout(r,400))
    assert.equal((await env.http('GET','/api/v1/docs/projects/x/y')).body.doc.body,body('remote conflict'),'agent provenance survives restart')
    await mkdir(join(root, 'outside')); await writeFile(join(root, 'outside/sentinel.md'), 'sentinel'); await symlink(join(root, 'outside'), join(root, 'a/escape'))
    await waitFor(() => ra.diagnostics().escape?.code === 'E_VAULT_SYMLINK'); assert.equal(await readFile(join(root, 'outside/sentinel.md'), 'utf8'), 'sentinel')
    const read = await env.pairDevice('read-replica', 'client', 'read')
    assert.equal((await env.http('POST', '/api/v1/docs/commit', { token: read.token, body: { session:'ui', lang:'en', writes:[{path:'projects/forbidden',body:body('no')}] } })).status, 403)
    assert.equal((await env.http('GET', '/api/v1/docs/sync', { token: null })).status, 401)
    assert.equal((await env.http('GET', '/api/v1/docs/changes?after=-1')).status, 400)
    assert.ok(!env.logs.some(l => [a.token, b.token, device.token, ticket.body.ticket].some(t => l.includes(t))))
    await env.auth.revokeDevice({kind:'admin'},b.deviceId)
    await waitFor(()=>sse!.ended)
    assert.equal((await env.http('POST','/api/v1/docs/sync-ticket',{token:b.token,body:{}})).status,401)
  } finally { sse?.abort(); await Promise.all([ra.stop(), rb.stop(), rd.stop(), guarded.stop()]); await env.close(); await rm(root, { recursive: true, force: true }) }
})
