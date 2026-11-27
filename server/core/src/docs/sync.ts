/** Library-wide accepted Markdown changes. Own transport over real HTTP/SSE. */
import type {FastifyInstance,FastifyRequest} from 'fastify'
import {z} from 'zod'
import {ProtocolError,issuesOf,type JsonValue} from '@anywhereai/protocol'
import type {Hub} from '../hub/hub.ts'
import type {Principal} from '../auth/service.ts'
import {TicketStore} from '../auth/tickets.ts'
import {RateLimiter} from '../util/ratelimit.ts'
import {DocPath} from './types.ts'
export const DocumentSchema=z.object({path:DocPath,revision:z.number().int().min(1),body:z.string(),lang:z.enum(['zh','en']),updatedAt:z.number()})
export const DocumentChangeSchema=DocumentSchema.extend({seq:z.number().int().min(1),body:z.string().nullable(),changesetId:z.string(),change:z.enum(['create','update','delete','revert'])})
export const DocumentSnapshotSchema=z.object({asOfSeq:z.number().int().min(0),docs:z.array(DocumentSchema)})
export type DocumentChange=z.infer<typeof DocumentChangeSchema>
export type DocumentSnapshot=z.infer<typeof DocumentSnapshotSchema>
const qSchema=z.object({after:z.coerce.number().int().min(0).default(0),limit:z.coerce.number().int().min(1).max(500).default(200)})
const bearer=(req:FastifyRequest)=>{const h=req.headers.authorization;return typeof h==='string'&&h.toLowerCase().startsWith('bearer ')?h.slice(7).trim():undefined}
const parse=<T extends z.ZodType>(schema:T,value:unknown):z.infer<T>=>{const result=schema.safeParse(value);if(!result.success)throw new ProtocolError('E_VALIDATION','invalid document sync request',{issues:issuesOf(result.error) as unknown as JsonValue});return result.data}
export async function registerDocSync(app:FastifyInstance,hub:Hub):Promise<void>{
 const tickets=new TicketStore()
 const rest=new RateLimiter(hub.cfg.AA_REST_RATE_PER_MIN,60000)
 const streams=new Set<()=>void>()
 app.addHook('preClose',async()=>{for(const close of streams)close();streams.clear()})
 const authorize=async(req:FastifyRequest):Promise<Principal>=>{rest.hit(req.ip);return hub.auth.authenticate(bearer(req),req.ip)}
 const changes=async(after:number,limit:number)=>{
  const rows=(await hub.db.query<DocumentChange>(`SELECT seq,path,revision,body,lang,changeset_id AS "changesetId",change_type AS change,received_at AS "updatedAt" FROM document_changes WHERE seq>$1 ORDER BY seq LIMIT $2`,[after,limit])).rows
  return {changes:rows,cursor:rows.at(-1)?.seq??after}
 }
 app.get('/api/v1/docs/sync',async(req)=>{
  await authorize(req)
  return hub.db.tx(async c=>{const watermark=(await c.query<{seq:number}>('SELECT COALESCE(max(seq),0)::bigint seq FROM document_changes')).rows[0]?.seq??0;const docs=(await c.query<DocumentSnapshot['docs'][number]>(`SELECT path,revision,body,lang,updated_at AS "updatedAt" FROM documents ORDER BY path COLLATE "C"`)).rows;return{asOfSeq:watermark,docs}},{isolation:'REPEATABLE READ',readOnly:true})
 })
 app.get('/api/v1/docs/changes',async(req)=>{await authorize(req);const q=parse(qSchema,req.query);return changes(q.after,q.limit)})
 app.post('/api/v1/docs/sync-ticket',async(req)=>{const p=await authorize(req);tickets.sweep();return tickets.issue(p,'document-library')})
 app.get('/api/v1/docs/stream',async(req,reply)=>{
  rest.hit(req.ip)
  const q=parse(z.object({ticket:z.string().min(8).max(200),after:z.coerce.number().int().min(0).default(0)}),req.query),ticket=tickets.consume(q.ticket,'document-library')
  if(!ticket)throw new ProtocolError('E_UNAUTHENTICATED','document stream ticket is invalid or expired')
  if(ticket.principal.kind==='token'){
   const valid=await hub.db.query('SELECT 1 FROM device_tokens t JOIN devices d ON d.id=t.device_id WHERE t.id=$1 AND t.revoked_at IS NULL AND d.revoked_at IS NULL',[ticket.principal.tokenId])
   if(!valid.rowCount)throw new ProtocolError('E_TOKEN_REVOKED','document stream token was revoked')
  }
  reply.hijack();reply.raw.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache','connection':'keep-alive','x-accel-buffering':'no','access-control-allow-origin':'*'})
  let closed=false,cursor=q.after,busy=false
  const tick=async()=>{if(closed||busy)return;busy=true;try{if(ticket.principal.kind==='token'){const valid=await hub.db.query('SELECT 1 FROM device_tokens t JOIN devices d ON d.id=t.device_id WHERE t.id=$1 AND t.revoked_at IS NULL AND d.revoked_at IS NULL',[ticket.principal.tokenId]);if(!valid.rowCount){reply.raw.end();closed=true;return}}
   const result=await changes(cursor,200);for(const change of result.changes){if(closed)break;reply.raw.write(`id: ${change.seq}\nevent: change\ndata: ${JSON.stringify(change)}\n\n`);cursor=change.seq;if(reply.raw.writableLength>hub.cfg.AA_STREAM_MAX_BACKLOG){reply.raw.end();closed=true;break}}
  }catch{reply.raw.end();closed=true}finally{busy=false}}
  const timer=setInterval(()=>void tick(),200),heartbeat=setInterval(()=>{if(!closed)reply.raw.write('event: ping\ndata: {}\n\n')},15000)  // a named event (not an SSE comment) so clients can detect a silently dead stream
  const close=()=>{closed=true;clearInterval(timer);clearInterval(heartbeat);reply.raw.end();streams.delete(close)}
  streams.add(close)
  reply.raw.on('close',close)
  reply.raw.write(`event: subscribed\ndata: ${JSON.stringify({cursor})}\n\n`);await tick()
 })
}
