// Own deployed-service restart check; real HTTP on both sides of a systemd restart.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
const started=Date.now(), base=process.env.AA_E2E_BASE_URL
const credentials=JSON.parse(readFileSync(process.env.AA_E2E_CREDENTIALS_FILE,'utf8'))
const target=process.env.AA_SSH_TARGET
if(!base||!target||target.startsWith('-')||/\s/.test(target))throw new Error('base URL / SSH target required')
const path='projects/deployment-'+randomUUID(), body='---\ntype: note\ncreated: 2026-11-20\n---\n# Persistent HTTP record\n'
const request=async(route,data)=>{
  const r=await fetch(base+'/api/v1/'+route,{method:data?'POST':'GET',headers:{authorization:'Bearer '+credentials.clientToken,...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})})
  assert.equal(r.ok,true,'authenticated HTTP status '+r.status);return r.json()
}
const before=await request('docs/commit',{session:'ui',lang:'en',writes:[{path,body}]})
assert.equal(before.ok,true)
const count=(await request('sessions')).sessions.length
const passwordDigest=()=>execFileSync('ssh',['-o','BatchMode=yes',target,'sha256sum /var/lib/anywhereai/data/pg/password'],{encoding:'utf8'}).split(' ')[0]
const passwordBefore=passwordDigest()
execFileSync('ssh',['-o','BatchMode=yes',target,'systemctl restart anywhereai-core'],{stdio:['ignore','pipe','pipe']})
const deadline=Date.now()+20000
while(true){try{if((await fetch(base+'/healthz')).ok)break}catch{}if(Date.now()>deadline)throw new Error('restart health timeout');await new Promise(r=>setTimeout(r,200))}
const {doc}=await request('docs/'+path)
assert.equal(doc.body,body);assert.equal(doc.revision,1)
assert.equal((await request('sessions')).sessions.length,count)
assert.equal(passwordDigest(),passwordBefore)
const result={status:'PASS',totalMs:Date.now()-started,checks:['client auth survives restart','HTTP document body/revision retained','session metadata retained','embedded PG credential reused'],path}
writeFileSync(new URL('./persistence-results.json',import.meta.url),JSON.stringify(result,null,2)+'\n')
console.log(JSON.stringify(result))
