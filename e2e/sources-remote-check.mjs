// Own real remote HTTP smoke, run over SSH stdin. No sockets forwarded or secret output.
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const start=Date.now(),checks=[]
const cfg=JSON.parse(readFileSync('/etc/anywhereai/client.json','utf8')),hub='http://127.0.0.1:8788'
const secrets=[cfg.clientToken],marker='synthetic-source-deployment-check'
let id,sourceToken
const call=async(method,path,body,token=cfg.clientToken)=>{const r=await fetch(hub+path,{method,headers:{authorization:'Bearer '+token,...body?{'content-type':'application/json'}:{}},...body?{body:JSON.stringify(body)}:{}});return{status:r.status,body:await r.json()}}
const check=async(name,fn)=>{const t=Date.now();try{await fn();checks.push({name,result:'PASS',ms:Date.now()-t})}catch(e){checks.push({name,result:'FAIL',ms:Date.now()-t,code:e.code??'E_ASSERT'});throw e}}
try{
 await check('real client creates isolated source and ingests export',async()=>{
  const r=await call('POST','/api/v1/sources',{kind:'wechat',name:'Deployment verification',connectionMode:'bridge',monitoring:{mode:'selected',targets:[{id:'wechat:private:Synthetic deployment conversation',kind:'person',label:'Synthetic deployment conversation',enabled:true,note:'Only this conversation'}]}});assert.equal(r.status,201);id=r.body.source.id;sourceToken=r.body.token;secrets.push(sourceToken)
  const data={chatlab:{version:'0.0.2'},meta:{name:'Synthetic deployment conversation',platform:'wechat',type:'private'},messages:[{sender:'synthetic',timestamp:1763632800,type:0,content:marker,platformMessageId:'18446744073709551615'}]}
  const out=await call('POST','/api/v1/ingest/import',{format:'chatlab',data},sourceToken);assert.equal(out.body.accepted,1)
  const replay=await call('POST','/api/v1/ingest/import',{format:'chatlab',data},sourceToken);assert.equal(replay.body.duplicates,1)
 })
 await check('read back real event, heartbeat and healthy counts',async()=>{
  const r=await call('GET','/api/v1/sources/'+id+'/events');assert.equal(r.body.events.length,1);assert.equal(r.body.events[0].text,marker)
  assert.equal((await call('POST','/api/v1/ingest/heartbeat',{status:'ok'},sourceToken)).status,200)
  const list=await call('GET','/api/v1/sources');assert.equal(list.body.sources.find(s=>s.id===id).state,'fresh');assert.equal(list.body.sources.find(s=>s.id===id).eventCount,1)
 })
 await check('pause and credential rotation are enforced',async()=>{
  await call('PATCH','/api/v1/sources/'+id,{paused:true});assert.equal((await call('POST','/api/v1/ingest/heartbeat',{status:'ok'},sourceToken)).status,403)
  await call('PATCH','/api/v1/sources/'+id,{paused:false});const r=await call('POST','/api/v1/sources/'+id+'/token',{});assert.equal(r.status,200)
  assert.equal((await call('POST','/api/v1/ingest/heartbeat',{status:'ok'},sourceToken)).status,401);sourceToken=r.body.token;secrets.push(sourceToken)
 })
 await check('source identity cannot read client data; deployed Web contains Sources route',async()=>{
  assert.equal((await call('GET','/api/v1/sources',undefined,sourceToken)).status,401)
  const html=await(await fetch(hub+'/')).text();const path=html.match(/src="([^\"]+\.js)"/)[1];const js=await(await fetch(new URL(path,hub+'/'))).text();assert.ok(js.includes('sources'));assert.ok(js.includes('信息源'))
 })
 await check('real Chief MCP reads metadata only; captured Core logs contain no credentials or body',async()=>{
  const lines=readFileSync('/etc/anywhereai/chief.env','utf8').split('\n');const line=lines.find(l=>l.startsWith('ANYWHERE_AGENT_TOKEN='));assert.ok(line);const chiefToken=line.slice(line.indexOf('=')+1).replace(/^['"]|['"]$/g,'');secrets.push(chiefToken)
  const out=await call('POST','/api/v1/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'sources_list',arguments:{}}},chiefToken);assert.equal(out.status,200);const health=out.body.result.structuredContent;assert.equal(health.ok,true);assert.ok(health.sources.some(s=>s.id===id));assert.ok(!JSON.stringify(health).includes(marker));assert.ok(!JSON.stringify(health).includes('Deployment verification'))
  const logs=execFileSync('journalctl',['-u','anywhereai-core','--since','10 minutes ago','--no-pager'],{encoding:'utf8'});assert.ok(!logs.includes(marker));assert.ok(secrets.every(secret=>!logs.includes(secret)))
 })
 await check('delete purges records and revokes source token',async()=>{assert.equal((await call('DELETE','/api/v1/sources/'+id)).status,200);assert.equal((await call('GET','/api/v1/sources/'+id+'/events')).status,404);assert.equal((await call('POST','/api/v1/ingest/heartbeat',{status:'ok'},sourceToken)).status,401);id=undefined})
}catch{process.exitCode=1}
finally{if(id){const r=await call('DELETE','/api/v1/sources/'+id);assert.ok(r.status===200||r.status===404)}const output=JSON.stringify({checks,totalMs:Date.now()-start});assert.ok(secrets.every(s=>!output.includes(s)));console.log(output)}
