/** Removed document MCP tools stay unavailable over the real HTTP transport. */
import{test}from'node:test'
import assert from'node:assert/strict'
import{makeEnv}from'./helpers.ts'
test('MCP lists no document tools and rejects every removed doc_* method',async()=>{
 const env=await makeEnv()
 try{
  const code=await env.auth.createPairingCode({kind:'admin'},{role:'client',agent:true})
  const p=await env.auth.pair({protocolVersions:['1.0'],pairingCode:code.pairingCode,device:{id:'doc-removal',name:'Test Chief',platform:'linux',os:{name:'linux'},app:{name:'test',version:'0'}},client:{kind:'node',version:'0'}},'127.0.0.1')
  const invoke=(method:string,params:Record<string,unknown>)=>env.http('POST','/api/v1/mcp',{token:p.deviceToken,body:{jsonrpc:'2.0',id:1,method,params}})
  const list=await invoke('tools/list',{});assert.equal(list.status,200);assert.ok(list.body.result.tools.length>0);assert.ok(!list.body.result.tools.some((t:{name:string})=>t.name.startsWith('doc_')))
  // The built-in Super Agent maintains documents with native tools; bot-oriented vault_* reads are not exposed to it.
  assert.ok(!list.body.result.tools.some((t:{name:string})=>t.name.startsWith('vault_')), 'Super Agent must not see bot-only vault_* tools')
  const vaultRead=await invoke('tools/call',{name:'vault_read',arguments:{path:'AGENTS.md'}});assert.equal(vaultRead.body.result.isError,true);assert.equal(vaultRead.body.result.structuredContent.code,'E_TOOL_NOT_DECLARED')
  for(const name of ['doc_list','doc_read','doc_search','doc_history','doc_validate','doc_write']){const r=await invoke('tools/call',{name,arguments:{}});assert.equal(r.body.result.isError,true);assert.equal(r.body.result.structuredContent.code,'E_UNSUPPORTED_METHOD')}
 }finally{await env.close()}
})
