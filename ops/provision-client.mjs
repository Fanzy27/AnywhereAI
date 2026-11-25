// Own client pairing helper; run on server as root. Raw tokens stay in a 0600 file.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
const file='/etc/anywhereai/client.json'
if(!existsSync(file)){
  const adminToken=readFileSync('/etc/anywhereai/core.env','utf8').split('\n').find(l=>l.startsWith('AA_ADMIN_TOKEN=')).slice('AA_ADMIN_TOKEN='.length)
  const post=async(path,body,auth=true)=>{
    const r=await fetch('http://127.0.0.1:8787/api/v1/'+path,{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer '+adminToken}:{})},body:JSON.stringify(body)})
    if(!r.ok)throw new Error('client provisioning failed: '+r.status)
    return r.json()
  }
  const code=await post('pairing',{role:'client',scope:'full',label:'Private web client'})
  const paired=await post('pair',{protocolVersions:['1.0'],pairingCode:code.pairingCode,device:{id:'private-web-client',name:'Private web client',platform:'linux',os:{name:'web'},app:{name:'web',version:'0.1.0'}},client:{kind:'web',version:'0.1.0'}},false)
  writeFileSync(file,JSON.stringify({clientToken:paired.deviceToken,deviceId:paired.deviceId})+'\n',{mode:0o600,flag:'wx'})
}
console.log('Read/write client paired; credential is in the private server file.')
