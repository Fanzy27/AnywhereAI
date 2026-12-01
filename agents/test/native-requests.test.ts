import {test} from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import {NativeRequests,nativeQuestionAnswer} from '../runtime/native-requests.mjs'
test('native question batch preserves real labels, multi answers and skip; invalid fixed approval fails',()=>{
 const questions=[{id:'one',question:'Pick',options:[{label:'Alpha'},{label:'Beta'}],multiSelect:true},{id:'two',question:'Text'}]
 assert.deepEqual(nativeQuestionAnswer(questions,{answers:{one:'["Alpha","Beta","Alpha"]',two:''}}),{answers:[{id:'one',selected:['Alpha','Beta']},{id:'two',selected:[]}]})
 assert.throws(()=>nativeQuestionAnswer([{...questions[0],multiSelect:false}],{answers:{one:'["Alpha","Beta"]'}}))
 assert.throws(()=>nativeQuestionAnswer([{id:'fixed',question:'Allow',options:[{label:'Allow'}],intent:{kind:'approval'}}],{answers:{fixed:'arbitrary'}}))
 // HTTP API callers may send only `optionId` for a single question; map it to the native answers map.
 assert.deepEqual(nativeQuestionAnswer([{id:'one',question:'Pick',options:[{label:'Alpha'},{label:'Beta'}]}],{optionId:'Beta'}),{answers:[{id:'one',selected:['Beta']}]})
})
test('native blocking question snapshot and one answer bridge to the real waterfall; abort cancels',async()=>{
 const events:any[]=[],requests=new NativeRequests({emit:(e:any)=>events.push(e),owns:(id:string)=>id==='root'})
 const abort=new AbortController()
 const answer=requests.question({agent:{id:'root'},questions:[{id:'q',question:'Pick',options:[{label:'Alpha'}]}],signal:abort.signal},()=>{throw new Error('unexpected delegate')})
 const pending=requests.snapshot();assert.equal(pending.length,1);assert.equal(pending[0].body.questions[0].options[0].id,'Alpha')
 assert.equal(requests.answer('other',pending[0].requestId,{answers:{q:'Alpha'}}),false)
 assert.equal(requests.answer('root',pending[0].requestId,{answers:{q:'Alpha'}}),true)
 assert.deepEqual(await answer,{answers:[{id:'q',selected:['Alpha']}]})
 assert.equal(requests.answer('root',pending[0].requestId,{answers:{q:'Alpha'}}),false)
 assert.equal(requests.snapshot().length,0);assert.equal(events.filter(e=>e.type==='request-closed').length,1)
 const promise=requests.question({agent:{id:'root'},questions:[{id:'abort',question:'Pick'}],signal:abort.signal},()=>{})
 const rejected=assert.rejects(promise,{code:'ASK_ABORTED'});abort.abort();await rejected;assert.equal(requests.snapshot().length,0)
})
test('native question decline rejects with UserQuestionError ASK_CANCELLED and closes the pending card',async()=>{
 const events:any[]=[],requests=new NativeRequests({emit:(e:any)=>events.push(e),owns:(id:string)=>id==='root'})
 const promise=requests.question({agent:{id:'root'},questions:[{id:'q',question:'Pick',options:[{label:'Alpha'}]}]},()=>{throw new Error('unexpected delegate')})
 const pending=requests.snapshot();assert.equal(pending.length,1)
 const rejected=assert.rejects(promise,{name:'UserQuestionError',code:'ASK_CANCELLED'})
 assert.equal(requests.answer('root',pending[0].requestId,{decision:'deny'}),true)
 await rejected
 assert.equal(requests.snapshot().length,0)
 assert.equal(events.filter(e=>e.type==='request-closed').length,1)
})
test('native approval only grants the advertised once outcome, rejects always, aborts safely',async()=>{
 const requests=new NativeRequests({emit:()=>{},owns:()=>true}),abort=new AbortController()
 const granted=requests.approval({agent:{id:'root'},toolName:'write',signal:abort.signal},()=>{})
 const id=requests.snapshot()[0].requestId
 assert.throws(()=>requests.answer('root',id,{decision:'allow_always'}));assert.equal(requests.snapshot().length,1)
 assert.equal(requests.answer('root',id,{decision:'allow_once'}),true);assert.equal(await granted,'allowed-once')
 const cancelled=requests.approval({agent:{id:'root'},toolName:'write',signal:abort.signal},()=>{})
 abort.abort();assert.equal(await cancelled,'cancelled')
})
