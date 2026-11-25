// Own test-only control plane over SSH stdin/stdout. No test routes mounted on HTTP.
// Deployed next to packages/core/dist; the actual API, DB and device link are real.
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { execFileSync } from 'node:child_process'
import { bootCore } from '../packages/core/dist/boot.js'
import { startEmbedded } from '../packages/core/dist/db/embedded.js'
import { Db } from '../packages/core/dist/db/pool.js'
import { loadConfig } from '../packages/core/dist/config.js'
import { createRootLogger } from '../packages/core/dist/util/logger.js'
let core, pg, root, stopped=false
const output = message => process.stdout.write(JSON.stringify(message)+'\n')
async function stop() {
  if(stopped)return;stopped=true
  await core?.stop();await pg?.stop()
  const remains = execFileSync('ps',['-eo','pid=,args='],{encoding:'utf8'}).split('\n').filter(line=>root&&line.includes(root)&&!line.includes('ps -eo'))
  if(root) await rm(root,{recursive:true,force:true})
  if(remains.length)throw new Error('remote postgres residue: '+remains.map(l=>l.trim().split(' ')[0]).join(','))
  return {clean:true}
}
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{void stop().finally(()=>process.exit(0))})
const lines=createInterface({input:process.stdin})
let lane=Promise.resolve()
lines.on('line',line=>{lane=lane.then(async()=>{
  let request;try{request=JSON.parse(line)}catch{return}
  const {id,command,payload={}}=request
  try{
    let result
    if(command==='boot') {
      root=await mkdtemp(join(tmpdir(),'aa-remote-e2e-'));
      for(const dir of ['home','claude','codex','dsh'])await mkdir(join(root,dir));
      process.env.HOME=join(root,'home');process.env.CLAUDE_CONFIG_DIR=join(root,'claude');process.env.CODEX_HOME=join(root,'codex');process.env.DSH_HOME=join(root,'dsh');
      const log=createRootLogger({level:'trace',destination:{write:line=>{output({event:'log',line});return true}}})
      pg=await startEmbedded({dir:join(root,'pg')})
      for(const signal of ['SIGINT','SIGTERM']){process.removeAllListeners(signal);process.once(signal,()=>{void stop().finally(()=>process.exit(0))})}
      const cfg=loadConfig({...payload.config,AA_DATA_DIR:join(root,'data'),AA_HOST:'127.0.0.1',AA_PORT:'0'})
      core=await bootCore(cfg,log,new Db(pg.url,log));result={port:core.app.server.address().port,password:new URL(pg.url).password,root}
    } else if(command==='idle') {await core.chief.digest.idle();result=true}
    else if(command==='drop') {const link=core.hub.links.get(payload.deviceId);if(!link)throw new Error('device not connected');link.ws.terminate();result=true}
    else if(command==='arm-ack-drop') {
      const link=core.hub.links.get(payload.deviceId);if(!link)throw new Error('device not connected')
      const original=link.sendOk.bind(link);let dropped=false
      link.sendOk=(id,result)=>{if(!dropped&&result&&'accepted'in result&&'duplicates'in result){dropped=true;link.ws.terminate();output({event:'ack-dropped'});return}original(id,result)};result=true
    } else if(command==='delivery-count') {result=(await core.db.query('SELECT count(*)::int n FROM deliveries WHERE session_id=$1',[payload.sessionId])).rows[0].n}
    else if(command==='device-pull') {result=await core.hub.callDevice(payload.deviceId,'node.session.digest_pull',{sessionId:payload.sessionId,sinceSeq:0,limit:200})}
    else if(command==='manual-pull') {result=await core.chief.digest.pullFromDevice(payload.sessionId)}
    else if(command==='shutdown'){result=await stop();output({id,result});lines.close();return}
    else throw new Error('unknown test control')
    output({id,result})
  }catch(error){output({id,error:{message:error?.message??String(error),code:error?.code}})}
}).catch(error=>output({event:'fatal',message:error.message}))})
lines.on('close',()=>{void lane.finally(()=>stop()).finally(()=>process.exit(0))})
