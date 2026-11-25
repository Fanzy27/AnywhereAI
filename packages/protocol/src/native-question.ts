/** Exact DS-Bot question reply payload; control data is not human chat text. */
import { z } from 'zod'
const Reply = z.object({
  kind:z.literal('answer_to_pending_question'),tool:z.string(),callId:z.string().min(1),
  questions:z.array(z.object({id:z.string().min(1),question:z.string(),options:z.array(z.object({label:z.string(),description:z.string().optional()})).default([]),multiSelect:z.boolean().default(false),secret:z.boolean().optional(),allowCustom:z.boolean().optional()})).min(1),
  answers:z.array(z.object({id:z.string(),selected:z.array(z.string()),custom:z.string().optional()})),
})
export function nativeQuestionReply(text: string) {
  let value:unknown
  try { value=JSON.parse(text.trim()) } catch { return undefined }
  const parsed=Reply.safeParse(value)
  if(!parsed.success)return undefined
  const reply=parsed.data
  return {requestId:reply.callId,questions:reply.questions.map(q=>({id:q.id,text:q.question,options:q.options.map(o=>({id:o.label,label:o.label,...(o.description?{hint:o.description}:{})})),multi:q.multiSelect,allowOther:q.allowCustom??true,...(q.secret?{secret:true}:{})})),answers:Object.fromEntries(reply.questions.map(q=>{
    const answer=reply.answers.find(a=>a.id===q.id),values=[...(answer?.selected??[]),...(answer?.custom?[answer.custom]:[])]
    return [q.id,q.multiSelect?JSON.stringify(values):values.join('\n')]
  }))}
}
