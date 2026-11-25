import {test} from 'node:test'
import assert from 'node:assert/strict'
import {apply} from '../src/plugin.ts'
import type {DshCtx} from '../src/dsh-adapter.ts'
test('ordinary DSH without Chief token still registers native observers',async()=>{
 const handlers=new Map<string,Function>();const got:string[]=[]
 const ctx={on(name:string,fn:Function){handlers.set(name,fn);return()=>{}},logger:{info(){}},get(){},effect(){}} as unknown as DshCtx
 await apply(ctx,{hubUrl:'',token:'',onSessionEvent:id=>got.push(id),onAssistantStream:id=>got.push(id)})
 handlers.get('session/event')?.({id:'ordinary'},{type:'turn/start',data:{}})
 handlers.get('agent/assistant-stream')?.({agent:{id:'ordinary'},frame:{type:'start'}})
 assert.deepEqual(got,['ordinary','ordinary'])
})
