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
export function installVaultObserver(ctx,{root,emit,requestObserve}){
 const reads=new Map(),work=new Set(),handledCalls=new Set()
 const callKeyOf=exec=>typeof exec?.callId==='string'&&exec.callId?`${exec.agent?.id??''}\0${exec.callId}`:undefined
 const markHandled=key=>{if(!key)return;handledCalls.add(key);if(handledCalls.size>512){const first=handledCalls.values().next().value;if(first!==undefined)handledCalls.delete(first)}}

 const inspectTool=async(exec,result)=>{
  if(typeof exec.agent?.id!=='string'||(result?.isError&&exec.name!=='apply_patch'))return null
  const value=result?.value
  const files=exec.name==='apply_patch'
    ?(value?.operations??[]).flatMap(op=>(op.changes??[]).filter(c=>c.after!==null).map(c=>c.path))
    :[value?.path]
  const readHits=[],writeHits=[],truncatedHints=[]
  for(const file of new Set(files)){
    if(typeof file!=='string')continue
    let canonicalRoot,canonicalFile
    try{canonicalRoot=await realpath(root);canonicalFile=await realpath(file)}catch{continue}
    const path=vaultDocPath(canonicalRoot,canonicalFile);if(!path)continue
    let st
    try{st=await lstat(file)}catch{continue}
    if(st.isSymbolicLink()||!st.isFile()||st.size>1000000)continue
    const body=await readFile(file,'utf8')
    if(exec.name==='read'){
      if(!path.endsWith('AGENTS.md')||!Array.isArray(value?.lines))continue
      const key=exec.agent.id+'\0'+path,held=reads.get(key)??{body,seen:new Set()}
      if(held.body!==body){held.body=body;held.seen.clear()}
      const expected=body.split(/\r?\n/);if(expected.at(-1)==='')expected.pop()
      for(const line of value.lines)if(Number.isInteger(line.number)&&expected[line.number-1]===line.text)held.seen.add(line.number)
      reads.set(key,held)
      // A guide is considered read when every NON-EMPTY line was returned. Some providers omit blank lines from `lines`
      // (while keeping the real line numbers), so requiring blank lines to match would make large guides impossible to
      // complete; a truncated window still misses later non-empty lines and stays unread.
      const required=expected.map((text,i)=>({number:i+1,text})).filter(line=>line.text.trim()!=='')
      const missing=required.filter(line=>!held.seen.has(line.number))
      if(missing.length>0){
        const firstMissing=missing[0].number
        truncatedHints.push(`[Anywhere 提示] 你读取的指南 ${path} 尚未读完（共 ${expected.length} 行，尚缺第 ${firstMissing} 行起共 ${missing.length} 个非空行）。写入该目录文档前请用 read(offset=${firstMissing}) 读完剩余内容，否则会被 E_GUIDE_UNREAD 拒绝。`)
        continue
      }
      readHits.push({path,body})
    }else if(['write','edit','apply_patch'].includes(exec.name)){
      // Native tools create 0600 files under the Chief's umask. The owning
      // runtime grants the shared Vault group access before Core reads them.
      let directory=canonicalRoot
      for(const part of relative(canonicalRoot,dirname(canonicalFile)).split(sep).filter(Boolean)){directory=join(directory,part);await chmod(directory,0o2770).catch(()=>{})}
      await chmod(canonicalFile,0o660).catch(()=>{})
      writeHits.push({path,body})
    }
  }
  return {readHits,writeHits,truncatedHints}
 }

 const recordShell=async(exec,result)=>{
  if(typeof exec.agent?.id!=='string'||result?.isError)return
  const shellArgs=exec.arguments??exec.args
  if(typeof shellArgs?.command!=='string')return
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
 }

 // Synchronous waterfall hook: commits guide receipts before `read` returns, warns immediately if an AGENTS.md read
 // was truncated, and validates native Vault writes synchronously inside the same tool call so validation errors
 // never cause a premature assistant reply or a second turn.
 ctx.on('tools/post-execute',async(exec,result,next)=>{
  const name=exec?.name
  if(!['read','write','edit','apply_patch'].includes(name))return next()
  let inspected
  try{inspected=await inspectTool(exec,result)}catch{return next()}
  if(!inspected)return next()
  const key=callKeyOf(exec)
  if(inspected.readHits.length>0||inspected.writeHits.length>0||inspected.truncatedHints.length>0)markHandled(key)

  if(inspected.readHits.length>0){
    const payload={id:exec.agent.id,reads:inspected.readHits,writes:[]}
    if(typeof requestObserve==='function')await requestObserve(payload,5000).catch(()=>{})
    else emit({type:'vault-observation',...payload})
  }
  if(inspected.writeHits.length>0){
    const payload={id:exec.agent.id,reads:[],writes:inspected.writeHits}
    if(typeof requestObserve==='function'){
      const obs=await requestObserve(payload,8000).catch(()=>({ok:true}))
      if(obs&&obs.ok===false&&typeof obs.feedback==='string'&&obs.feedback){
        return {kind:'block',feedback:[{type:'text',text:obs.feedback}],info:{name:'VaultValidationError',code:obs.code||'E_DOC_INVALID',paths:obs.paths||[]}}
      }
    }else{
      emit({type:'vault-observation',...payload})
    }
  }
  const decision=await next()
  if(inspected.truncatedHints.length>0){
    const base=decision&&typeof decision==='object'?decision:{kind:'allow'}
    return {...base,additionalContexts:[...(Array.isArray(base.additionalContexts)?base.additionalContexts:[]),...inspected.truncatedHints]}
  }
  return decision
 })

 // Fallback for shell redirections and environments where only `tools/result` is emitted.
 const recordFallback=async(exec,result)=>{
  const key=callKeyOf(exec)
  if(key&&handledCalls.has(key)){handledCalls.delete(key);return}
  const shellArgs=exec.arguments??exec.args
  if(typeof shellArgs?.command==='string'){await recordShell(exec,result);return}
  const inspected=await inspectTool(exec,result)
  if(!inspected)return
  for(const r of inspected.readHits)emit({type:'vault-observation',id:exec.agent.id,reads:[r],writes:[]})
  for(const w of inspected.writeHits)emit({type:'vault-observation',id:exec.agent.id,reads:[],writes:[w]})
 }
 ctx.on('tools/result',(exec,result)=>{const job=recordFallback(exec,result).catch(()=>emit({type:'status',code:'E_DSH_VAULT_OBSERVE'}));work.add(job);void job.finally(()=>work.delete(job))})
 return{idle:()=>Promise.allSettled([...work])}
}
