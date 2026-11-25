import{test}from'node:test'
import assert from'node:assert/strict'
import{mkdtemp,mkdir,writeFile,rm,realpath}from'node:fs/promises'
import{join}from'node:path'
import{tmpdir}from'node:os'
// @ts-expect-error plain runtime
import{installVaultObserver,vaultDocPath}from'../runtime/vault-observer.mjs'
test('native fs read guide receipts need every returned line; successful writes retain body',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'aa-vault-observer-')))
 try{
  const file=join(root,'AGENTS.md');await writeFile(file,'# Guide\nRead every line.\n')
  let listener:(a:any,b:any)=>void=()=>{};const messages:any[]=[]
  const observer=installVaultObserver({on(_e:string,fn:any){listener=fn}},{root,emit:(m:any)=>messages.push(m)})
  const exec={name:'read',agent:{id:'native'}}
  listener(exec,{isError:false,value:{path:file,lines:[{number:1,text:'# Guide'}]}});await observer.idle();assert.equal(messages.length,0)
  listener(exec,{isError:false,value:{path:file,lines:[{number:2,text:'Read every line.'}]}});await observer.idle();assert.equal(messages[0].reads[0].body,'# Guide\nRead every line.\n')
  await mkdir(join(root,'inbox'));const doc=join(root,'inbox','x.md');await writeFile(doc,'body')
  listener({name:'write',agent:{id:'native'}},{isError:false,value:{path:doc}});await observer.idle();assert.equal(messages[1].writes[0].path,'inbox/x');assert.equal(messages[1].writes[0].body,'body')
  assert.equal(vaultDocPath(root,join(root,'..','escape.md')),undefined)
 }finally{await rm(root,{recursive:true,force:true})}
})

test('native patch canonical changed files are observed and share group permissions',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'aa-patch-observer-')))
 try{
  await mkdir(join(root,'projects'));const file=join(root,'projects','result.md');await writeFile(file,'patched',{mode:0o600})
  let listener:(a:any,b:any)=>void=()=>{};const messages:any[]=[]
  const observer=installVaultObserver({on(_e:string,fn:any){listener=fn}},{root,emit:(m:any)=>messages.push(m)})
  listener({name:'apply_patch',agent:{id:'native'}},{isError:false,value:{operations:[{status:'completed',changes:[{path:file,before:null,after:'patched'}]}]}})
  await observer.idle();assert.equal(messages.length,1);assert.equal(messages[0].writes[0].path,'projects/result')
  const {stat}=await import('node:fs/promises');assert.equal((await stat(file)).mode&0o777,0o660)
 }finally{await rm(root,{recursive:true,force:true})}
})
