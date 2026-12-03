// Own work: real HTTP + embedded PostgreSQL verifies first-run commits and permission probes.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { startEmbedded, createDatabase } from '../../server/core/src/db/embedded.ts'
import { Db } from '../../server/core/src/db/pool.ts'
import { loadConfig } from '../../server/core/src/config.ts'
import { bootCore } from '../../server/core/src/boot.ts'
import { createRootLogger } from '../../server/core/src/util/logger.ts'
const out = await build({ entryPoints: [new URL('../src/lib/setup.ts', import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent' })
const S = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
const root = await mkdtemp(join(tmpdir(), 'aa-first-run-')), started = Date.now(), rows = []
let pg, core
const check = async (name, fn) => { const t = Date.now(); try { await fn(); rows.push({ name, status: 'PASS', ms: Date.now() - t }) } catch(e) { rows.push({ name, status: 'FAIL', ms: Date.now() - t, detail: e.message }); process.exitCode = 1 } }
try {
 pg = await startEmbedded({ dir: join(root, 'pg') })
 for (const pack of ['general', 'developer', 'researcher', 'student']) for (const lang of ['zh', 'en']) {
  await check(pack + '/' + lang + ': exact-body approval + atomic commit + HTTP readback', async () => {
   const log = createRootLogger({ level: 'silent' }), token = 'aa-admin-' + randomBytes(24).toString('base64url')
   const url = await createDatabase(pg.url, 'first_' + pack + '_' + lang)
   core = await bootCore(loadConfig({ AA_DATA_DIR: join(root, pack, lang), AA_ADMIN_TOKEN: token, AA_PORT: '0', AA_LOG_LEVEL: 'silent' }), log, new Db(url, log), { tokenizer: false })
   const cfg = { url: 'http://127.0.0.1:' + core.app.server.address().port, token }
   const probe = await S.checkServer(cfg); assert.equal(probe.documents, 0)
   const r = await S.initializeDocuments(cfg, pack, lang, ['project','daily','note','tasks','paper','person'])
   assert.equal(r.existing, false); assert.ok(r.documents.find(d => d.path === 'system/nav')); assert.ok(r.documents.find(d => d.path === 'system/home'))
   assert.ok(r.documents.find(d => d.path === 'AGENTS.md'));for(const type of ['project','daily','note','tasks','paper','person'])assert.ok(r.documents.some(d=>d.body.includes('type: '+type+'\n')),pack+'/'+lang+' missing '+type); assert.ok(r.documents.length >= 7)
   const count = await core.db.query('SELECT COUNT(*)::int AS n FROM changesets'); assert.equal(count.rows[0].n, 1)
   const second = await S.initializeDocuments(cfg, pack, lang, ['project','daily','note','tasks','paper','person'])
   assert.equal(second.existing, true); assert.deepEqual(second.documents.sort((a,b)=>a.path.localeCompare(b.path)), r.documents.sort((a,b)=>a.path.localeCompare(b.path)))
   assert.equal((await core.db.query('SELECT COUNT(*)::int AS n FROM changesets')).rows[0].n, 1)
   await core.stop(); core = null
  })
  if(core) { await core.stop(); core=null }
 }
 await check('AA_VAULT fresh boot: checkServer ignores system bootstrap docs & initializes starter pack cleanly', async () => {
  const log = createRootLogger({ level: 'silent' }), token = 'aa-admin-' + randomBytes(24).toString('base64url')
  const url = await createDatabase(pg.url, 'first_with_vault')
  core = await bootCore(loadConfig({ AA_DATA_DIR: join(root, 'vault-data'), AA_VAULT: join(root, 'vault-md'), AA_ADMIN_TOKEN: token, AA_PORT: '0', AA_LOG_LEVEL: 'silent' }), log, new Db(url, log), { tokenizer: false })
  const cfg = { url: 'http://127.0.0.1:' + core.app.server.address().port, token }
  const rawCount = (await core.db.query('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n
  assert.ok(rawCount >= 4, 'bootCore with AA_VAULT auto-creates memory + bots/* docs; got ' + rawCount)
  const probe = await S.checkServer(cfg)
  assert.equal(probe.documents, 0, 'fresh AA_VAULT server should report 0 existing user/workspace docs')
  const r = await S.initializeDocuments(cfg, 'general', 'zh', ['project','daily','note','tasks','paper','person'])
  assert.equal(r.existing, false)
  assert.ok(r.documents.find(d => d.path === 'system/home'))
  assert.ok(r.documents.find(d => d.path === 'system/nav'))
  assert.ok(r.documents.find(d => d.path === 'AGENTS.md'))
  const afterProbe = await S.checkServer(cfg)
  assert.ok(afterProbe.documents >= 6, 'after starter pack init, checkServer reports existing workspace docs')
  const second = await S.initializeDocuments(cfg, 'general', 'zh', ['project','daily','note','tasks','paper','person'])
  assert.equal(second.existing, true)
  await core.stop(); core = null
 })
 await check('read token rejected; invalid token rejected; no documents changed by connection probe', async () => {
  const log = createRootLogger({ level:'silent' }), token = 'aa-admin-' + randomBytes(24).toString('base64url')
  core = await bootCore(loadConfig({ AA_DATA_DIR: root, AA_ADMIN_TOKEN: token, AA_PORT:'0', AA_LOG_LEVEL:'silent' }), log, new Db(await createDatabase(pg.url,'first_permissions'),log), { tokenizer:false })
  const url='http://127.0.0.1:'+core.app.server.address().port
  const c=await fetch(url+'/api/v1/pairing',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({role:'client',scope:'read'})}).then(r=>r.json())
  const p=await fetch(url+'/api/v1/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({protocolVersions:['1.0'],pairingCode:c.pairingCode,device:{id:'setup-probe',name:'setup-probe',platform:'linux',os:{name:'linux'},app:{name:'setup-test',version:'1'}},client:{kind:'web',version:'1'}})}).then(r=>r.json())
  await assert.rejects(S.checkServer({url,token:p.deviceToken}), e=>e.code==='E_FORBIDDEN')
  await assert.rejects(S.checkServer({url,token:'invalid-token'}), e=>e.code==='E_UNAUTHENTICATED')
  assert.equal((await core.db.query('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n,0)
 })
} finally {
 await core?.stop(); await pg?.stop()
 const remains = execFileSync('ps',['-axo','pid=,command='],{encoding:'utf8'}).split('\n').filter(line => line.includes(root))
 assert.deepEqual(remains,[], 'no PostgreSQL process remains'); await rm(root,{recursive:true,force:true})
 await import('node:fs/promises').then(fs=>fs.writeFile(new URL('../../e2e/first-run-integration-results.json',import.meta.url),JSON.stringify({rows,totalMs:Date.now()-started,cleanup:true,processLeftovers:remains},null,2)+'\n'));console.table(rows); console.log('FIRST-RUN TOTAL '+(Date.now()-started)+'ms PASS '+rows.filter(r=>r.status==='PASS').length+' FAIL '+rows.filter(r=>r.status==='FAIL').length)
}
