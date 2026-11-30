/** Ordinary Markdown workspace around the validated commit pipeline. Own work.
 * Accepted content is mirrored atomically; unaccepted edits stay on disk with
 * structured diagnostics. Filesystem events never acquire human permissions. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:fs'
import { mkdir,readFile,writeFile,rename,unlink,rmdir,readdir,lstat,open,realpath,chmod } from 'node:fs/promises'
import { resolve,join,dirname,relative,isAbsolute,sep } from 'node:path'
import { createHash,randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ProtocolError } from '@anywhereai/protocol'
import { isGuidePath,guideHash } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { SessionStore } from '../store/sessions.ts'
import { commit,registerDocMirror,type DocDeps } from './commit.ts'
import { createFolder, isValidFolderPath, listFolders, registerFolderMirror } from './folders.ts'
import { getDoc } from './query.ts'
import { markGuideRead } from './guides.ts'
import { DocPath,type CommitResult } from './types.ts'

const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
interface Accepted {revision:number;hash:string;session:string}
interface Claim {sessionId:string;bodyHash:string}
interface Issue {path:string;code:string;issues?:unknown;message?:string}
export const VaultObservation=z.object({sessionId:z.string().min(1).max(200),reads:z.array(z.object({path:DocPath,body:z.string().max(1000000)})).max(100).default([]),writes:z.array(z.object({path:DocPath,body:z.string().max(1000000),base_revision:z.number().int().min(0).optional()})).max(100).default([])})

export class MarkdownVault {
  root:string
  private accepted=new Map<string,Accepted>()
  private claims=new Map<string,Claim>()
  private issues=new Map<string,Issue>()
  private timer:ReturnType<typeof setInterval>|undefined
  private job:Promise<void>=Promise.resolve()
  private scanQueued=false
  private inScan=false
  private inObserve=false
  private opContext=new AsyncLocalStorage<boolean>()
  private pendingSyncAll=false
  private pendingSyncPaths=new Set<string>()
  private off:()=>void=()=>{}
  private offFolders:()=>void=()=>{}
  private closing=false
  private db:Db;private log:Log;private store:SessionStore;private tokenize:((s:string)=>string)|undefined
  /** P2-2: notified after a native/observer write is accepted (path + revision), never for DB→disk mirroring. */
  onCommitted:((path:string,revision:number)=>void)|undefined
  /** Awaited after native/observer/disk-scan writes commit, before returning observation results. */
  onAfterObserve:((paths:string[])=>Promise<void>|void)|undefined
  constructor(db:Db,root:string,log:Log,store:SessionStore,tokenize?: (s:string)=>string) {this.root=resolve(root);this.db=db;this.log=log;this.store=store;this.tokenize=tokenize}
  async start():Promise<void>{
    if(this.root===dirname(this.root))throw new Error('AA_VAULT must not be a filesystem root')
    await mkdir(this.root,{recursive:true,mode:0o700})
    if((await lstat(this.root)).isSymbolicLink())throw new Error('AA_VAULT must not be a symlink')
    this.root=await realpath(this.root)
    await this.loadState()
    await this.syncFromDb()
    await this.mirrorFolders(await listFolders(this.db))
    this.off=registerDocMirror(this.db,paths=>this.syncFromDb(paths))
    this.offFolders=registerFolderMirror(this.db,(folders,removed)=>this.mirrorFolders(folders,removed))
    await this.scan()
    this.timer=setInterval(()=>{if(this.scanQueued)return;this.scanQueued=true;void this.scan().catch(e=>this.log.warn({code:'E_VAULT_SCAN',error:e instanceof Error?e.name:'Error'},'Markdown workspace scan failed')).finally(()=>{this.scanQueued=false})},250);this.timer.unref()
  }
  private file(path:string):string {if(!DocPath.safeParse(path).success)throw new ProtocolError('E_VALIDATION','invalid vault path');return join(this.root,path==='AGENTS.md'||path.endsWith('/AGENTS.md')?path:path+'.md')}
  private async safeParents(file:string):Promise<void>{
    const rel=relative(this.root,file);if(rel.startsWith('..'+sep)||rel==='..'||isAbsolute(rel))throw new ProtocolError('E_VALIDATION','vault path escapes root')
    let p=this.root
    for(const part of relative(this.root,dirname(file)).split(sep).filter(Boolean)){p=join(p,part);try{const s=await lstat(p);if(s.isSymbolicLink()||!s.isDirectory())throw new Error('E_VAULT_SYMLINK')}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;await mkdir(p,{mode:0o770});await chmod(p,0o770)}}
    if(await realpath(this.root)!==this.root)throw new Error('E_VAULT_SYMLINK')
    try{if((await lstat(file)).isSymbolicLink())throw new Error('E_VAULT_SYMLINK')}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  }
  private async read(file:string):Promise<string>{await this.safeParents(file);const f=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{const st=await f.stat();if(!st.isFile()||st.size>1000000)throw new Error('E_VAULT_FILE_SIZE');return await f.readFile('utf8')}finally{await f.close()}}
  private async atomic(file:string,text:string):Promise<void>{await this.safeParents(file);const tmp=join(dirname(file),'.aa-'+randomUUID());try{await writeFile(tmp,text,{mode:0o660,flag:'wx'});await chmod(tmp,0o660);await rename(tmp,file)}finally{await unlink(tmp).catch(()=>{})}}
  private async loadState():Promise<void>{try{const v=JSON.parse(await this.read(join(this.root,'.anywhereai-vault-state.json'))) as Record<string,Accepted>;for(const [p,a]of Object.entries(v))if(DocPath.safeParse(p).success&&Number.isInteger(a.revision)&&typeof a.hash==='string')this.accepted.set(p,a)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')this.log.warn({code:'E_VAULT_STATE'},'workspace state will be rebuilt')}}
  private async persist():Promise<void>{await this.atomic(join(this.root,'.anywhereai-vault-state.json'),JSON.stringify(Object.fromEntries(this.accepted),null,2));await this.atomic(join(this.root,'.anywhereai-vault-errors.json'),JSON.stringify([...this.issues.values()],null,2))}
  syncFromDb(paths?:string[]):Promise<void>{
    if(this.closing)return Promise.resolve()
    // Only defer re-entrant syncs originating inside the currently running scanOnce()/observeOnce()
    // (which would deadlock on this.job). External callers (HTTP commit/revert, Monitor auto_append)
    // must always chain onto this.job so they never resolve before disk mirroring & accepted state update.
    if((this.inScan||this.inObserve)&&this.opContext.getStore()===true){
      if(paths===undefined)this.pendingSyncAll=true
      else for(const p of paths)this.pendingSyncPaths.add(p)
      return Promise.resolve()
    }
    const next=this.job.then(()=>this.syncFromDbOnce(paths))
    this.job=next.catch(()=>{})
    return next
  }
  private async syncFromDbOnce(paths?:string[]):Promise<void>{
    if(this.closing)return
    const docs=(await this.db.query<{path:string;revision:number;body:string;session:string}>(`SELECT path,revision,body,session FROM documents ${paths?'WHERE path=ANY($1::text[])':''}`,paths?[paths]:[])).rows
    const found=new Set(docs.map(d=>d.path))
    for(const d of docs){const file=this.file(d.path),old=this.accepted.get(d.path);let body:string|undefined;try{body=await this.read(file)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT'){this.issues.set(d.path,{path:d.path,code:'E_VAULT_PATH',message:'symlink or unsupported file'});continue}}
      if(body!==undefined&&body!==d.body&&(!old||hash(body)!==old.hash)){this.issues.set(d.path,{path:d.path,code:'E_STALE_BASE',message:'unaccepted local edit preserved; read current HTTP revision and resolve'});continue}
      if(body!==d.body)await this.atomic(file,d.body)
      this.accepted.set(d.path,{revision:d.revision,hash:hash(d.body),session:d.session});this.issues.delete(d.path)
    }
    for(const path of paths??[...this.accepted.keys()])if(!found.has(path)&&this.accepted.has(path)){const old=this.accepted.get(path)!;let body:string|undefined;try{body=await this.read(this.file(path))}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')continue}if(body!==undefined&&hash(body)!==old.hash){this.issues.set(path,{path,code:'E_STALE_BASE',message:'unaccepted edit preserved after remote deletion'});continue}await unlink(this.file(path)).catch(()=>{});this.accepted.delete(path)}
    await this.persist()
  }
  observe(deviceId:string,input:unknown):Promise<{accepted:number;results:CommitResult[]}>{
    const next=this.job.then(()=>this.observeOnce(deviceId,input))
    this.job=next.then(()=>undefined,()=>undefined)
    return next
  }
  private observeOnce(deviceId:string,input:unknown):Promise<{accepted:number;results:CommitResult[]}>{
    return this.opContext.run(true,async()=>{
    const p=VaultObservation.parse(input),s=await this.store.require(p.sessionId)
    if(s.device_id!==deviceId){this.log.warn({code:'E_VAULT_DEVICE_MISMATCH',sessionId:s.id,sessionDevice:s.device_id,linkDevice:deviceId},'vault observation rejected');throw new ProtocolError('E_FORBIDDEN','vault observation belongs to another device')}
    this.inObserve=true
    const results:CommitResult[]=[]
    try{
      for(const r of p.reads){
        if(isGuidePath(r.path)){
          const d=await getDoc(this.db,r.path)
          if(d&&guideHash(r.body)!==guideHash(d.body))throw new ProtocolError('E_CONFLICT','read guide is not current')
          await markGuideRead(s.id,'agent:'+deviceId,r.path,this.db)
        }else if(this.issues.get(r.path)?.code==='E_STALE_BASE'){
          const d=await getDoc(this.db,r.path)
          if(d&&hash(r.body)===hash(d.body)){
            this.accepted.set(r.path,{revision:d.revision,hash:hash(d.body),session:d.session})
            this.issues.delete(r.path)
          }
        }
      }
      for(const w of p.writes){
        const pendingFile=this.file(w.path);try{await this.safeParents(pendingFile);await chmod(pendingFile,0o660)}catch(e){const code=(e as NodeJS.ErrnoException).code
        // The native writer is a different OS user (e.g. anywhereai-chief) than core (anywhereai). chmod on a file owned by
        // the writer returns EPERM/EACCES even though core can read it (group 660). Do not reject a real native edit for that:
        // the observer has already granted group read and core validates the supplied body. Only unsafe paths are fatal.
        if(code!=='ENOENT'&&code!=='EPERM'&&code!=='EACCES'){this.issues.set(w.path,{path:w.path,code:'E_VAULT_PATH'});this.log.warn({code:'E_VAULT_PATH_REJECT',path:w.path,errCode:code,message:(e as Error).message},'vault path rejected');throw new ProtocolError('E_FORBIDDEN','native document path is not a safe Vault file')}}
        this.claims.set(w.path,{sessionId:s.id,bodyHash:hash(w.body)});const current=await getDoc(this.db,w.path)// Observer-detected native file edits stay OUT of the conversation timeline: the revision is recorded in the docs
        // history only (owner rule 2026-11-23). Explicit doc tools/commits still emit their own receipts.
        const result=await commit({session:'agent:'+deviceId,sessionId:s.id,source:'agent',lang:current?.lang??'zh',writes:[{...w,base_revision:w.base_revision??this.accepted.get(w.path)?.revision??0}]},{db:this.db,log:this.log,tokenize:this.tokenize});results.push(result)
        if(result.ok){
          const rev=result.revisions.find(rr=>rr.path===w.path)?.revision??current?.revision??0
          this.accepted.set(w.path,{revision:rev,hash:hash(w.body),session:'agent:'+deviceId})
          this.issues.delete(w.path)
          this.claims.delete(w.path)
        }else{
          this.log.warn({code:'E_VAULT_COMMIT_FAIL',path:w.path,commitCode:result.code,issues:result.issues},'vault observation commit failed')
          this.issues.set(w.path,{path:w.path,code:result.code,issues:result.issues})
        }
      }
      await this.persist()
    }finally{
      this.inObserve=false
      while((this.pendingSyncAll||this.pendingSyncPaths.size>0)&&!this.closing){
        const all=this.pendingSyncAll
        const batch=all?undefined:[...this.pendingSyncPaths]
        this.pendingSyncAll=false
        this.pendingSyncPaths.clear()
        await this.syncFromDbOnce(batch)
      }
    }
    const committedPaths:string[]=[]
    for(const r of results)if(r.ok)for(const rr of r.revisions){this.onCommitted?.(rr.path,rr.revision);committedPaths.push(rr.path)}
    if(committedPaths.length>0&&this.onAfterObserve){
      try{await this.onAfterObserve(committedPaths)}catch(e){this.log.warn({err:e instanceof Error?e.message:String(e)},'vault onAfterObserve hook failed')}
    }
    return{accepted:results.filter(r=>r.ok).length,results}
    })
  }
  scan():Promise<void>{const next=this.job.then(()=>this.scanOnce());this.job=next.catch(()=>{});return next}
  private scanOnce():Promise<void>{if(this.closing)return Promise.resolve();return this.opContext.run(true,async()=>{this.inScan=true;try{const files=new Map<string,string>();const diskDirs=new Set<string>()
    const walk=async(dir:string)=>{for(const ent of await readdir(dir,{withFileTypes:true})){if(ent.name.startsWith('.'))continue;const file=join(dir,ent.name);if(ent.isSymbolicLink()){this.issues.set(relative(this.root,file),{path:relative(this.root,file),code:'E_VAULT_SYMLINK'});continue}if(ent.isDirectory()){const relDir=relative(this.root,file).split(sep).join('/');if(isValidFolderPath(relDir))diskDirs.add(relDir);await walk(file)}else if(ent.isFile()&&ent.name.endsWith('.md')){const rel=relative(this.root,file).split(sep).join('/'),path=ent.name==='AGENTS.md'?rel:rel.slice(0,-3);if(!DocPath.safeParse(path).success)continue;try{files.set(path,await this.read(file))}catch{this.issues.set(path,{path,code:'E_VAULT_PATH'})}}}}
    await walk(this.root)
    if(diskDirs.size>0){const known=new Set(await listFolders(this.db));const fileParents=new Set<string>();for(const p of files.keys()){const parts=p.split('/');for(let i=1;i<parts.length;i++)fileParents.add(parts.slice(0,i).join('/'))}
      for(const d of diskDirs){if(!known.has(d)&&!fileParents.has(d))await createFolder(this.db,d).catch(()=>{})}
    }
    const scannedCommitted:string[]=[]
    for(const [path,body]of files){const a=this.accepted.get(path);if(a?.hash===hash(body))continue;const claim=this.claims.get(path);const sessionId=claim?.bodyHash===hash(body)?claim.sessionId:'vault-files';const current=await getDoc(this.db,path)
      // A repeated rejected body stays visible and is retried after guide receipt
      // or file modification; the accepted baseline never advances on failure.
      const result=await commit({session:'vault-files',sessionId,source:'agent',lang:current?.lang??'zh',writes:[{path,body,base_revision:a?.revision??0}]},{db:this.db,log:this.log,tokenize:this.tokenize})
      if(result.ok){const d=await getDoc(this.db,path);if(d)this.accepted.set(path,{revision:d.revision,hash:hash(body),session:d.session});this.issues.delete(path);this.onCommitted?.(path,result.revisions[0]?.revision??d?.revision??0);scannedCommitted.push(path)}else this.issues.set(path,{path,code:result.code,issues:result.issues})
    }
    for(const path of this.accepted.keys())if(!files.has(path)){this.issues.set(path,{path,code:'E_AGENT_DELETE',message:'local deletion preserved; delete through an authenticated client'})}
    await this.persist()
    if(scannedCommitted.length>0&&this.onAfterObserve){
      try{await this.onAfterObserve(scannedCommitted)}catch(e){this.log.warn({err:e instanceof Error?e.message:String(e)},'vault scan onAfterObserve hook failed')}
    }
  }finally{
    this.inScan=false
    while((this.pendingSyncAll||this.pendingSyncPaths.size>0)&&!this.closing){
      const all=this.pendingSyncAll
      const batch=all?undefined:[...this.pendingSyncPaths]
      this.pendingSyncAll=false
      this.pendingSyncPaths.clear()
      await this.syncFromDbOnce(batch)
    }
  }})}
  private async mirrorFolders(folders:string[],removed?:string[]):Promise<void>{
    for(const f of folders){if(!isValidFolderPath(f))continue;try{await this.safeParents(join(this.root,f,'x'))}catch{/* ignore unsafe */}}
    if(removed){
      for(const f of [...removed].sort((a,b)=>b.length-a.length)){
        if(!DocPath.safeParse(f).success)continue
        const dir=join(this.root,f)
        const rel=relative(this.root,dir)
        if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))continue
        await rmdir(dir).catch(()=>{/* non-empty or already removed */})
      }
    }
  }
  async stop():Promise<void>{this.closing=true;if(this.timer)clearInterval(this.timer);this.off();this.offFolders();await this.job}
  diagnostics():Issue[]{return [...this.issues.values()]}
}
