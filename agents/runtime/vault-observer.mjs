// Observe successful native filesystem tools; no model-facing document tools.
// DSH read presentation metadata is the evidence that the complete guide was
// actually returned. Other Markdown writes use normal file tools and fs scan.
import {readFile,realpath,lstat,chmod} from 'node:fs/promises'
import {resolve,relative,isAbsolute,sep,dirname,join} from 'node:path'
export function createVaultObserver({root,sessionOf,observe,notice}) {
 const calls=new Map(),windows=new Map();let lane=Promise.resolve()
 const relOf=async path=>{if(typeof path!=='string')return;const base=await realpath(root),p=resolve(path);const r=relative(base,await realpath(p));if(!r||r==='..'||r.startsWith('..'+sep)||isAbsolute(r)||!(r.endsWith('.md')))return;if((await lstat(p)).isSymbolicLink())return;return{file:p,path:r.split(sep).join('/').endsWith('AGENTS.md')?r.split(sep).join('/'):r.split(sep).join('/').slice(0,-3)}}
 const handle=async(id,e)=>{
  const d=e.data??{},key=id+':'+String(d.callId??d.subCallId??d.message?.toolCallId)
  if(e.type==='tool/call'||e.type==='tool/ptc-dispatch-start'){let args=d.arguments??{};if(typeof args==='string'){try{args=JSON.parse(args)}catch{return}}calls.set(key,{name:d.name,args});return}
  if(e.type!=='tool/result'&&e.type!=='tool/ptc-dispatch')return
  const c=calls.get(key);calls.delete(key);if(!c||d.error||d.isError||d.message?.isError)return
  const sid=sessionOf(id);if(!sid)return
  if(c.name==='read'){
   const meta=d.meta??d.message?.meta??d.result?.meta
   const r=await relOf(meta?.path??c.args.filePath);if(!r||!r.path.endsWith('AGENTS.md')||!meta||!Array.isArray(meta.lines))return
   const body=await readFile(r.file,'utf8'),lines=body.split(/\r?\n/);if(lines.at(-1)==='')lines.pop()
   const k=id+':'+r.path,w=windows.get(k);const state=w?.body===body?w:{body,seen:new Set()};
   for(const l of meta.lines)if(Number.isInteger(l.number)&&l.text===lines[l.number-1])state.seen.add(l.number)
   windows.set(k,state)
   const required=lines.map((text,i)=>({number:i+1,text})).filter(l=>l.text.trim()!=='')
   if(required.some(l=>!state.seen.has(l.number)))return
   await observe({sessionId:sid,reads:[{path:r.path,body}],writes:[]});windows.delete(k)
  }else if(['write','edit','apply_patch'].includes(c.name)){
   const paths=c.name==='apply_patch'?[...String(c.args.input??'').matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].map(m=>resolve(c.args.cwd??process.cwd(),m[1])):[c.args.filePath??c.args.path]
   for(const p of paths){const r=await relOf(p);if(r)await observe({sessionId:sid,reads:[],writes:[{path:r.path,body:await readFile(r.file,'utf8')}]})}
  }
 }
 return {event(id,e){lane=lane.then(()=>handle(id,e)).catch(()=>notice?.('E_VAULT_OBSERVE'));return lane},idle:()=>lane}
}

