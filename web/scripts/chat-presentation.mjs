/** Native DSH presentation regression checks. Bundles real UI in memory; uses an isolated browser profile.
 * Run pure checks: node scripts/chat-presentation.mjs
 * Include browser checks: AA_UI_BROWSER_TOOLS=<directory with playwright-core> node scripts/chat-presentation.mjs
 * AA_UI_CHROME can select an installed Chromium executable. No packages/files are installed in the repo.
 */
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const started = performance.now(), checks = []
const check = async (name, fn) => { await fn(); checks.push(name); console.log('PASS', name) }
const root = new URL('../', import.meta.url).pathname
const loaded = await build({ entryPoints: [join(root, 'src/features/chat/questionPresentation.ts')], bundle: true, format: 'esm', platform: 'node', write: false })
const { answerLabel, isQuestionTool, questionToolDetails, recommendedOption } = await import('data:text/javascript;base64,' + Buffer.from(loaded.outputFiles[0].text).toString('base64'))
await check('multi-select answers render labels, never the wire JSON array', () => {
  const q = { multi:true, options:[{ id:'a', label:'Alpha' }, { id:'b', label:'Beta' }] }
  assert.equal(answerLabel(q, '["a","b"]'), 'Alpha · Beta')
  assert.equal(answerLabel(q, '["free","a"]'), 'free · Alpha')
  assert.equal(answerLabel({ ...q, secret:true }, '["secret"]'), '••••••')
  assert.equal(answerLabel({ ...q, multi:false }, 'a'), 'Alpha')
})
await check('native question tools expose authored question/option copy only', () => {
  for (const name of ['ask_user_question', 'AskUserQuestion', 'item/tool/requestUserInput', 'user_questions']) assert.ok(isQuestionTool(name))
  assert.equal(isQuestionTool('read_file'), false)
  assert.deepEqual(questionToolDetails(JSON.stringify({ questions:[{ question:'Pick one', options:[{label:'One',id:'private-id'}] }], control_request:'secret-control' })), [{ text:'Pick one', options:['One'] }])
  assert.deepEqual(questionToolDetails({ questions:[null,4,{}] }), [])
  assert.deepEqual(recommendedOption('One (Recommended)'), { label:'One', recommended:true })
})
if (process.env.AA_UI_BROWSER_TOOLS) {
  const require = createRequire(join(process.env.AA_UI_BROWSER_TOOLS, 'package.json'))
  const { chromium } = require('playwright-core')
  const dictionaries = Object.assign({}, ...(await Promise.all(['chat','common','live'].map(async (name) => {
    const out = await build({ entryPoints:[join(root, `src/i18n/en/${name}.ts`)], bundle:true, format:'esm', write:false })
    return (await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))).default
  }))))
  const out = await build({
    stdin: { resolveDir:root, loader:'tsx', contents:`
      import React, { useState } from 'react'; import { createRoot } from 'react-dom/client';
      import { QuestionDock, ApprovalDock } from './src/features/chat/docks';
      import { Transcript } from './src/features/chat/Transcript';
      import { foldEvents } from './src/lib/agentEvents';
      import './src/styles/tokens.css'; import './src/styles/base.css'; import './src/pages/chat/chat.css';
      const q={ k:'question',id:'q-native',questions:[{id:'multi',text:'Pick colors',multi:true,allowOther:false,options:[{id:'red',label:'Red (Recommended)'},{id:'blue',label:'Blue'}]},{id:'single',text:'Choose next step',options:[{id:'go',label:'Continue'}]}],at:1,turn:1 };
      const ap={k:'approval',id:'ap-native',action:'printf hello',options:[{id:'yes',kind:'allow_once',name:'Allow once'},{id:'no',kind:'deny',name:'Deny'}],state:'pending',at:1,turn:1};
      window.answers=[];window.decisions=[];
      const nodes=[{k:'user',id:'user-native',text:'Inspect this project',from:'you',at:1},{...q,answers:{multi:'["red","blue"]',single:'go'}},{k:'tool',id:'tool-question',name:'ask_user_question',kind:'other',title:'{"control":"private-control"}',input:{questions:[{question:'Authored question',options:[{label:'Readable choice',id:'hidden-control-id'}]}],control:'private-control'},status:'done',at:1,turn:1}];
      const chiefTurn=foldEvents([{t:'turn.start',turn:1,at:1000},{t:'user',id:'chief-msg',text:'请测试一下你的问答工具，问我一个问题。',from:'chief',origin:{kind:'automation',source:'chief'},at:1100},{t:'assistant',id:'chief-reply',text:'已完成。',streaming:false,at:1200},{t:'turn.end',turn:1,reason:'done',at:1300}]);
      const hubTurn=foldEvents([{t:'turn.start',turn:1,at:1000},{t:'user',id:'hub-inject',text:'[Anywhere hub event]\\n- turn_done: sessionId=ses_A deviceId=dev_1 · Delivery chief-asktest completed (done) · 连通性测试完成\\nCheck with agent_digest / agent_list if you need more, then decide what to do. If nothing needs action, say so briefly.',from:'you',origin:{kind:'automation',source:'chief-events'},at:1100},{t:'assistant',id:'hub-answer',text:'没有需要处理的事。',streaming:false,at:1200},{t:'turn.end',turn:1,reason:'done',at:1300}]);
      const hubSessions=[{id:'ses_A',agentId:'d1:chief',title:'文档整理',state:'idle',startedBy:'you',writes:false,lastAt:new Date(1300).toISOString()}];
      const runningTurn=foldEvents([{t:'user',id:'user-run',text:'检查文件工具',at:1000},{t:'turn.start',turn:1,at:1100},{t:'text.delta',id:'mid',text:'我会先建一个临时文件，读取内容，再修改并验证。',at:1200},{t:'text.end',id:'mid',at:1300},{t:'tool.start',callId:'mk',name:'write',kind:'edit',input:{path:'/tmp/probe.txt'},at:1400},{t:'usage',used:42,at:1500}]);
      const dupTurn=foldEvents([{t:'user',id:'user-dup',text:'同 id',at:1000},{t:'turn.start',turn:1,at:1100},{t:'thought.delta',id:'same-native-id',text:'thinking',at:1200},{t:'text.delta',id:'same-native-id',text:'final answer',at:1300},{t:'text.end',id:'same-native-id',at:1400},{t:'turn.end',turn:1,reason:'done',at:1500}]);
      const turn=foldEvents([{t:'user',id:'user-dsh',text:'你好',at:1000},{t:'turn.start',turn:1,at:1100},{t:'info',model:'should-not-display-model',at:1200},{t:'thought.delta',id:'think',text:'Native analysis details',at:1300},{t:'text.delta',id:'step',text:'我先检查一下当前环境里是否安装了这些 CLI 工具。',at:1400},{t:'tool.start',callId:'shell',name:'exec',kind:'run',input:{command:'pwd'},at:1500},{t:'tool.update',callId:'shell',status:'done',at:1600},{t:'tool.start',callId:'edit',name:'write',kind:'edit',input:{path:'local.txt'},at:1700},{t:'tool.update',callId:'edit',status:'done',at:1800},{t:'text.delta',id:'tail',text:'你好！\\n\\n'+Array.from({length:30},(_,i)=>'Paragraph '+i+' '+ 'Long content '.repeat(10)).join('\\n\\n')+'\\n\\nEND_OF_FULL_REPLY',at:1900},{t:'usage',used:150,at:2000},{t:'turn.end',turn:0,reason:'done',at:235100}]);
      const semTurn=foldEvents([{t:'user',id:'u-sem',text:'语义',at:1000},{t:'turn.start',turn:1,at:1100},
        {t:'tool.start',callId:'s1',name:'Bash',kind:'other',input:{command:'cd /repo && npm test'},at:1200},{t:'tool.update',callId:'s1',status:'done',output:'ok',exitCode:0,at:1250},
        {t:'tool.start',callId:'s2',name:'Edit',kind:'other',input:{file_path:'/repo/a.ts',old_string:'const a = 1',new_string:'const a = 2'},at:1300},{t:'tool.update',callId:'s2',status:'done',at:1350},
        {t:'text.delta',id:'sm1',text:'中间说明',at:1360},{t:'text.end',id:'sm1',at:1361},
        {t:'tool.start',callId:'s3',name:'TodoWrite',kind:'other',input:{todos:[{content:'写测试',status:'completed'},{content:'跑构建',status:'in_progress'}]},at:1400},{t:'tool.update',callId:'s3',status:'done',at:1450},
        {t:'tool.start',callId:'s4',name:'mcp__github__create_issue',kind:'other',input:{title:'bug'},at:1500},{t:'tool.update',callId:'s4',status:'done',at:1550},
        {t:'text.delta',id:'smf',text:'SEM_DONE',at:1600},{t:'turn.end',turn:1,reason:'done',at:2000}]);
      const subTurn=foldEvents([{t:'user',id:'u-sub',text:'测试子智能体',at:1000},{t:'turn.start',turn:1,at:1100},
        {t:'tool.start',callId:'spawn:c1',name:'subagent.spawn',kind:'other',title:'启动子智能体',input:{child:'c1'},at:1200},
        {t:'task.start',taskId:'c1',taskType:'agent',childSessionId:'c1',background:true,toolCallId:'spawn:c1',description:'往返检查',at:1210,agentPath:['c1']},
        {t:'tool.start',callId:'w1',name:'collab.wait',kind:'other',input:{tool:'wait',receivers:['c1']},at:1300},
        {t:'tool.start',callId:'ct',name:'Bash',kind:'run',input:{command:'echo ok'},at:1320,agentPath:['c1']},{t:'tool.update',callId:'ct',status:'done',output:'ok',exitCode:0,at:1330,agentPath:['c1']},
        {t:'tool.update',callId:'w1',status:'done',output:JSON.stringify({c1:{status:'completed',completed:'往返成功'}}),at:1400},
        {t:'task.end',taskId:'c1',status:'completed',summary:'往返成功',at:1410,agentPath:['c1']},
        {t:'tool.update',callId:'spawn:c1',status:'done',at:1420},
        {t:'text.delta',id:'sf',text:'SUB_DONE',at:1500},{t:'turn.end',turn:1,reason:'done',at:2000}]);
      const waitAnyTurn=foldEvents([{t:'user',id:'u-w',text:'x',at:1000},{t:'turn.start',turn:1,at:1100},{t:'tool.start',callId:'w0',name:'collab.wait',kind:'other',input:{tool:'wait',receivers:[]},at:1200}]);
      const wfEv=[{t:'user',id:'u-wf',text:'并行',at:1000},{t:'turn.start',turn:1,at:1100}];
      for(const [i,nm] of [['a','审查'],['b','测试']].entries()){const id=nm[0],k=i*10;wfEv.push(
        {t:'tool.start',callId:'spawn:'+id,name:'subagent.spawn',kind:'other',title:'启动子智能体',input:{child:id},at:1200+k},
        {t:'task.start',taskId:id,taskType:'agent',childSessionId:id,background:true,toolCallId:'spawn:'+id,description:nm[1],model:'gpt-mini',effort:'low',cwd:'/work/repo',at:1210+k,agentPath:[id]},
        {t:'tool.start',callId:'t'+id,name:'Bash',kind:'run',input:{command:'echo '+id},at:1220+k,agentPath:[id]},{t:'tool.update',callId:'t'+id,status:'done',output:id,exitCode:0,at:1230+k,agentPath:[id]})}
      wfEv.push({t:'task.end',taskId:'a',status:'completed',summary:'审查完成：无问题',at:1300,agentPath:['a']},{t:'tool.update',callId:'spawn:a',status:'done',at:1301},{t:'task.end',taskId:'b',status:'failed',summary:'测试失败',at:1310,agentPath:['b']},{t:'tool.update',callId:'spawn:b',status:'failed',at:1311},{t:'text.delta',id:'wf',text:'WF_DONE',at:1400},{t:'turn.end',turn:1,reason:'done',at:2000});
      const wfTurn=foldEvents(wfEv);
      const emptyWaitTurn=foldEvents([{t:'user',id:'u-e',text:'x',at:1000},{t:'turn.start',turn:1,at:1100},{t:'tool.start',callId:'e1',name:'collab.wait',kind:'other',input:{tool:'wait',receivers:[]},at:1200},{t:'tool.update',callId:'e1',status:'done',output:'{}',at:1300},{t:'text.delta',id:'ef',text:'EW_DONE',at:1400},{t:'turn.end',turn:1,reason:'done',at:2000}]);
      // Real codex transcript shape (recorded 2026-11-26): a wait whose output is the child's plain-text answer, no JSON map.
      const txtWait=foldEvents([{t:'user',id:'u-tw',text:'x',at:1000},{t:'turn.start',turn:1,at:1100},
        {t:'tool.start',callId:'spawn:k9',name:'subagent.spawn',kind:'other',title:'启动子智能体',input:{child:'k9'},at:1200},
        {t:'task.start',taskId:'k9',taskType:'agent',childSessionId:'k9',background:true,toolCallId:'spawn:k9',description:'/root/pwd_only',model:'gpt-6-luna',effort:'medium',cwd:'/work',at:1210,agentPath:['k9']},
        {t:'tool.start',callId:'w9',name:'collab.wait',kind:'other',input:{tool:'wait',receivers:['k9']},at:1300},
        {t:'tool.update',callId:'w9',status:'done',output:'子智能体工具测试通过。它确认当前工作目录是 /work。',at:1400},
        {t:'task.end',taskId:'k9',status:'completed',at:1410,agentPath:['k9']},{t:'tool.update',callId:'spawn:k9',status:'done',at:1420},
        {t:'text.delta',id:'tf',text:'TW_DONE',at:1500},{t:'turn.end',turn:1,reason:'done',at:2000}]);
      const botNoticeTurn={...turn,nodes:[...turn.nodes,{k:'notice',id:'bot-notice',tone:'error',text:'E_DSH_VAULT_SYNC',at:235200}]};
      function App(){const [ui,setUi]=useState({busy:false});window.setUi=setUi;return <div className="page chat" style={{height:'900px'}}><div className="chat-conv" style={{height:'900px',flex:'none'}}><Transcript nodes={nodes} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/><QuestionDock node={q} ui={ui} onAnswer={(labels,ids)=>window.answers.push({labels,ids})}/><ApprovalDock node={ap} ui={ui} onDecide={(decision,id)=>window.decisions.push({decision,id})}/></div><div id="dup-fixture" className="chat-conv" style={{height:'400px',flex:'none'}}><Transcript nodes={dupTurn.nodes} turns={dupTurn.turns} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="chief-fixture" className="chat-conv" style={{height:'360px',flex:'none'}}><Transcript nodes={chiefTurn.nodes} turns={chiefTurn.turns} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="hub-fixture" className="chat-conv" style={{height:'420px',flex:'none'}}><Transcript nodes={hubTurn.nodes} turns={hubTurn.turns} sessions={hubSessions} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="running-fixture" className="chat-conv" style={{height:'500px',flex:'none'}}><Transcript nodes={runningTurn.nodes} turns={runningTurn.turns} running={true} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="turn-fixture" className="chat-conv" style={{height:'1100px',flex:'none'}}><Transcript nodes={turn.nodes} turns={turn.turns} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="sem-fixture" className="chat-conv" style={{height:'900px',flex:'none'}}><Transcript nodes={semTurn.nodes} turns={semTurn.turns} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="sub-fixture" className="chat-conv" style={{height:'700px',flex:'none'}}><Transcript nodes={subTurn.nodes} turns={subTurn.turns} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="waitany-fixture" className="chat-conv" style={{height:'300px',flex:'none'}}><Transcript nodes={waitAnyTurn.nodes} turns={waitAnyTurn.turns} running={true} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="wf-fixture" className="chat-conv" style={{height:'800px',flex:'none'}}><Transcript nodes={wfTurn.nodes} turns={wfTurn.turns} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="ew-fixture" className="chat-conv" style={{height:'300px',flex:'none'}}><Transcript nodes={emptyWaitTurn.nodes} turns={emptyWaitTurn.turns} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="tw-fixture" className="chat-conv" style={{height:'600px',flex:'none'}}><Transcript nodes={txtWait.nodes} turns={txtWait.turns} running={false} chiefSession={false} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} loading={null}/></div><div id="bot-fixture" className="chat-conv" style={{height:'1100px',flex:'none'}}><Transcript nodes={botNoticeTurn.nodes} turns={turn.turns} running={false} chiefSession={true} canResult={false} onResult={()=>{}} onForkMessage={()=>{}} onReplyMessage={(m)=>{window.botReply=m.text}} go={()=>{}} empty={null} loading={null}/></div></div>}
      createRoot(document.getElementById('root')).render(<App/>);
    `}, bundle:true, format:'esm', platform:'browser', write:false, outfile:'ui.js', logLevel:'silent', define:{'import.meta.env':'{}'}, jsx:'automatic', loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'},
    plugins:[{ name:'test-presentation-context',setup(build){
      build.onLoad({filter:/\/lib\/store\.tsx$/},()=>({contents:`export const useStore=()=>({agents:[],devices:[],sessions:[],inbox:[],lang:'en',toast:()=>{}})`,loader:'ts'}))
      build.onLoad({filter:/\/lib\/i18n\.tsx$/},()=>({contents:`const dict=${JSON.stringify(dictionaries)};export const translate=(lang,key,params)=>{let s=dict[key]??key;if(params)for(const [k,v] of Object.entries(params))s=s.split('{'+k+'}').join(String(v));return s}; export const useT=()=>((key,params)=>translate('en',key,params));export const useLang=()=>'en';`,loader:'ts'}))
    }}],
  })
  const js=out.outputFiles.find(f=>f.path.endsWith('.js')).text, css=out.outputFiles.find(f=>f.path.endsWith('.css')).text
  const server = createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/ui.js'?'text/javascript':req.url==='/ui.css'?'text/css':'text/html');res.end(req.url==='/ui.js'?js:req.url==='/ui.css'?css:'<!doctype html><link rel="stylesheet" href="/ui.css"><div id="root"></div><script type="module" src="/ui.js"></script>')})
  const profile=await mkdtemp(join(tmpdir(),'aa-ui-presentation-'))
  let browser
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    browser=await chromium.launch({headless:true, executablePath:process.env.AA_UI_CHROME??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', env:{...process.env,HOME:profile}})
    const page=await browser.newPage({viewport:{width:1200,height:1000},deviceScaleFactor:2}), errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    await page.getByRole('heading',{name:'Pick colors'}).waitFor()
    await check('native choices: multi-select, pager, recommended badge and forbidden other',async()=>{
      assert.equal(await page.getByRole('checkbox').count(),2)
      assert.equal(await page.getByPlaceholder('Other…').count(),0)
      await page.getByRole('checkbox',{name:'Red Recommended'}).click()
      await page.getByRole('checkbox',{name:'Blue'}).click()
      await page.getByRole('button',{name:'Next question',exact:true}).last().click()
      await page.getByRole('radio',{name:'Continue',exact:true}).click()
      await page.getByRole('button',{name:'Submit',exact:true}).evaluate(el=>{el.click();el.click()})
      const answers=await page.evaluate(()=>window.answers)
      assert.equal(answers.length,1);assert.equal(answers[0].ids.multi,'["red","blue"]');assert.equal(answers[0].ids.single,'go')
      assert.equal(await page.getByRole('button',{name:'Submitting…'}).isDisabled(),true)
    })
    await check('resolved answers and question tool transcript contain no control JSON',async()=>{
      await page.getByText('The agent is asking',{exact:true}).first().click()
      await page.locator('.cx-step-body').getByText('Authored question',{exact:true}).waitFor()
      const text=await page.locator('[role=log]').first().innerText()
      assert.ok(text.includes('Red (Recommended) · Blue'));assert.ok(text.includes('Readable choice'))
      for(const value of ['["red","blue"]','private-control','hidden-control-id','"questions"'])assert.ok(!text.includes(value),value)
    })
    await check('approval uses native allow/reject with IME protection and one answer',async()=>{
      const detail=page.locator('[data-approval-scroll]');await detail.focus()
      await detail.evaluate(el=>{el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));el.dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',bubbles:true}))})
      assert.equal(await page.evaluate(()=>window.decisions.length),0)
      await detail.press('Enter');await detail.press('Enter')
      assert.deepEqual(await page.evaluate(()=>window.decisions),[{decision:'allow_once',id:'yes'}])
    })
    await check('DSH colors, bubble and dark theme tokens resolve in the browser',async()=>{
      const bubble=page.locator('.cx-user-bubble').first()
      const light=await bubble.evaluate(el=>({background:getComputedStyle(el).backgroundColor,radius:getComputedStyle(el).borderRadius,padding:getComputedStyle(el).padding}))
      assert.deepEqual(light,{background:'rgb(237, 243, 254)',radius:'20px',padding:'10px 16px'})
      await page.evaluate(()=>document.documentElement.dataset.theme='dark')
      const dark=await bubble.evaluate(el=>getComputedStyle(el).backgroundColor)
      assert.equal(dark,'rgb(44, 44, 46)')
      assert.deepEqual(errors,[])
    })
    await check('DSH whole turn has native duration, process spacing, one footer and full text',async()=>{
      const turn=page.locator('#turn-fixture'),text=await turn.innerText()
      assert.ok(text.includes('Completed, took 3m 54s'));assert.ok(text.includes('Analysis complete'));assert.ok(text.includes('Ran a command and Edited a file'))
      assert.ok(text.includes('END_OF_FULL_REPLY'));assert.ok(!text.includes('should-not-display-model'))
      assert.equal(await turn.locator('.cx-actions').count(),1)
      assert.equal(await turn.locator('.cx-folded').count(),0)
      const computed=await turn.locator('.cx-turn-header').evaluate(el=>({height:getComputedStyle(el).height,border:getComputedStyle(el).borderBottomWidth,margin:getComputedStyle(el.nextElementSibling).marginTop}))
      assert.deepEqual(computed,{height:'33px',border:'1px',margin:'16px'}) // Chromium rounds the upstream .5px border to a device pixel.
      const body=await turn.locator('.chat-text').last().evaluate(el=>({font:getComputedStyle(el).fontSize,line:getComputedStyle(el).lineHeight,whiteSpace:getComputedStyle(el).whiteSpace}))
      assert.deepEqual(body,{font:'14px',line:'24px',whiteSpace:'normal'})
      const flow=await turn.locator('.chat-msgs').evaluate(el=>getComputedStyle(el).gap);assert.equal(flow,'0px')
      const footer=await turn.locator('.cx-actions').evaluate(el=>getComputedStyle(el).marginTop);assert.equal(footer,'16px')
      await turn.locator('.cx-turn-header').click();assert.equal(await turn.getByText('Analysis complete',{exact:true}).count(),0);assert.ok((await turn.innerText()).includes('END_OF_FULL_REPLY'))
      await turn.locator('.cx-turn-header').click();
      await turn.getByText('Analysis complete',{exact:true}).click();assert.ok((await turn.innerText()).includes('Native analysis details'))
      await turn.getByText('Ran a command and Edited a file',{exact:true}).click();assert.ok((await turn.innerText()).includes('Ran a command'))
    })
    await check('running turn shows a "Working ·" header above the process, with no final-answer footer yet',async()=>{
      const f=page.locator('#running-fixture'),text=await f.innerText()
      assert.ok(text.includes('我会先建一个临时文件'),'commentary must still render')
      assert.equal(await f.locator('.cx-turn-header').count(),1,'the running turn owns exactly one header')
      const header=(await f.locator('.cx-turn-header').innerText()).trim()
      assert.ok(/^Working/.test(header),'running header must say Working, got '+header)
      assert.equal(await f.locator('.cx-turn-header[data-turn-running]').count(),1)
      assert.equal(await f.locator('.cx-actions').count(),0,'a running turn has no final-answer footer')
      assert.equal(await f.locator('.cx-turn-time').count(),0)
      assert.equal(await f.locator('.cx-turn-token').count(),0)
    })
    await check('a thought and the assistant text sharing one native id get ONE turn header, not two',async()=>{
      const f=page.locator('#dup-fixture')
      assert.ok((await f.innerText()).includes('final answer'))
      assert.equal(await f.locator('.cx-turn-header').count(),1,'duplicate header regression (thought/text share the native id)')
    })
    await check('hub-event injection renders as a quiet activity row naming the conversation (not a user bubble)',async()=>{
      const f=page.locator('#hub-fixture')
      assert.equal(await f.locator('.cx-hub').count(),1,'the automation message becomes one hub activity row')
      assert.equal(await f.locator('.chat-msg-you').count(),0,'hub injections are not the human\'s own bubble')
      const text=await f.innerText()
      assert.ok(text.includes('Hub event'),'row title: '+text.slice(0,200))
      assert.ok(text.includes('Conversation with 文档整理'),'names the conversation: '+text.slice(0,300))
      assert.ok(!text.includes('Check with agent_digest'),'the model-facing instruction stays collapsed')
      await f.locator('.cx-hub').locator('[data-disclosure-header], .cx-step').first().click({force:true}).catch(()=>{})
      await f.locator('.cx-hub').first().click({force:true}).catch(()=>{})
      const expanded=await f.innerText()
      assert.ok(expanded.includes('Delivery chief-asktest completed (done)'),'payload visible when expanded: '+expanded.slice(0,400))
      assert.ok(expanded.includes('agent_digest'),'hint visible when expanded')
      assert.equal(await f.locator('.cx-hub-open').count(),1,'expanded row links to the conversation')
    })
    await check('a Chief-sent message is a "Chief →" bubble in the agent conversation, not a hub row',async()=>{
      const f=page.locator('#chief-fixture')
      assert.equal(await f.locator('.chat-msg-chief').count(),1,'the Chief message is one bubble')
      assert.equal(await f.locator('.chat-msg-you').count(),0,'it is not the owner\'s own bubble')
      assert.equal(await f.locator('.cx-hub').count(),0,'a conversational message is not an activity row')
      const text=await f.innerText()
      assert.ok(text.includes('Chief →'),'labelled as the Chief: '+text.slice(0,200))
      assert.ok(text.includes('请测试一下你的问答工具'))
    })
    await check('Bot answers are rounded bubbles with the work process auto-folded inside',async()=>{
      const f=page.locator('#bot-fixture')
      assert.equal(await f.locator('.cx-bot-turn').count(),1)
      assert.equal(await f.locator('.chat-msg-bot').count(),1)
      assert.equal(await f.locator('.cx-bot-who').count(),0,'no extra BOT label')
      assert.equal(await f.locator('.cx-bot-turn .cx-turn-header').count(),1,'the fold header is inside the bubble')
      assert.equal(await f.locator('.cx-bot-turn .cx-notice').count(),1,'error notices stay inside the Bot bubble')
      assert.equal(await f.locator('.cx-bot-turn .cx-actions button').count(),2,'Bot messages show reply + copy, never fork')
      assert.equal(await f.locator('.cx-bot-turn .cx-turn-time').count(),0,'Bot message time is not rendered')
      const ac=await f.locator('.cx-bot-turn .cx-actions').evaluate(el=>{const r=el.getBoundingClientRect();return (r.top+r.height/2)})
      const bc=await f.locator('.cx-bot-turn').evaluate(el=>{const r=el.getBoundingClientRect();return (r.top+r.height/2)})
      assert.ok(Math.abs(ac-bc)<2,'right-side icons are vertically centred on the message')
      await f.locator('.cx-bot-turn .cx-actions button[aria-label="Reply"]').click()
      assert.ok(await page.evaluate(()=>window.botReply.includes('END_OF_FULL_REPLY')),'reply captures the message text')
      assert.equal(await f.locator('.cx-group').count(),0,'the completed Bot work process starts folded')
      assert.ok((await f.innerText()).includes('END_OF_FULL_REPLY'),'the final answer stays visible')
      await page.evaluate(()=>{document.documentElement.dataset.theme='light'})
      const bubble=await f.locator('.cx-bot-turn').evaluate(el=>({border:getComputedStyle(el).borderTopWidth,radius:getComputedStyle(el).borderRadius,bg:getComputedStyle(el).backgroundColor}))
      assert.equal(bubble.border,'0px')
      assert.equal(bubble.radius,'20px')
      assert.equal(bubble.bg,'rgb(245, 245, 245)','DSH 变动 neutral-100 bubble')
      const boxes=await f.evaluate((root)=>{const b=root.querySelector('.cx-bot-turn').getBoundingClientRect();const a=root.querySelector('.cx-bot-turn .cx-actions').getBoundingClientRect();return {br:b.right,al:a.left}})
      assert.ok(boxes.al>=boxes.br,'date/copy controls sit to the right of the Bot message')
      const userGap=await f.locator('.chat-msg-you').evaluate(el=>getComputedStyle(el).paddingLeft)
      assert.notEqual(userGap,'0px','long owner messages keep a left gutter')
      await f.locator('.cx-turn-header').first().click()
      assert.ok(await f.locator('.cx-group').count()>0,'the process can be expanded again')
      assert.ok((await f.innerText()).includes('Analysis complete'))
    })
    await check('tool rows are named by what they do: tests, edit with derived diff, plan checklist, MCP server',async()=>{
      const f=page.locator('#sem-fixture')
      let text=await f.innerText();if(process.env.AA_DEBUG)console.log(text)
      // consecutive tools fold into one counted summary; open it to see each row
      const grp=f.locator('.cx-group [data-disclosure-header]').filter({hasText:/commands?|Ran|Edited|Updated/}).first()
      if(await f.getByText('Ran tests',{exact:true}).count()===0)await grp.click()
      const g2=f.locator('.cx-group [data-disclosure-header]').filter({hasText:/Updated the plan/}).first()
      if(await f.getByText('MCP · github',{exact:true}).count()===0)await g2.click()
      text=await f.innerText();if(process.env.AA_DEBUG)console.log(text)
      assert.ok(text.includes('Ran tests'),'npm test is "Ran tests", not "Ran a command"')
      assert.ok(text.includes('npm test')&&!text.includes('cd /repo'),'the shell wrapper/cd prefix is stripped from the headline')
      assert.ok(text.includes('MCP · github'),'MCP row names the server')
      assert.ok(text.includes('1/2'),'todo row shows progress')
      assert.ok(/\+1/.test(text)&&/−1/.test(text),'Edit shows +1 −1 derived from its arguments, although the runtime sent no diff')
    })
    await check('sub-agent: spawn/wait rows name the child and its status, no "unlinked" wait',async()=>{
      const f=page.locator('#sub-fixture')
      let text=await f.innerText();if(process.env.AA_DEBUG)console.log(text)
      assert.ok(!text.includes('未关联')&&!text.includes('none linked'))
      assert.ok(text.includes('Started a sub-agent'),'spawn row')
      assert.ok(text.includes('往返检查'),'child group carries its delegated task name')
      assert.ok(text.includes('Waited for sub-agents'))
      assert.ok(text.includes('1 done'),'wait row summarises child states')
      const w=page.locator('#waitany-fixture');const wt=await w.innerText()
      assert.ok(wt.includes('Waiting for sub-agents')&&!wt.includes('none linked'),'a wait with no receivers is a plain wait')
    })
    await check('parallel sub-agents form one workflow group; the card shows task, model, folder, status and result',async()=>{
      const f=page.locator('#wf-fixture')
      let text=await f.innerText();if(process.env.AA_DEBUG)console.log(text)
      assert.ok(text.includes('Ran 2 sub-agents'),'one workflow group')
      assert.ok(text.includes('1 done')&&text.includes('1 failed'),'status counts')
      if(!(await f.innerText()).includes('gpt-mini'))await f.getByText('Ran 2 sub-agents').click()
      text=await f.innerText();if(process.env.AA_DEBUG)console.log(text)
      assert.ok(text.includes('gpt-mini · low'),'model + effort chip/card')
      await f.locator('.cx-agent-body .cx-agent [data-disclosure-header]').first().click()
      text=await f.innerText()
      assert.ok(text.includes('/work/repo')&&text.includes('审查完成：无问题'),'card shows folder and result')
    })
    await check('an empty-receiver wait with {} output never prints raw JSON or "not linked"',async()=>{
      const t=await page.locator('#ew-fixture').innerText()
      assert.ok(!t.includes('receivers')&&!t.includes('没有关联')&&!t.includes('未关联'))
    })
    await check('a wait row always opens and shows the child answer; /root/x names are humanised',async()=>{
      const f=page.locator('#tw-fixture')
      assert.ok((await f.innerText()).includes('Pwd only'),'"/root/pwd_only" renders as "Pwd only"')
      await f.getByText('Waited for sub-agents',{exact:true}).click()
      const text=await f.innerText();if(process.env.AA_DEBUG)console.log(text)
      assert.ok(text.includes('子智能体工具测试通过'),'the child answer is shown, not "{}"')
      assert.ok(!text.includes('没有关联'),'never the old "not linked" wording')
    })
    if (process.env.AA_UI_SCREENSHOT) {
      await page.evaluate(()=>{document.documentElement.dataset.theme='light';const fixture=document.querySelector('#turn-fixture');fixture.previousElementSibling.style.display='none';fixture.style.height='850px';fixture.querySelector('.chat-scroll').scrollTop=0;fixture.querySelector('.cx-group').querySelector('.cx-thought')?.parentElement.querySelector('[data-disclosure-header]')?.click()})
      await page.screenshot({path:process.env.AA_UI_SCREENSHOT,fullPage:true})
    }
  } finally {await browser?.close();await new Promise(resolve=>server.close(resolve));await rm(profile,{recursive:true,force:true})}
} else console.log('UNVERIFIED browser interaction (set AA_UI_BROWSER_TOOLS to a playwright-core installation)')
console.log(`\n${checks.length} checks passed; runtime ${((performance.now()-started)/1000).toFixed(3)}s`)
