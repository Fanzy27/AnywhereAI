import {test} from 'node:test'
import assert from 'node:assert/strict'
import {nativeQuestionReply} from '../src/native-question.ts'
import {createAgentEventProjector,toAgentEvents} from '../src/web-bridge.ts'
import {SessionEventSchema} from '../src/events.ts'
const payload={kind:'answer_to_pending_question',tool:'ask_user',callId:'call-native',questions:[{id:'q',question:'文档库要怎么处理？',options:[{label:'创建 Vault 目录',description:'Create the configured shared vault'},{label:'先不管文档'}],multiSelect:false}],answers:[{id:'q',selected:['创建 Vault 目录']}]}
const event=(seq:number,body:object)=>SessionEventSchema.parse({sessionId:'session',seq,agentPath:[],receivedAt:seq,...body})
test('persisted DS-Bot question control text renders authored question and selection, no raw user JSON',()=>{
 const events=[event(1,{kind:'user_message',input:JSON.stringify(payload),evidence:'conversation'})],projected=toAgentEvents(events)
 assert.equal(projected.filter(e=>e.t==='user').length,0)
 const q=projected.find(e=>e.t==='question.request');assert.equal(q?.t,'question.request');if(q?.t==='question.request')assert.equal(q.questions[0]?.text,payload.questions[0]!.question)
 const answer=projected.find(e=>e.t==='question.resolve');assert.ok(answer?.t==='question.resolve'&&answer.answers.q==='创建 Vault 目录')
 assert.ok(!projected.some(e=>e.t==='turn.start'))
})
test('existing pending native call resolves the original card once and restores idle state',()=>{
 const events=[event(1,{kind:'app_request',requestId:'real-request',callId:'call-native',type:'dsh/ask_user',requestKind:'question',questions:nativeQuestionReply(JSON.stringify(payload))!.questions,persistent:true}),event(2,{kind:'user_message',input:JSON.stringify(payload),evidence:'conversation'})]
 const p=createAgentEventProjector(),actual=events.flatMap(e=>p.push(e));assert.deepEqual(actual,toAgentEvents(events));assert.equal(actual.filter(e=>e.t==='question.request').length,1)
 assert.ok(actual.some(e=>e.t==='question.resolve'&&e.requestId==='real-request'));const last=actual.at(-1);assert.ok(last?.t==='state'&&last.state==='idle')
})
test('multi answers retain wire arrays; non-control JSON remains ordinary chat',()=>{
 const reply=nativeQuestionReply(JSON.stringify({...payload,questions:[{...payload.questions[0],multiSelect:true}],answers:[{id:'q',selected:['创建 Vault 目录','先不管文档']}]}))!
 assert.deepEqual(JSON.parse(reply.answers.q!),['创建 Vault 目录','先不管文档'])
 assert.ok(toAgentEvents([event(1,{kind:'user_message',input:'{"kind":"ordinary","text":"hello"}',evidence:'conversation'})]).some(e=>e.t==='user'))
})
test('replayed control receipt shares one card and preserves secret presentation policy',()=>{
 const input=JSON.stringify({...payload,questions:[{...payload.questions[0],secret:true,allowCustom:false}]})
 const out=toAgentEvents([event(1,{kind:'user_message',input,evidence:'conversation'}),event(2,{kind:'user_message',input,evidence:'conversation'})])
 assert.equal(out.filter(e=>e.t==='question.request').length,1)
 const request=out.find(e=>e.t==='question.request');assert.ok(request?.t==='question.request'&&request.questions[0]?.secret===true&&request.questions[0]?.allowOther===false)
})
