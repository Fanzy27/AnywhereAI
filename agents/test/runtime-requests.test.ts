import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import { pendingFromState, questionAnswer } from '../runtime/requests.mjs'
// @ts-expect-error production runtime is plain ESM
import { providerConfig } from '../runtime/provider.mjs'
import { EVENT_BODY_SCHEMAS } from '@anywhereai/protocol'
const state={questions:{native1:{id:'q1',callId:'c1',question:'Choose',options:[{label:'One',description:'First'},{label:'Two'}],multiSelect:true,allowCustom:true}},work:{approvals:[{id:'ap1',sessionId:'native1',answerable:true,tool:'bash',reason:'execute',detail:{code:'echo test'}}]}}
test('real DS-Bot state question and approval retain native options, persistent multi and permission detail',()=>{
  const rows=pendingFromState(state)
  assert.equal(rows.length,2)
  assert.equal(rows[0].body.persistent,true)
  assert.equal(rows[0].body.questions[0].options[0].hint,'First')
  assert.equal(rows[0].body.questions[0].multi,true)
  assert.match(rows[1].body.detail,/echo test/)
  for(const r of rows)assert.ok(EVENT_BODY_SCHEMAS.some(s=>s.safeParse(r.body).success),JSON.stringify(r.body))
})
test('question answer maps JSON multiselect to native labels and custom; unauthorized custom fails',()=>{
  const r=pendingFromState(state)[0]
  assert.deepEqual(questionAnswer(r,{answers:{q1:'["One","Two","Custom"]'}}),{selected:['One','Two'],custom:'Custom'})
  assert.throws(()=>questionAnswer({...r,native:{...r.native,allowCustom:false}},{answers:{q1:'["Custom"]'}}),/INVALID_OPTION/)
})
test('provider config follows user protocol and endpoint, keys remain environment references',()=>{
  const p=providerConfig({AA_MODEL_PROVIDER:'custom',AA_MODEL_ID:'model-test',AA_MODEL_PROTOCOL:'anthropic-messages',AA_MODEL_BASE_URL:'https://example.invalid/v1',AA_MODEL_API_KEY:'secret-not-in-profile'})
  assert.equal(p.provider,'anywhere-user')
  assert.equal(p.plugin.config.providers['anywhere-user'].api,'anthropic-messages')
  assert.doesNotMatch(JSON.stringify(p),/secret-not-in-profile/)
  assert.throws(()=>providerConfig({AA_MODEL_PROVIDER:'custom',AA_MODEL_BASE_URL:'file:///tmp/a'}))
})
