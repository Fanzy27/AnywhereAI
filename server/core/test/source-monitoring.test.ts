/** Real Core/PG/HTTP monitor scope and legacy replay regression. Own work. */
import{before,after,test}from'node:test'
import assert from'node:assert/strict'
import{createHash}from'node:crypto'
import{mkdtemp,rm}from'node:fs/promises'
import{join}from'node:path'
import{tmpdir}from'node:os'
import{makeEnv,stopShared,type Env}from'./helpers.ts'
let env:Env,root:string,id:string,token:string
const subject={id:'wechat:group:chosen',kind:'group',label:'Chosen group'},target={...subject,enabled:true,note:'Project delivery context'}
const event={externalId:'scope-1',occurredAt:'2026-11-20T10:00:00Z',kind:'message',actor:'synthetic',conversation:'chosen',title:'',text:'selected body',subject}
before(async()=>{root=await mkdtemp(join(tmpdir(),'aa-monitor-'));env=await makeEnv({AA_DATA_DIR:join(root,'data')})})
after(async()=>{await env?.close();await stopShared();await rm(root,{recursive:true,force:true})})
const post=(path:string,body:unknown,tok?:string)=>env.http('POST',path,{body,...tok?{token:tok}:{}})
test('configuration required, preview uses metadata and creates no source',async()=>{
 assert.equal((await post('/api/v1/sources',{kind:'wechat',name:'Empty'})).status,400)
 const p=await post('/api/v1/sources/preview',{format:'chatlab',data:{chatlab:{version:'0.0.2'},meta:{name:'Chosen group',platform:'wechat',type:'group',groupId:'chosen'}}})
 assert.equal(p.status,200);assert.deepEqual(p.body.subjects,[subject]);assert.equal((await env.db.query('SELECT id FROM information_sources')).rowCount,0)
 const created=await post('/api/v1/sources',{kind:'wechat',name:'微信',connectionMode:'bridge',monitoring:{mode:'selected',targets:[target]}});assert.equal(created.status,201);id=created.body.source.id;token=created.body.token
})
test('scope enforced before receipts; missing subject fails and note persists',async()=>{
 assert.equal((await post('/api/v1/ingest/events',{events:[{...event,subject:undefined}]},token)).status,400)
 const result=await post('/api/v1/ingest/events',{events:[event,{...event,externalId:'unselected',subject:{...subject,id:'wechat:group:other'},text:'must not store'}]},token)
 assert.equal(result.body.accepted,1);assert.equal(result.body.filtered,1)
 assert.equal((await env.db.query('SELECT external_id FROM source_event_receipts WHERE external_id=$1',['unselected'])).rowCount,0)
 const events=await env.http('GET',`/api/v1/sources/${id}/events`);assert.equal(events.body.events.length,1);assert.equal(events.body.events[0].monitorNote,target.note)
 assert.ok(!env.logs.join('').includes('must not store'));assert.ok(!env.logs.join('').includes(token))
})
test('catalog grants no scope; token reads own config only; explicit selection allows replay',async()=>{
 const other={...subject,id:'wechat:group:other',label:'Other group'}
 assert.equal((await post('/api/v1/ingest/catalog',{subjects:[other]},token)).status,200)
 const config=await env.http('GET','/api/v1/ingest/config',{token});assert.equal(config.body.protocolVersion,'1');assert.equal(config.body.monitoring.targets.length,1);assert.ok(!JSON.stringify(config.body).includes(event.text))
 assert.equal((await env.http('GET',`/api/v1/sources/${id}/events`,{token})).status,401)
 await env.http('PATCH',`/api/v1/sources/${id}`,{body:{monitoring:{mode:'selected',targets:[target,{...other,enabled:true,note:'Other context'}]}}})
 assert.equal((await post('/api/v1/ingest/events',{events:[{...event,externalId:'unselected',subject:other,text:'must not store'}]},token)).body.accepted,1)
 await env.http('PATCH',`/api/v1/sources/${id}`,{body:{monitoring:{mode:'selected',targets:[{...target,enabled:false}]}}})
 assert.equal((await post('/api/v1/ingest/events',{events:[event]},token)).body.filtered,1)
})
test('legacy receipt replay and changed display label preserve idempotency; read token cannot configure',async()=>{
 await env.http('PATCH',`/api/v1/sources/${id}`,{body:{monitoring:{mode:'selected',targets:[target]}}})
 const old={externalId:'legacy',occurredAt:event.occurredAt,kind:'message',actor:'synthetic',conversation:'chosen',title:'',text:'legacy body'}
 await env.db.query('INSERT INTO source_event_receipts(source_id,external_id,payload_hash) VALUES($1,$2,$3)',[id,old.externalId,createHash('sha256').update(JSON.stringify(old)).digest('hex')])
 assert.equal((await post('/api/v1/ingest/events',{events:[{...old,subject}]},token)).body.duplicates,1)
 assert.equal((await post('/api/v1/ingest/events',{events:[{...event,subject:{...subject,label:'Renamed'}}]},token)).body.duplicates,1)
 const read=(await env.pairDevice('scope-read','client','read')).token
 assert.equal((await env.http('PATCH',`/api/v1/sources/${id}`,{body:{monitoring:{mode:'selected',targets:[target]}},token:read})).status,403)
})
