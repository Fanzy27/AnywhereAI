// Real core/socket pages + actual web history loader. Temporary test data only.
import {build} from 'esbuild'
import assert from 'node:assert/strict'
import {makeEnv,TestDevice,ev,stopShared} from '../../server/core/test/helpers.ts'
const load=async rel=>{const result=await build({entryPoints:[new URL(rel,import.meta.url).pathname],bundle:true,format:'esm',platform:'node',write:false});return import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64'))}
const {fullHistory}=await load('../src/lib/api/fullHistory.ts'),{HubClient}=await load('../src/lib/api/client.ts'),env=await makeEnv();let device
const started=Date.now()
try{
 const pair=await env.pairDevice('full-history');device=new TestDevice(env,pair.token,'full-history');await device.connect();await device.upsertSession('complete-history')
 for(let at=1;at<=1701;at+=300)await device.append('complete-history',Array.from({length:Math.min(300,1702-at)},(_,i)=>ev('complete-history','notice',at+i,{tone:'info',text:'event-'+(at+i)},0,'full-history')))
 const snapshot=(await env.http('GET','/api/v1/sessions/complete-history/snapshot?limit=200')).body
 assert.equal(snapshot.events.length,200);assert.equal(snapshot.hasMoreBefore,true)
 // Use explicit administrator test token through the production client; never log it.
 const {ADMIN}=await import('../../server/core/test/helpers.ts');const actual=new HubClient({hub:()=>({url:env.base,token:ADMIN})})
 const history=await fullHistory(actual,'complete-history',snapshot.oldestOrderSeq,snapshot.hasMoreBefore)
 const all=[...history,...snapshot.events];assert.equal(all.length,1701);assert.deepEqual(all.map(e=>e.seq),Array.from({length:1701},(_,i)=>i+1));assert.equal(all[0].text,'event-1');assert.equal(all.at(-1).text,'event-1701')
 console.log('PASS complete 1701-event history loaded automatically in ascending order across all pages')
 const aborted=new AbortController();aborted.abort();await assert.rejects(fullHistory(actual,'complete-history',snapshot.oldestOrderSeq,true,aborted.signal),e=>e.code==='E_ABORTED');console.log('PASS cancelled navigation aborts outstanding history fetch')
 await assert.rejects(fullHistory({get:async()=>({sessionId:'other',events:[],hasMore:true,nextBeforeOrderSeq:2})},'complete-history',4,true),e=>e.code==='E_VALIDATION');console.log('PASS malformed or wrong-session history is rejected')
 console.log('TOTAL '+(Date.now()-started)+'ms; 3 PASS / 0 FAIL')
}finally{device?.close();await env.close();await stopShared()}
