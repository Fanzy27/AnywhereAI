/** Automatically fetch every retained historical event without a user pagination control. */
import type { HubClient } from './client'
import { ApiError } from './client'
import type { SessionEvent } from './protocol'
import { loadProtocol } from './protocol'
export async function fullHistory(client: Pick<HubClient,'get'>, id:string, before:number|null, hasMore:boolean, signal?:AbortSignal):Promise<SessionEvent[]> {
  const pages:SessionEvent[][]=[]
  const protocol=await loadProtocol()
  while(hasMore){
    if(before===null)throw new ApiError('E_VALIDATION','history cursor is missing')
    const raw=await client.get<unknown>(`/api/v1/sessions/${encodeURIComponent(id)}/history`,{query:{beforeOrderSeq:before,limit:500},...(signal?{signal}:{})})
    const parsed=protocol.HistoryResponseSchema.safeParse(raw)
    if(!parsed.success)throw new ApiError('E_VALIDATION','history response is invalid')
    const page=parsed.data
    if(page.sessionId!==id||page.events.some(e=>e.sessionId!==id||e.seq>=before!))throw new ApiError('E_VALIDATION','history response belongs to another cursor')
    if(page.events.length===0||page.hasMore&&(page.nextBeforeOrderSeq===null||page.nextBeforeOrderSeq>=before))throw new ApiError('E_VALIDATION','history cursor did not advance')
    pages.push(page.events);hasMore=page.hasMore;before=page.nextBeforeOrderSeq
  }
  const unique=new Map<number,SessionEvent>();for(const events of pages)for(const e of events)unique.set(e.seq,e)
  return [...unique.values()].sort((a,b)=>a.seq-b.seq)
}
