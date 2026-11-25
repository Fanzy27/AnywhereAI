import { test } from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {createClaudeAdapter} from '../src/adapters/claude.ts'
import {claudeQuestionInput} from '../src/adapters/claude-questions.ts'
import type {SessionEventDraft} from '@anywhereai/protocol'
import {waitFor} from './helpers/fake-hub.ts'
test('Claude native AskUserQuestion answers through real stdio and sends selected labels',async()=>{
 const root=mkdtempSync(join(tmpdir(),'aa-cc-question-')),adapter=createClaudeAdapter({command:process.execPath,args:[fileURLToPath(new URL('./fake/fake-claude.mjs',import.meta.url))],env:{HOME:root,CLAUDE_CONFIG_DIR:root}})
 const events:SessionEventDraft[]=[]
 try{
  const session=await adapter.open({sessionId:'cc-question-session',cwd:root});session.onEvent(e=>events.push(e));await session.prompt('question-input','NEEDQUESTION')
  await waitFor(()=>events.some(e=>e.kind==='app_request'))
  const q=events.find(e=>e.kind==='app_request')!;assert.equal(q.kind,'app_request');if(q.kind!=='app_request')throw new Error('request');assert.equal(q.requestKind,'question');assert.equal(q.questions?.[0]?.multi,true)
  await assert.rejects(session.answer(q.requestId,{answers:{invalid:'x'}}));assert.equal(session.pendingRequests(),1)
  assert.equal(await session.answer(q.requestId,{answers:{q0:'["o0","o1"]'}}),true)
  await waitFor(()=>events.some(e=>e.kind==='turn_ended'));assert.ok(events.some(e=>e.kind==='text_delta'&&e.text==='Selected: Alpha, Beta'))
  assert.equal(await session.answer(q.requestId,{answers:{q0:'o0'}}),false)
 }finally{await adapter.dispose();rmSync(root,{recursive:true,force:true})}
})
test('Claude native question mapping preserves free text and requires every question',()=>{
 const raw={questions:[{question:'Question?',options:[{label:'Alpha'}],multiSelect:false}]}
 assert.deepEqual(claudeQuestionInput(raw,{q0:'o0'}).answers,{'Question?':'Alpha'});assert.deepEqual(claudeQuestionInput(raw,{q0:'custom'}).answers,{'Question?':'custom'});assert.throws(()=>claudeQuestionInput(raw,{}))
})
