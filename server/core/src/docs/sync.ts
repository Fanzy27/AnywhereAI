/** Library-wide accepted Markdown changes. Own transport over real HTTP/SSE. */
import { randomBytes } from 'node:crypto'
import type {FastifyInstance,FastifyRequest} from 'fastify'
import {z} from 'zod'
import {ProtocolError,issuesOf,type JsonValue} from '@anywhereai/protocol'
import type {Hub} from '../hub/hub.ts'
import type {Principal} from '../auth/service.ts'
import {TicketStore} from '../auth/tickets.ts'
import {RateLimiter} from '../util/ratelimit.ts'
import {DocPath} from './types.ts'
import {onAgentAccessRevoked,onDocCommitted} from './commit.ts'
import {listFolders,listRedirects,onFoldersChanged} from './folders.ts'
import {isSealedPath} from './paths.ts'
export const DocumentSchema=z.object({path:DocPath,revision:z.number().int().min(1),body:z.string(),lang:z.enum(['zh','en']),updatedAt:z.number()})
export const DocumentChangeSchema=DocumentSchema.extend({seq:z.number().int().min(1),body:z.string().nullable(),changesetId:z.string(),change:z.enum(['create','update','delete','revert'])})
export const DocumentSnapshotSchema=z.object({asOfSeq:z.number().int().min(0),docs:z.array(DocumentSchema),folders:z.array(z.string()).optional(),redirects:z.record(z.string(),z.string()).optional()})
export type DocumentChange=z.infer<typeof DocumentChangeSchema>
export type DocumentSnapshot=z.infer<typeof DocumentSnapshotSchema>
const qSchema=z.object({after:z.coerce.number().int().min(0).default(0),limit:z.coerce.number().int().min(1).max(500).default(200)})
const docProbeBody=z.object({streamId:z.string().min(1).max(128),nonce:z.string().min(1).max(64)})
const ownerKeyOf=(p:Principal):string=>p.kind==='admin'?'admin':`tok:${p.tokenId}`
const bearer=(req:FastifyRequest)=>{const h=req.headers.authorization;return typeof h==='string'&&h.toLowerCase().startsWith('bearer ')?h.slice(7).trim():undefined}
const parse=<T extends z.ZodType>(schema:T,value:unknown):z.infer<T>=>{const result=schema.safeParse(value);if(!result.success)throw new ProtocolError('E_VALIDATION','invalid document sync request',{issues:issuesOf(result.error) as unknown as JsonValue});return result.data}
export async function registerDocSync(app:FastifyInstance,hub:Hub):Promise<void>{
 const tickets=new TicketStore()
 const rest=new RateLimiter(hub.cfg.AA_REST_RATE_PER_MIN,60000)
 const streams=new Set<()=>void>()
 const streamProbes=new Map<string,{ownerKey:string;probe:(nonce:string)=>boolean}>()
 const streamsByDevice=new Map<string,Set<()=>void>>()
 const wakers=new Set<()=>void>()
 const folderPushers=new Set<(folders:string[])=>void>()
 const revokePushers=new Set<(paths:string[])=>void>()
 const offCommit=onDocCommitted(hub.db,()=>{for(const wake of [...wakers])wake()})
 const offFolders=onFoldersChanged(hub.db,(folders)=>{for(const push of [...folderPushers])push(folders)})
 const offAccessRevoked=onAgentAccessRevoked(hub.db,(paths)=>{for(const push of [...revokePushers])push(paths)})
 const offRevoked=hub.auth.onRevoked((deviceId)=>{
  const set=streamsByDevice.get(deviceId)
  if(!set)return
  for(const close of [...set])close()
 })
 const assertDocsEnabled=()=>{
  if(!hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')){
   throw new ProtocolError('E_PLUGIN_DISABLED','Plugin "anywhere.docs" is disabled or uninstalled',{pluginId:'anywhere.docs',feature_disabled:true})
  }
 }
 const offPluginDisabled=hub.plugins.onLifecycle((ev)=>{
  if(ev.pluginId==='anywhere.docs'&&(ev.action==='disabled'||ev.action==='uninstalled')){
   for(const close of [...streams])close()
  }
 })
 app.addHook('preClose',async()=>{offCommit();offFolders();offAccessRevoked();offRevoked();offPluginDisabled();wakers.clear();folderPushers.clear();revokePushers.clear();for(const close of [...streams])close();streams.clear();streamProbes.clear();streamsByDevice.clear()})
 const authorize=async(req:FastifyRequest):Promise<Principal>=>{rest.hit(req.ip);const p=await hub.auth.authenticate(bearer(req),req.ip);assertDocsEnabled();return p}
 const isAgent=(p:Principal):boolean=>p.kind==='token'&&(p.role==='device'||p.agent===true)
 // A superseded non-delete revision whose body retention dropped (maint/retention.ts) is skipped: a later change for the same
 // path follows, and a NULL body would otherwise read as a transient delete on clients and device replicas.
 const changes=async(after:number,limit:number,excludeSealed=false)=>{
  const rows=(await hub.db.query<DocumentChange>(`SELECT seq,path,revision,body,lang,changeset_id AS "changesetId",change_type AS change,received_at AS "updatedAt" FROM document_changes WHERE seq>$1 AND NOT (body IS NULL AND change_type<>'delete' AND EXISTS (SELECT 1 FROM document_changes n WHERE n.path=document_changes.path AND n.revision>document_changes.revision))${excludeSealed?" AND agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%' AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.path = document_changes.path AND d.agent_access = 'none')":''} ORDER BY seq LIMIT $2`,[after,limit])).rows
  return {changes:rows,cursor:rows.at(-1)?.seq??after}
 }
 const maxSeq=async():Promise<number>=>(await hub.db.query<{seq:number}>('SELECT COALESCE(max(seq),0)::bigint seq FROM document_changes')).rows[0]?.seq??0
 app.get('/api/v1/docs/sync',async(req,reply)=>{
  rest.hit(req.ip)
  const p=await hub.auth.authenticate(bearer(req),req.ip)
  reply.header('cache-control','no-store')
  if(!hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')){
   // Compatibility contract (design-final.md §6.1): authenticated callers receive empty snapshot + feature_disabled.
   return{asOfSeq:0,docs:[],folders:[],redirects:{},feature_disabled:true}
  }
  const excludeSealed=isAgent(p)
  return hub.db.tx(async c=>{
   const watermark=(await c.query<{seq:number}>('SELECT COALESCE(max(seq),0)::bigint seq FROM document_changes')).rows[0]?.seq??0
   const docs=(await c.query<DocumentSnapshot['docs'][number]>(`SELECT path,revision,body,lang,updated_at AS "updatedAt" FROM documents${excludeSealed?" WHERE agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'":''} ORDER BY path COLLATE "C"`)).rows
   const folders=await listFolders(c,{excludeSealed})
   const redirects=await listRedirects(c,{excludeSealed})
   return{asOfSeq:watermark,docs,folders,redirects}
  },{isolation:'REPEATABLE READ',readOnly:true})
 })
 app.get('/api/v1/docs/changes',async(req,reply)=>{const p=await authorize(req);reply.header('cache-control','no-store');const q=parse(qSchema,req.query);return changes(q.after,q.limit,isAgent(p))})
 app.post('/api/v1/docs/sync-ticket',async(req,reply)=>{const p=await authorize(req);reply.header('cache-control','no-store');tickets.sweep();return tickets.issue(p,'document-library')})
 app.post('/api/v1/docs/stream/probe',async(req,reply)=>{
  const p=await authorize(req)
  const body=parse(docProbeBody,req.body??{})
  reply.header('cache-control','no-store')
  const entry=streamProbes.get(body.streamId)
  const delivered=Boolean(entry&&entry.ownerKey===ownerKeyOf(p)&&entry.probe(body.nonce))
  return {ok:true,delivered,serverTime:Date.now()}
 })
 app.get('/api/v1/docs/stream',async(req,reply)=>{
  rest.hit(req.ip)
  const q=parse(z.object({ticket:z.string().min(8).max(200),after:z.coerce.number().int().min(0).default(0)}),req.query),ticket=tickets.consume(q.ticket,'document-library')
  if(!ticket)throw new ProtocolError('E_UNAUTHENTICATED','document stream ticket is invalid or expired')
  if(ticket.principal.kind==='token'){
   const valid=await hub.db.query('SELECT 1 FROM device_tokens t JOIN devices d ON d.id=t.device_id WHERE t.id=$1 AND t.revoked_at IS NULL AND d.revoked_at IS NULL',[ticket.principal.tokenId])
   if(!valid.rowCount)throw new ProtocolError('E_TOKEN_REVOKED','document stream token was revoked')
  }
  assertDocsEnabled()
  const latestSeq=await maxSeq()
  const streamId='dsse_'+randomBytes(8).toString('hex')
  const ownerKey=ownerKeyOf(ticket.principal)
  reply.hijack()
  req.socket?.setNoDelay?.(true)
  req.socket?.setKeepAlive?.(true,15_000)
  req.socket?.setTimeout?.(0)
  reply.raw.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-cache, no-store, no-transform','connection':'keep-alive','x-accel-buffering':'no','access-control-allow-origin':'*','x-sse-stream-id':streamId,'access-control-expose-headers':'x-sse-stream-id'})
  reply.raw.flushHeaders?.()
  let closed=false,cursor=q.after,busy=false,pending=false,lastAuthCheckAt=Date.now()
  const tokenDeviceId=ticket.principal.kind==='token'?ticket.principal.deviceId:undefined
  const close=()=>{
   if(closed)return
   closed=true
   clearInterval(timer);clearInterval(heartbeat)
   streams.delete(close);streamProbes.delete(streamId);wakers.delete(wake);folderPushers.delete(pushFolders);revokePushers.delete(pushRevoke)
   if(tokenDeviceId){
    const set=streamsByDevice.get(tokenDeviceId)
    set?.delete(close)
    if(set&&set.size===0)streamsByDevice.delete(tokenDeviceId)
   }
   try{reply.raw.end()}catch{/* already ended */}
  }
  const send=(chunk:string):boolean=>{
   if(closed)return false
   try{reply.raw.write(chunk);return true}catch{close();return false}
  }
  const streamIsAgent=isAgent(ticket.principal)
  streamProbes.set(streamId,{ownerKey,probe:(nonce:string)=>send(`event: pong\ndata: ${JSON.stringify({nonce,serverTime:Date.now()})}\n\n`)})
  const pushFolders=(folders:string[])=>{
   const visible=streamIsAgent?folders.filter(f=>!isSealedPath(f)):folders
   send(`event: folders\ndata: ${JSON.stringify({folders:visible})}\n\n`)
  }
  const pushRevoke=(paths:string[])=>{
   if(!streamIsAgent||paths.length===0)return
   send(`event: revoke\ndata: ${JSON.stringify({paths})}\n\n`)
  }
  const tick=async()=>{
   if(closed)return
   if(!hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')){close();return}
   if(busy){pending=true;return}
   busy=true
   try{
    do{
     pending=false
     const now=Date.now()
     if(ticket.principal.kind==='token'&&now-lastAuthCheckAt>=30_000){
      lastAuthCheckAt=now
      const valid=await hub.db.query('SELECT 1 FROM device_tokens t JOIN devices d ON d.id=t.device_id WHERE t.id=$1 AND t.revoked_at IS NULL AND d.revoked_at IS NULL',[ticket.principal.tokenId])
      if(!valid.rowCount){close();return}
     }
     while(!closed){
      const result=await changes(cursor,200,isAgent(ticket.principal))
      for(const change of result.changes){
       if(closed)break
       if(!send(`id: ${change.seq}\nevent: change\ndata: ${JSON.stringify(change)}\n\n`))return
       cursor=change.seq
       if(reply.raw.writableLength>hub.cfg.AA_STREAM_MAX_BACKLOG){close();return}
      }
      if(result.changes.length<200)break
     }
    }while(pending&&!closed)
   }catch{close()}finally{busy=false}
  }
  const wake=()=>{void tick()}
  // Named `event: ping` (not an SSE comment) so clients can detect a silently dead stream.
  // Primary delivery is event-driven via `onDocCommitted`; fallback sweep runs every 15s (was 500ms).
  const timer=setInterval(wake,15_000),heartbeat=setInterval(()=>{send(`event: ping\ndata: ${JSON.stringify({cursor})}\n\n`)},12_000)
  timer.unref?.();heartbeat.unref?.()
  streams.add(close);wakers.add(wake);folderPushers.add(pushFolders);revokePushers.add(pushRevoke)
  if(tokenDeviceId){
   let set=streamsByDevice.get(tokenDeviceId)
   if(!set){set=new Set();streamsByDevice.set(tokenDeviceId,set)}
   set.add(close)
  }
  reply.raw.on('close',close)
  reply.raw.on('error',close)
  if(!send(`event: subscribed\ndata: ${JSON.stringify({cursor,latestSeq,streamId})}\n\n`))return
  if(cursor>latestSeq){
   cursor=latestSeq
   if(!send(`event: reset\ndata: ${JSON.stringify({asOfSeq:latestSeq})}\n\n`))return
  }
  await tick()
 })
}
