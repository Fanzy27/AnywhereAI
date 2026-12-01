// Own bridge over DSH 0.2.2-rc.1 native user-question/approval waterfalls.
// Upstream request and outcome contracts are dependencies, no upstream patch.
import { randomUUID } from 'node:crypto'

export function nativeQuestionAnswer(questions, input) {
  let supplied=input?.answers
  if ((!supplied || typeof supplied !== 'object') && typeof input?.optionId==='string' && questions.length===1) supplied={[questions[0].id]:input.optionId}
  if (!supplied || typeof supplied !== 'object') throw new Error('E_DSH_EMPTY_ANSWER')
  if (Object.keys(supplied).some(id=>!questions.some(q=>q.id===id))) throw new Error('E_DSH_INVALID_OPTION')
  return {answers:questions.map(q=>{
    const raw=supplied[q.id]
    if (typeof raw!=='string') throw new Error('E_DSH_EMPTY_ANSWER')
    let values=[raw]
    try {const parsed=JSON.parse(raw);if(Array.isArray(parsed)&&parsed.every(v=>typeof v==='string'))values=parsed} catch {}
    values=[...new Set(values.filter(v=>v.trim()))]
    const known=new Set((q.options??[]).map(o=>o.label))
    const selected=values.filter(v=>known.has(v)), custom=values.filter(v=>!known.has(v)).join('\n')
    if (!q.multiSelect&&values.length>1) throw new Error('E_DSH_INVALID_OPTION')
    if (custom&&q.intent?.kind==='approval') throw new Error('E_DSH_INVALID_OPTION')
    return {id:q.id,selected,...(custom?{custom}:{})}
  })}
}

export class NativeRequests {
  constructor({emit,owns}) {this.emit=emit;this.owns=owns;this.pending=new Map()}
  snapshot() {return [...this.pending.values()].map(({sessionId,requestId,body})=>({sessionId,requestId,body}))}
  question(request,next) {
    if(!request.agent||!this.owns(request.agent.id))return next()
    const requestId=request.wait?.callId??randomUUID()
    const body={kind:'app_request',requestId,type:'dsh/ask_user_question',requestKind:'question',persistent:false,...(request.wait?.callId?{callId:request.wait.callId}:{}),action:request.questions[0]?.question??'User input required',questions:request.questions.map(q=>({id:q.id,text:q.question,...(q.header?{header:q.header}:{}),...(q.detail?{detail:q.detail}:{}),...(q.intent?{intent:q.intent}:{}),options:(q.options??[]).map(o=>({id:o.label,label:o.label,...(o.description?{hint:o.description}:{})})),multi:q.multiSelect===true,allowOther:q.intent?.kind!=='approval'}))}
    return this.hold(request,body,input=>nativeQuestionAnswer(request.questions,input))
  }
  approval(request,next) {
    if(!this.owns(request.agent.id))return next()
    const body={kind:'app_request',requestId:randomUUID(),type:'dsh/approval',requestKind:'approval',action:request.toolName,...(request.callId?{callId:request.callId}:{}),...(request.reason?{detail:request.reason}:{}),options:[{id:'allow',kind:'allow_once',name:'Allow once'},{id:'reject',kind:'deny',name:'Reject'}],optionsSource:'native'}
    return this.hold(request,body,input=>{
      if(input?.decision==='deny')return 'rejected'
      if(input?.decision==='allow_once')return 'allowed-once'
      throw new Error('E_DSH_INVALID_OPTION')
    })
  }
  hold(request,body,decode) {
    return new Promise((resolve,reject)=>{
      const sessionId=request.agent.id,requestId=body.requestId
      let settled=false
      const finish=(value,error)=>{if(settled)return;settled=true;request.signal?.removeEventListener('abort',abort);this.pending.delete(requestId);this.emit({type:'request-closed',id:sessionId,requestId});error?reject(error):resolve(value)}
      const abort=()=>finish(body.requestKind==='approval'?'cancelled':undefined,body.requestKind==='question'?Object.assign(new Error('Question cancelled'),{code:'ASK_ABORTED'}):undefined)
      this.pending.set(requestId,{sessionId,requestId,body,answer:input=>{
        if(body.requestKind==='question'&&input?.decision==='deny'&&!input?.answers){
          const reason=typeof input?.message==='string'&&input.message.trim()?input.message.trim():''
          finish(undefined,Object.assign(new Error(reason?`The user declined to answer: ${reason}`:'The user cancelled ask_user_question'),{name:'UserQuestionError',code:'ASK_CANCELLED'}))
          return true
        }
        const value=decode(input);finish(value);return true
      },abort})
      if(request.signal?.aborted){abort();return}
      request.signal?.addEventListener('abort',abort,{once:true})
      this.emit({type:'request-open',id:sessionId,request:body})
    })
  }
  answer(sessionId,requestId,input) {const r=this.pending.get(requestId);return r?.sessionId===sessionId?r.answer(input):false}
  cancelAll() {for(const r of [...this.pending.values()])r.abort()}
}
