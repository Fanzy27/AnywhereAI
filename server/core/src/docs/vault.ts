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
import { isGuidePath,guideHash,merge3,isHtmlDocPath,isImageAssetPath,vaultDiskPathOf } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { SessionStore } from '../store/sessions.ts'
import { commit,registerDocMirror,type DocDeps } from './commit.ts'
import { assetResolutionCandidates,DOC_ASSET_MAX_BYTES,registerAssetMirror,type AssetMirrorEvent,type DocAssetStore } from './assets.ts'
import { createFolder, isValidFolderPath, listFolders, registerFolderMirror } from './folders.ts'
import { getDoc } from './query.ts'
import { markGuideRead } from './guides.ts'
import { DocPath,type CommitResult } from './types.ts'

const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const MAX_OBSERVE_ATTEMPTS = 5
interface Accepted {revision:number;hash:string;session:string}
interface Claim {sessionId:string;bodyHash:string}
interface Issue {path:string;code:string;issues?:unknown;message?:string}
export type ObserveCommitResult = CommitResult & { merged?: boolean; mergedBody?: string }
export const VaultObservation=z.object({
  sessionId:z.string().min(1).max(200),
  reads:z.array(z.object({path:DocPath,body:z.string().max(1000000)})).max(100).default([]),
  writes:z.array(z.object({
    path:DocPath,
    body:z.string().max(1000000),
    base_revision:z.number().int().min(0).optional(),
    base_body_hash:z.string().regex(/^[0-9a-f]{64}$/i).optional(),
    base_body:z.string().max(1000000).optional(),
  })).max(100).default([]),
})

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
  private offAssets:()=>void=()=>{}
  private assetStamps=new Map<string,string>()
  private closing=false
  private db:Db;private log:Log;private store:SessionStore;private tokenize:((s:string)=>string)|undefined;private assetStore:DocAssetStore|undefined
  /** P2-2: notified after a native/observer write is accepted (path + revision), never for DB→disk mirroring. */
  onCommitted:((path:string,revision:number)=>void)|undefined
  /** Awaited after native/observer/disk-scan writes commit, before returning observation results. */
  onAfterObserve:((paths:string[])=>Promise<void>|void)|undefined
  constructor(db:Db,root:string,log:Log,store:SessionStore,tokenize?: (s:string)=>string,assetStore?:DocAssetStore) {this.root=resolve(root);this.db=db;this.log=log;this.store=store;this.tokenize=tokenize;this.assetStore=assetStore}
  async start():Promise<void>{
    if(this.root===dirname(this.root))throw new Error('AA_VAULT must not be a filesystem root')
    await mkdir(this.root,{recursive:true,mode:0o700})
    if((await lstat(this.root)).isSymbolicLink())throw new Error('AA_VAULT must not be a symlink')
    this.root=await realpath(this.root)
    await this.loadState()
    await this.syncFromDb()
    await this.syncAssetsFromDb()
    await this.mirrorFolders(await listFolders(this.db))
    this.off=registerDocMirror(this.db,paths=>this.syncFromDb(paths))
    this.offFolders=registerFolderMirror(this.db,(folders,removed)=>this.mirrorFolders(folders,removed))
    this.offAssets=registerAssetMirror(this.db,ev=>this.mirrorAsset(ev))
    await this.scan()
    this.timer=setInterval(()=>{if(this.scanQueued)return;this.scanQueued=true;void this.scan().catch(e=>this.log.warn({code:'E_VAULT_SCAN',error:e instanceof Error?e.name:'Error'},'Markdown workspace scan failed')).finally(()=>{this.scanQueued=false})},250);this.timer.unref()
  }
  private file(path:string):string {if(!DocPath.safeParse(path).success)throw new ProtocolError('E_VALIDATION','invalid vault path');return join(this.root,vaultDiskPathOf(path))}
  private assetFile(path:string):string {if(!DocPath.safeParse(path).success)throw new ProtocolError('E_VALIDATION','invalid vault asset path');return join(this.root,path)}
  private async safeParents(file:string):Promise<void>{
    const rel=relative(this.root,file);if(rel.startsWith('..'+sep)||rel==='..'||isAbsolute(rel))throw new ProtocolError('E_VALIDATION','vault path escapes root')
    let p=this.root
    for(const part of relative(this.root,dirname(file)).split(sep).filter(Boolean)){p=join(p,part);try{const s=await lstat(p);if(s.isSymbolicLink()||!s.isDirectory())throw new Error('E_VAULT_SYMLINK')}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;await mkdir(p,{mode:0o770});await chmod(p,0o770)}}
    if(await realpath(this.root)!==this.root)throw new Error('E_VAULT_SYMLINK')
    try{if((await lstat(file)).isSymbolicLink())throw new Error('E_VAULT_SYMLINK')}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  }
  private async read(file:string):Promise<string>{await this.safeParents(file);const f=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{const st=await f.stat();if(!st.isFile()||st.size>1000000)throw new Error('E_VAULT_FILE_SIZE');return UTF8_FATAL.decode(await f.readFile())}finally{await f.close()}}
  private async readBytes(file:string):Promise<{data:Buffer;stamp:string}>{await this.safeParents(file);const f=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{const st=await f.stat();if(!st.isFile()||st.size<=0||st.size>DOC_ASSET_MAX_BYTES)throw new Error('E_VAULT_FILE_SIZE');const data=await f.readFile();return {data,stamp:`${st.mtimeMs}:${st.size}`}}finally{await f.close()}}
  private async atomic(file:string,text:string):Promise<void>{await this.safeParents(file);const tmp=join(dirname(file),'.aa-'+randomUUID());try{await writeFile(tmp,text,{mode:0o660,flag:'wx'});await chmod(tmp,0o660);await rename(tmp,file)}finally{await unlink(tmp).catch(()=>{})}}
  private async atomicBytes(file:string,data:Buffer):Promise<string>{await this.safeParents(file);const tmp=join(dirname(file),'.aa-'+randomUUID());try{await writeFile(tmp,data,{mode:0o660,flag:'wx'});await chmod(tmp,0o660);await rename(tmp,file);const st=await lstat(file);return `${st.mtimeMs}:${st.size}`}finally{await unlink(tmp).catch(()=>{})}}
  private async syncAssetsFromDb():Promise<void>{
    if(!this.assetStore||this.closing)return
    let rows
    try{rows=await this.assetStore.listAllRows()}catch{return}
    for(const r of rows){
      if(!this.assetStore.blobExists(r.sha256))continue
      const file=this.assetFile(r.path)
      try{
        const st=await lstat(file)
        if(st.isSymbolicLink()||!st.isFile())continue
        // Preserve existing disk file (next scan will reconcile if hash differs)
        continue
      }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')continue}
      try{
        const data=await readFile(this.assetStore.blobPath(r.sha256))
        const stamp=await this.atomicBytes(file,data)
        this.assetStamps.set(r.path,stamp)
      }catch(e){this.log.warn({code:'E_VAULT_ASSET_MIRROR',path:r.path,error:e instanceof Error?e.message:String(e)},'failed to mirror DB asset to vault disk')}
    }
  }
  private mirrorAsset(ev:AssetMirrorEvent):Promise<void>{
    if(this.closing)return Promise.resolve()
    const run=async()=>{
      if(this.closing)return
      const file=this.assetFile(ev.path)
      if(ev.kind==='put'){
        const stamp=await this.atomicBytes(file,ev.data)
        this.assetStamps.set(ev.path,stamp)
      }else{
        await unlink(file).catch(()=>{})
        this.assetStamps.delete(ev.path)
      }
    }
    if((this.inScan||this.inObserve)&&this.opContext.getStore()===true)return run()
    const next=this.job.then(run)
    this.job=next.catch(()=>{})
    return next
  }
  async tryIngestAsset(rawTarget:string,fromDoc?:string):Promise<string|null>{
    if(!this.assetStore||this.closing)return null
    for(const cand of assetResolutionCandidates(rawTarget,fromDoc)){
      if(!isImageAssetPath(cand))continue
      const segs=cand.split('/')
      if(segs[0]==='system')continue
      const file=this.assetFile(cand)
      try{
        const {data,stamp}=await this.readBytes(file)
        await this.assetStore.save({path:cand,data,session:'vault-files',allowSealed:true,mirror:false})
        this.assetStamps.set(cand,stamp)
        return cand
      }catch{/* missing or unreadable */}
    }
    // For Obsidian short-name links without '/', run one fresh scan so newly placed files are indexed.
    if(!rawTarget.includes('/')){
      await this.scan().catch(()=>{})
      const hit=await this.assetStore.resolve(rawTarget,{fromDoc})
      if(hit)return hit.path
    }
    return null
  }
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
  private async lookupRevisionBody(path:string,revision:number):Promise<string|undefined>{
    if(revision<=0)return undefined
    const row=(await this.db.query<{body:string}>('SELECT body FROM document_revisions WHERE path = $1 AND revision = $2',[path,revision])).rows[0]
    return row?.body
  }
  private async lookupRevisionByHash(path:string,bodyHash:string):Promise<{revision:number;body:string}|undefined>{
    const row=(await this.db.query<{revision:number;body:string}>('SELECT revision, body FROM document_revisions WHERE path = $1 AND body_hash = $2 ORDER BY revision DESC LIMIT 1',[path,bodyHash.toLowerCase()])).rows[0]
    return row
  }
  private async reconcileDiskAfterMergedCommit(file:string,originalWriteBody:string,committedBody:string):Promise<void>{
    let diskNow:string|undefined
    try{diskNow=await this.read(file)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')return}
    if(diskNow===committedBody)return
    let target=committedBody
    if(diskNow!==undefined&&diskNow!==originalWriteBody){
      const combined=merge3(originalWriteBody,diskNow,committedBody,{mergePureInsertions:true})
      if(combined===null)return
      target=combined
    }
    try{await this.atomic(file,target)}catch(e){this.log.warn({code:'E_VAULT_MERGE_DISK',error:e instanceof Error?e.message:String(e)},'merged vault commit could not rewrite disk file directly')}
  }
  async readMirrored(path:string):Promise<{body:string|null;issue?:Issue}>{
    await this.job
    const file=this.file(path)
    let body:string|null=null
    try{body=await this.read(file)}catch(e){
      if((e as NodeJS.ErrnoException).code!=='ENOENT'){
        const issue=this.issues.get(path)??{path,code:'E_VAULT_PATH',message:'unable to read mirrored vault file'}
        return {body:null,issue}
      }
    }
    const issue=this.issues.get(path)
    return issue?{body,issue}:{body}
  }
  private async syncFromDbOnce(paths?:string[]):Promise<void>{
    if(this.closing)return
    const docs=(await this.db.query<{path:string;revision:number;body:string;session:string}>(`SELECT path,revision,body,session FROM documents ${paths?'WHERE path=ANY($1::text[])':''}`,paths?[paths]:[])).rows
    const found=new Set(docs.map(d=>d.path))
    for(const d of docs){const file=this.file(d.path),old=this.accepted.get(d.path);let body:string|undefined;try{body=await this.read(file)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT'){this.issues.set(d.path,{path:d.path,code:'E_VAULT_PATH',message:'symlink or unsupported file'});continue}}
      if(body!==undefined&&body!==d.body&&(!old||hash(body)!==old.hash)){
        // If DB has not moved past the accepted baseline, the disk file merely holds a pending local edit waiting for scan()/observe() — not a remote conflict.
        if(old&&old.revision===d.revision&&old.hash===hash(d.body))continue
        // Local disk has unaccepted edits. Attempt a non-destructive 3-way merge against the last accepted DB
        // revision so DB-side writes (e.g. project_todo_add) are mirrored to disk while preserving local edits.
        // Never commit local edits to DB here — filesystem events never acquire human permissions.
        let mergedDisk:string|null=null
        if(old&&old.revision>0&&old.revision<d.revision){
          const baseBody=await this.lookupRevisionBody(d.path,old.revision)
          if(baseBody!==undefined&&hash(baseBody)===old.hash){
            mergedDisk=merge3(baseBody,body,d.body,{mergePureInsertions:true})
          }
        }
        if(mergedDisk!==null){
          if(mergedDisk!==body)await this.atomic(file,mergedDisk)
          // Advance accepted to DB's revision/hash (not mergedDisk's hash) so any preserved local edit remains
          // pending for observe()/scan() validation and never silently acquires human permissions.
          this.accepted.set(d.path,{revision:d.revision,hash:hash(d.body),session:d.session})
          if(mergedDisk===d.body||this.issues.get(d.path)?.code==='E_STALE_BASE')this.issues.delete(d.path)
          continue
        }
        this.issues.set(d.path,{path:d.path,code:'E_STALE_BASE',message:'unaccepted local edit preserved; read current HTTP revision and resolve'});continue
      }
      if(body!==d.body)await this.atomic(file,d.body)
      this.accepted.set(d.path,{revision:d.revision,hash:hash(d.body),session:d.session});this.issues.delete(d.path)
    }
    for(const path of paths??[...this.accepted.keys()])if(!found.has(path)&&this.accepted.has(path)){const old=this.accepted.get(path)!;let body:string|undefined;try{body=await this.read(this.file(path))}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')continue}if(body!==undefined&&hash(body)!==old.hash){this.issues.set(path,{path,code:'E_STALE_BASE',message:'unaccepted edit preserved after remote deletion'});continue}await unlink(this.file(path)).catch(()=>{});this.accepted.delete(path);this.issues.delete(path)}
    await this.persist()
  }
  observe(deviceId:string,input:unknown):Promise<{accepted:number;results:ObserveCommitResult[]}>{
    const next=this.job.then(()=>this.observeOnce(deviceId,input))
    this.job=next.then(()=>undefined,()=>undefined)
    return next
  }
  private observeOnce(deviceId:string,input:unknown):Promise<{accepted:number;results:ObserveCommitResult[]}>{
    return this.opContext.run(true,async()=>{
    const parsed=VaultObservation.safeParse(input)
    if(!parsed.success)throw new ProtocolError('E_VALIDATION','invalid vault observation')
    const p=parsed.data,s=await this.store.require(p.sessionId)
    if(s.device_id!==deviceId){this.log.warn({code:'E_VAULT_DEVICE_MISMATCH',sessionId:s.id,sessionDevice:s.device_id,linkDevice:deviceId},'vault observation rejected');throw new ProtocolError('E_FORBIDDEN','vault observation belongs to another device')}
    this.inObserve=true
    const results:ObserveCommitResult[]=[]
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
        this.claims.set(w.path,{sessionId:s.id,bodyHash:hash(w.body)})
        const explicitBaseHash=(w.base_body_hash??(w.base_body!==undefined?hash(w.base_body):undefined))?.toLowerCase()
        let finalResult:ObserveCommitResult|undefined
        let committedBody=w.body
        let didMerge=false
        let currentAtCommit:Awaited<ReturnType<typeof getDoc>>=null

        for(let attempt=0;attempt<MAX_OBSERVE_ATTEMPTS;attempt++){
          const current=await getDoc(this.db,w.path)
          currentAtCommit=current
          const accepted=this.accepted.get(w.path)
          let bodyToCommit=w.body
          let baseRevToCommit:number
          let mergedThisAttempt=false
          let canRetryConflict=false

          if(w.base_revision!==undefined){
            // Caller explicitly pinned base_revision: honor verbatim without silent rebase.
            baseRevToCommit=w.base_revision
          }else if(!current){
            baseRevToCommit=0
          }else if(w.body===current.body){
            baseRevToCommit=current.revision
          }else if(explicitBaseHash!==undefined){
            if(explicitBaseHash===current.body_hash.toLowerCase()){
              baseRevToCommit=current.revision
              canRetryConflict=true
            }else{
              // Caller's base differs from DB current: resolve base revision and 3-way merge instead of overwriting!
              const revHit=await this.lookupRevisionByHash(w.path,explicitBaseHash)
              let baseBody=revHit?.body??w.base_body
              let staleBaseRev=revHit?Number(revHit.revision):undefined
              if(baseBody===undefined&&accepted&&accepted.hash.toLowerCase()===explicitBaseHash){
                baseBody=await this.lookupRevisionBody(w.path,accepted.revision)
                staleBaseRev=accepted.revision
              }
              const merged=baseBody!==undefined?merge3(baseBody,w.body,current.body,{mergePureInsertions:true}):null
              if(merged!==null){
                bodyToCommit=merged
                baseRevToCommit=current.revision
                mergedThisAttempt=merged!==w.body
                canRetryConflict=true
              }else{
                // Genuine overlapping conflict or unresolvable stale base: refuse to overwrite current DB revision.
                baseRevToCommit=staleBaseRev!==undefined&&staleBaseRev!==current.revision
                  ?staleBaseRev
                  :Math.max(0,current.revision-1)
              }
            }
          }else if(accepted&&accepted.revision>0&&accepted.revision<current.revision){
            // Legacy caller without base_body_hash while accepted lags behind DB: try 3-way merge against accepted rev.
            const baseBody=await this.lookupRevisionBody(w.path,accepted.revision)
            const merged=baseBody!==undefined?merge3(baseBody,w.body,current.body,{mergePureInsertions:true}):null
            if(merged!==null){
              bodyToCommit=merged
              baseRevToCommit=current.revision
              mergedThisAttempt=merged!==w.body
              canRetryConflict=true
            }else{
              baseRevToCommit=accepted.revision
            }
          }else{
            baseRevToCommit=accepted?.revision??0
          }

          // Observer-detected native file edits stay OUT of the conversation timeline: the revision is recorded in the docs
          // history only (owner rule 2026-11-23). Explicit doc tools/commits still emit their own receipts.
          const result=await commit(
            {session:'agent:'+deviceId,sessionId:s.id,source:'agent',lang:current?.lang??'zh',writes:[{path:w.path,body:bodyToCommit,base_revision:baseRevToCommit}]},
            {db:this.db,log:this.log,tokenize:this.tokenize},
          )
          if(result.ok){
            committedBody=bodyToCommit
            didMerge=mergedThisAttempt
            finalResult=mergedThisAttempt?{...result,merged:true,mergedBody:bodyToCommit}:result
            break
          }
          if(result.code==='E_CONFLICT'&&canRetryConflict&&attempt+1<MAX_OBSERVE_ATTEMPTS){
            continue
          }
          finalResult=result
          break
        }

        const result=finalResult!
        results.push(result)
        if(result.ok){
          const rev=result.revisions.find(rr=>rr.path===w.path)?.revision??currentAtCommit?.revision??0
          if(didMerge){
            await this.reconcileDiskAfterMergedCommit(pendingFile,w.body,committedBody)
          }
          this.accepted.set(w.path,{revision:rev,hash:hash(committedBody),session:'agent:'+deviceId})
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
  private scanOnce():Promise<void>{if(this.closing)return Promise.resolve();return this.opContext.run(true,async()=>{this.inScan=true;try{const files=new Map<string,string>();const diskDirs=new Set<string>();const diskAssets=new Map<string,string>();const assetParents=new Set<string>();const seenSymlinks=new Set<string>();const readFailed=new Set<string>()
    const walk=async(dir:string)=>{for(const ent of await readdir(dir,{withFileTypes:true})){if(ent.name.startsWith('.')||ent.name.startsWith('~$'))continue;const file=join(dir,ent.name);if(ent.isSymbolicLink()){const relSym=relative(this.root,file).split(sep).join('/');seenSymlinks.add(relSym);this.issues.set(relSym,{path:relSym,code:'E_VAULT_SYMLINK'});continue}if(ent.isDirectory()){const relDir=relative(this.root,file).split(sep).join('/');if(isValidFolderPath(relDir))diskDirs.add(relDir);await walk(file)}else if(ent.isFile()&&(ent.name.endsWith('.md')||isHtmlDocPath(ent.name))){const rel=relative(this.root,file).split(sep).join('/'),path=ent.name==='AGENTS.md'||ent.name==='_module.md'||isHtmlDocPath(ent.name)?rel:rel.slice(0,-3);if(!DocPath.safeParse(path).success)continue;try{files.set(path,await this.read(file))}catch{readFailed.add(path);this.issues.set(path,{path,code:'E_VAULT_PATH'})}}else if(ent.isFile()&&this.assetStore&&isImageAssetPath(ent.name)){const rel=relative(this.root,file).split(sep).join('/');if(!DocPath.safeParse(rel).success||rel.startsWith('system/'))continue;diskAssets.set(rel,file);const parts=rel.split('/');for(let i=1;i<parts.length;i++)assetParents.add(parts.slice(0,i).join('/'))}}}
    await walk(this.root)
    if(this.assetStore&&diskAssets.size>0){
      for(const [rel,file]of diskAssets){
        try{
          const st=await lstat(file)
          if(st.isSymbolicLink()||!st.isFile()||st.size<=0||st.size>DOC_ASSET_MAX_BYTES)continue
          const stamp=`${st.mtimeMs}:${st.size}`
          if(this.assetStamps.get(rel)===stamp)continue
          const {data,stamp:readStamp}=await this.readBytes(file)
          await this.assetStore.save({path:rel,data,session:'vault-files',allowSealed:true,mirror:false})
          this.assetStamps.set(rel,readStamp)
        }catch(e){
          this.log.warn({code:'E_VAULT_ASSET_SCAN',path:rel,error:e instanceof Error?e.message:String(e)},'failed to ingest vault image asset')
        }
      }
    }
    if(diskDirs.size>0){const known=new Set(await listFolders(this.db));const fileParents=new Set<string>();for(const p of files.keys()){const parts=p.split('/');for(let i=1;i<parts.length;i++)fileParents.add(parts.slice(0,i).join('/'))}
      for(const d of diskDirs){if(!known.has(d)&&!fileParents.has(d)&&!assetParents.has(d))await createFolder(this.db,d).catch(()=>{})}
    }
    const scannedCommitted:string[]=[]
    for(const [path,body]of files){const a=this.accepted.get(path);if(a?.hash===hash(body)){this.issues.delete(path);continue}const claim=this.claims.get(path);const sessionId=claim?.bodyHash===hash(body)?claim.sessionId:'vault-files';const current=await getDoc(this.db,path)
      let bodyToCommit=body
      let baseRev=a?.revision??0
      let merged=false
      if(a&&current&&a.revision>0&&a.revision<current.revision){
        const baseBody=await this.lookupRevisionBody(path,a.revision)
        const m=baseBody!==undefined?merge3(baseBody,body,current.body,{mergePureInsertions:true}):null
        if(m!==null){
          bodyToCommit=m
          baseRev=current.revision
          merged=m!==body
        }
      }
      // A repeated rejected body stays visible and is retried after guide receipt
      // or file modification; the accepted baseline never advances on failure.
      const result=await commit({session:'vault-files',sessionId,source:'agent',lang:current?.lang??'zh',writes:[{path,body:bodyToCommit,base_revision:baseRev}]},{db:this.db,log:this.log,tokenize:this.tokenize})
      if(result.ok){
        if(merged)await this.reconcileDiskAfterMergedCommit(this.file(path),body,bodyToCommit)
        const committedRev=result.revisions[0]?.revision??current?.revision??0
        if(committedRev>0)this.accepted.set(path,{revision:committedRev,hash:hash(bodyToCommit),session:'vault-files'})
        this.issues.delete(path)
        if(result.revisions.length>0){
          this.onCommitted?.(path,committedRev)
          scannedCommitted.push(path)
        }
      }else this.issues.set(path,{path,code:result.code,issues:result.issues})
    }
    for(const path of this.accepted.keys())if(!files.has(path)&&!readFailed.has(path)){this.issues.set(path,{path,code:'E_AGENT_DELETE',message:'local deletion preserved; delete through an authenticated client'})}
    for(const issuePath of [...this.issues.keys()]){
      if(!files.has(issuePath)&&!this.accepted.has(issuePath)&&!seenSymlinks.has(issuePath)&&!readFailed.has(issuePath)){
        this.issues.delete(issuePath)
      }
    }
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
        try{
          await this.safeParents(dir)
          const st=await lstat(dir)
          if(st.isSymbolicLink()||!st.isDirectory())continue
          await rmdir(dir)
        }catch{/* non-empty, unsafe symlink, or already removed */}
      }
    }
  }
  async stop():Promise<void>{this.closing=true;if(this.timer)clearInterval(this.timer);this.off();this.offFolders();this.offAssets();await this.job}
  diagnostics():Issue[]{return [...this.issues.values()]}
}
