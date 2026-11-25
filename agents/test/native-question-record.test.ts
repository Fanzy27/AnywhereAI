import {test} from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error runtime plain ESM
import {DshProjector} from '../runtime/projector.mjs'
import {sealEvent,SessionEventDraftSchema} from '@anywhereai/protocol'
import {toAgentEvents} from '@anywhereai/protocol/web'
test('native question answer persists as control record and web projection never duplicates pending or human input',()=>{
 const input=JSON.stringify({kind:'answer_to_pending_question',tool:'ask_user',callId:'native-call',questions:[{id:'q',question:'Choose?',options:[{label:'First'}],multiSelect:false}],answers:[{id:'q',selected:['First']}]})
 const drafts:Array<Record<string,unknown>>=[],p=new DshProjector((e:Record<string,unknown>)=>drafts.push(e))
 p.event({type:'user/message',seq:1,data:{id:'answer-record',source:{kind:'user-question-reply'},content:[{type:'text',text:input}]}})
 assert.equal(drafts.length,1);assert.equal(drafts[0]?.kind,'user_message');assert.equal(p.running,false)
 const projected=toAgentEvents(drafts.map((d,i)=>sealEvent(SessionEventDraftSchema.parse({...d,sessionId:'session',agentPath:[],receivedAt:1}),i+1)))
 assert.equal(projected.filter(e=>e.t==='user').length,0);assert.equal(projected.filter(e=>e.t==='question.request').length,1);assert.ok(projected.some(e=>e.t==='question.resolve'&&e.answers.q==='First'))
})