// Live canonical-result observer used by host.mjs; durable-event observer above
// remains available to supervisors that consume Session event presentation meta.
export function vaultDocPath(root,file){const r=relative(root,resolve(file));if(r==='..'||r.startsWith('..'+sep)||resolve(file)===root)return;const path=r.split(sep).join('/');return path.endsWith('/AGENTS.md')||path==='AGENTS.md'?path:path.endsWith('.md')?path.slice(0,-3):undefined}
const shellWritePaths=(command,cwd)=>{
 if(typeof command!=='string')return []
 const cd=command.match(/(?:^|[;&|]\s*)cd\s+([^\s;&|]+)/)
 const base=cd?resolve(cwd,cd[1]):cwd
 const out=[]
 for(const m of command.matchAll(/(?:^|[^>])>>?\s*(["']?)([^\s"';&|]+)\1/g))out.push(resolve(base,m[2]))
 for(const m of command.matchAll(/(?:^|[;&|]\s*)tee\s+(?:-a\s+)?(["']?)([^\s"';&|]+)\1/g))out.push(resolve(base,m[2]))
 return [...new Set(out)]
}
export function installVaultObserver(ctx,{root,emit}){
 const reads=new Map(),work=new Set()
 const record=async(exec,result)=>{
  if(typeof exec.agent?.id!=='string'||result?.isError&&exec.name!=='apply_patch')return
  const value=result.value
  const shellArgs=exec.arguments??exec.args
  if(typeof shellArgs?.command==='string'){
   const shellPaths=shellWritePaths(shellArgs.command, shellArgs.cwd??process.cwd())
   for(const file of shellPaths){
    try{const canonicalRoot=await realpath(root),canonicalFile=await realpath(file),path=vaultDocPath(canonicalRoot,canonicalFile);if(!path)continue
      const st=await lstat(file);if(st.isSymbolicLink()||!st.isFile()||st.size>1000000)continue
      let directory=canonicalRoot
      for(const part of relative(canonicalRoot,dirname(canonicalFile)).split(sep).filter(Boolean)){directory=join(directory,part);await chmod(directory,0o2770).catch(()=>{})}
      await chmod(canonicalFile,0o660).catch(()=>{})
      const body=await readFile(file,'utf8');emit({type:'vault-observation',id:exec.agent.id,reads:[],writes:[{path,body}]})
    }catch{/* not an existing vault file */}
   }
   return
  }
  const files=exec.name==='apply_patch'?(value?.operations??[]).flatMap(op=>(op.changes??[]).filter(c=>c.after!==null).map(c=>c.path)):[value?.path]
  for(const file of new Set(files)){if(typeof file!=='string')continue
  const canonicalRoot=await realpath(root),canonicalFile=await realpath(file),path=vaultDocPath(canonicalRoot,canonicalFile);if(!path)continue
  const st=await lstat(file);if(st.isSymbolicLink()||!st.isFile()||st.size>1000000)continue
  const body=await readFile(file,'utf8')
  if(exec.name==='read'){
   if(!path.endsWith('AGENTS.md')||!Array.isArray(value.lines))return
   const key=exec.agent.id+'\0'+path,held=reads.get(key)??{body,seen:new Set()};if(held.body!==body){held.body=body;held.seen.clear()}
   const expected=body.split(/\r?\n/);if(expected.at(-1)==='')expected.pop()
   for(const line of value.lines)if(Number.isInteger(line.number)&&expected[line.number-1]===line.text)held.seen.add(line.number)
   reads.set(key,held)
   // A guide is considered read when every NON-EMPTY line was returned. Some providers omit blank lines from `lines`
   // (while keeping the real line numbers), so requiring blank lines to match would make large guides impossible to
   // complete; a truncated window still misses later non-empty lines and stays unread.
   const required = expected.map((text, i) => ({ number: i + 1, text })).filter((line) => line.text.trim() !== '')
   if (required.some((line) => !held.seen.has(line.number))) return
   emit({type:'vault-observation',id:exec.agent.id,reads:[{path,body}],writes:[]})
  }else if(['write','edit','apply_patch'].includes(exec.name)){
   // Native tools create 0600 files under the Chief's umask. The owning
   // runtime grants the shared Vault group access before Core reads them.
   let directory=canonicalRoot
   for(const part of relative(canonicalRoot,dirname(canonicalFile)).split(sep).filter(Boolean)){directory=join(directory,part);await chmod(directory,0o2770).catch(()=>{})}
   await chmod(canonicalFile,0o660)
   emit({type:'vault-observation',id:exec.agent.id,reads:[],writes:[{path,body}]})
  }
  }
 }
 ctx.on('tools/result',(exec,result)=>{const job=record(exec,result).catch(()=>emit({type:'status',code:'E_DSH_VAULT_OBSERVE'}));work.add(job);void job.finally(()=>work.delete(job))})
 return{idle:()=>Promise.allSettled([...work])}
}
