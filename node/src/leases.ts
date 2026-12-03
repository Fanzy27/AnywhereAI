/** Per-session workspace access grants. Multiple agents may share one directory.
 * Own work. V1 exclusive leases migrate without dropping existing permissions. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Lease } from '@anywhereai/protocol'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'
const Grant = z.object({ leaseId:z.string(),deviceId:z.string(),sessionId:z.string(),cwd:z.string(),acquiredAt:z.number(),expiresAt:z.number().optional() })
const V2 = z.object({version:z.literal(2),grants:z.array(Grant)})
const V1 = z.object({version:z.literal(1),leases:z.record(z.string(),Grant.omit({cwd:true}))})
function normalizeLeaseCwd(raw: string): string {
  if (!raw) return raw
  // Windows drive root (e.g. C:\ or C:/) stays rooted; strip trailing separators on subpaths.
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    const sepChar = raw.includes('\\') ? '\\' : '/'
    const collapsed = raw.replace(/[\\/]+/g, sepChar)
    return collapsed.length > 3 ? collapsed.replace(/[\\/]+$/, '') : collapsed
  }
  const collapsed = raw.replace(/\/+/g, '/')
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed
}
export class LeaseStore {
  private map = new Map<string,Lease>()
  private readonly file:string|undefined
  private readonly deviceId:string
  constructor(deviceId:string,file?:string){
    this.deviceId=deviceId;this.file=file
    const raw=file?readJsonFile(file):undefined,v2=V2.safeParse(raw)
    if(v2.success)for(const grant of v2.data.grants)this.map.set(grant.leaseId,{...grant,cwd:normalizeLeaseCwd(grant.cwd)})
    else {const v1=V1.safeParse(raw);if(v1.success)for(const [cwd,grant]of Object.entries(v1.data.leases))this.map.set(grant.leaseId,{...grant,cwd:normalizeLeaseCwd(cwd)})}
    this.pruneExpired()
  }
  acquire(cwd:string,sessionId:string,ttlMs?:number):Lease{
    this.pruneExpired()
    const normCwd = normalizeLeaseCwd(cwd)
    const old=this.get(normCwd,sessionId),lease:Lease={leaseId:old?.leaseId??randomUUID(),deviceId:this.deviceId,sessionId,cwd:normCwd,acquiredAt:old?.acquiredAt??Date.now(),...(ttlMs===undefined?{}:{expiresAt:Date.now()+ttlMs})}
    this.map.set(lease.leaseId,lease);this.save();return lease
  }
  release(opts:{leaseId?:string;sessionId?:string;reason:string}):boolean{
    if(opts.leaseId){const found=this.map.delete(opts.leaseId);if(found)this.save();return found}
    return opts.sessionId!==undefined&&this.releaseBySession(opts.sessionId)>0
  }
  releaseBySession(sessionId:string):number{let n=0;for(const [id,l]of this.map)if(l.sessionId===sessionId){this.map.delete(id);n++}if(n)this.save();return n}
  get(cwd:string,sessionId?:string):Lease|undefined{this.pruneExpired();const normCwd=normalizeLeaseCwd(cwd);return [...this.map.values()].find(l=>l.cwd===normCwd&&(sessionId===undefined||l.sessionId===sessionId))}
  all():Lease[]{this.pruneExpired();return [...this.map.values()]}
  private pruneExpired():void{const now=Date.now();for(const [id,l]of this.map)if(l.expiresAt!==undefined&&l.expiresAt<=now)this.map.delete(id)}
  private save():void{if(this.file)writeFileAtomic(this.file,JSON.stringify({version:2,grants:this.all()}))}
}
