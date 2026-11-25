// Own SSH transport for the SAME smoke harness; only control operations use stdin.
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
const quote = value => "'"+value.replaceAll("'","'\\''")+"'"
export async function remoteCore({config,logs,secret,waitFor}) {
  const target=process.env.AA_SSH_TARGET
  if(!target||target.startsWith('-')||/\s/.test(target))throw new Error('AA_SSH_TARGET must name the SSH login target')
  const release=process.env.AA_REMOTE_RELEASE??'/opt/anywhereai/current'
  const bin=process.env.AA_REMOTE_NODE??'/opt/anywhereai/runtime/node-v24.22.3-linux-x64/bin/node'
  const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=12',target,'runuser -u anywhereai -- '+quote(bin)+' '+quote(release+'/e2e/remote-core.mjs')],{stdio:['pipe','pipe','pipe']})
  const pending=new Map();let seq=0,rest='',ackDrops=0,tunnel
  const call=(command,payload={})=>new Promise((resolve,reject)=>{
    const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(new Error('remote control timeout: '+command))},90000)
    pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({id,command,payload})+'\n')
  })
  child.stderr.on('data',bytes=>logs.push(String(bytes)))
  child.stdout.on('data',bytes=>{rest+=String(bytes);let at;while((at=rest.indexOf('\n'))>=0){const line=rest.slice(0,at);rest=rest.slice(at+1);let m;try{m=JSON.parse(line)}catch{logs.push(line);continue}if(m.event==='log')logs.push(m.line);else if(m.event==='ack-dropped')ackDrops++;else{const p=pending.get(m.id);if(p){clearTimeout(p.timer);pending.delete(m.id);m.error?p.reject(Object.assign(new Error(m.error.message),m.error)):p.resolve(m.result)}}}})
  child.on('exit',()=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('remote controller exited'))}pending.clear()})
  const closed=proc=>proc.exitCode!==null||proc.signalCode!==null
  const closeTransport=async()=>{
    child.stdin.end()
    try{await waitFor(()=>closed(child),'SSH controller stopped',15000)}
    catch{child.kill('SIGTERM');await waitFor(()=>closed(child),'SSH controller terminated',5000)}
    if(tunnel){tunnel.kill('SIGTERM');await waitFor(()=>closed(tunnel),'SSH tunnel stopped',5000)}
  }
  try{
  const boot=await call('boot',{config});secret(boot.password)
  const port=await new Promise(resolve=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p))})})
  tunnel=spawn('ssh',['-N','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-L','127.0.0.1:'+port+':127.0.0.1:'+boot.port,target],{stdio:['ignore','ignore','pipe']})
  tunnel.stderr.on('data',bytes=>logs.push(String(bytes)))
  const base='http://127.0.0.1:'+port
  await waitFor(async()=>{try{return(await fetch(base+'/healthz')).ok}catch{return false}},'remote core via SSH tunnel',15000)
  return {base,call,get ackDrops(){return ackDrops},async stop(){try{return await call('shutdown')}finally{await closeTransport()}},remoteRoot:boot.root}
  }catch(error){await closeTransport();throw error}
}
