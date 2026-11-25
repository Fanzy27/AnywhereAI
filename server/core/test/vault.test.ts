import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,lstat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {makeEnv,TestDevice} from './helpers.ts'
const body='---\ntype: note\ncreated: 2026-11-21\n---\n# Markdown workspace\n\nOriginal.\n'
const guide='---\ntype: guide\ncreated: 2026-11-21\n---\n# Rules\nRead before writing.\n'
test('real Markdown Vault: HTTP mirror, native fs/WS guide read and write, conflict, revert, symlink and invalid retention',async()=>{
 const root=await mkdtemp(join(tmpdir(),'aa-vault-')),vault=join(root,'vault'),outside=join(root,'outside');await mkdir(outside)
 const env=await makeEnv({AA_VAULT:vault,AA_DATA_DIR:join(root,'data')});let dev
 try{
  const seed=await env.http('POST','/api/v1/docs/commit',{body:{session:'system',lang:'en',writes:[{path:'AGENTS.md',body:guide},{path:'projects/example',body}]}});assert.equal(seed.body.ok,true)
  assert.equal(await readFile(join(vault,'projects/example.md'),'utf8'),body)
  assert.equal(await readFile(join(vault,'AGENTS.md'),'utf8'),guide)
  const d=await env.pairDevice('vault-real');dev=new TestDevice(env,d.token,'vault-real');await dev.connect();await dev.upsertSession('ses_vault',{agentId:'agent-1'})
  const changed=body+'Native write.\n';await writeFile(join(vault,'projects/example.md'),changed)
  await env.core.vault!.scan();assert.equal((await env.http('GET','/api/v1/docs/projects/example')).body.doc.body,body)
  assert.ok(env.core.vault!.diagnostics().some(i=>i.code==='E_GUIDE_UNREAD'))
  const observation=await dev.rpc('core.vault.observe',{sessionId:'ses_vault',reads:[{path:'AGENTS.md',body:await readFile(join(vault,'AGENTS.md'),'utf8')}],writes:[{path:'projects/example',body:changed,base_revision:1}]})
  assert.equal(observation.accepted,1);await env.core.vault!.scan();assert.equal((await env.http('GET','/api/v1/docs/projects/example')).body.doc.body,changed)
  const snap=await env.http('GET','/api/v1/sessions/ses_vault/snapshot');assert.ok(!snap.body.events.some((e: {kind:string})=>e.kind==='doc_written'),'observer-mirrored edits stay out of the chat timeline (docs history only)')
  assert.equal((await env.http('GET','/api/v1/docs/revisions/projects/example')).body.revisions[0].revision,2,'the revision is still recorded')
  const stale=await dev.rpc('core.vault.observe',{sessionId:'ses_vault',writes:[{path:'projects/example',body:changed+'stale',base_revision:1}]});assert.equal(stale.results[0].code,'E_CONFLICT')
  const cs=observation.results[0].changeset_id;const revert=await env.http('POST','/api/v1/docs/revert/'+cs,{body:{session:'ui'}});assert.equal(revert.body.ok,true);assert.equal(await readFile(join(vault,'projects/example.md'),'utf8'),body)
  await writeFile(join(vault,'bad.md'),'not a valid typed document');await env.core.vault!.scan();assert.equal(await readFile(join(vault,'bad.md'),'utf8'),'not a valid typed document');assert.ok(env.core.vault!.diagnostics().some(i=>i.path==='bad'))
  await symlink(outside,join(vault,'escape'));await writeFile(join(outside,'sentinel.md'),'sentinel');await env.core.vault!.scan();assert.equal(await readFile(join(outside,'sentinel.md'),'utf8'),'sentinel');assert.ok((await lstat(join(vault,'escape'))).isSymbolicLink());assert.ok(env.core.vault!.diagnostics().some(i=>i.code==='E_VAULT_SYMLINK'))
  await assert.rejects(dev.rpc('core.vault.observe',{sessionId:'ses_vault',writes:[{path:'escape/sentinel',body}]}),{code:'E_FORBIDDEN'})
  assert.equal((await env.http('GET','/api/v1/docs/escape/sentinel')).status,404)
  await assert.rejects(dev.rpc('core.vault.observe',{sessionId:'ses_foreign',reads:[{path:'AGENTS.md',body:guide}]}))
 }finally{dev?.close();await env.close();await rm(root,{recursive:true,force:true})}
})
