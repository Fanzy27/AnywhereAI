import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'dispatch-prompt-and-order-test')

const loadInlineTsx = async <T = Record<string, unknown>>(contents: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      matchMedia: g.matchMedia,
      navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
  }
  if (!g.document) {
    g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-dispatch-test.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({ contents: 'export class Terminal {}; export class FitAddon {}; export default {}', loader: 'js' }))
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch', 'workbench']
              const block = (lang: 'zh' | 'en', varName: string) =>
                namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
                + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
                + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
                + '\n}'
              src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
              src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
              src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
              return { contents: src, loader: 'tsx' }
            })
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __dpOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __dpOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('parseDispatchPrompt structures [Anywhere 转发任务] envelopes and falls back cleanly for plain markdown', async () => {
  const mod = await loadInlineTsx<{
    runParserChecks: () => {
      exec: ReturnType<typeof import('../src/features/orca-chat/dispatchPromptParser.ts').parseDispatchPrompt>
      mergedSync: ReturnType<typeof import('../src/features/orca-chat/dispatchPromptParser.ts').parseDispatchPrompt>
      implicitSync: ReturnType<typeof import('../src/features/orca-chat/dispatchPromptParser.ts').parseDispatchPrompt>
      readOnlyNoGoal: ReturnType<typeof import('../src/features/orca-chat/dispatchPromptParser.ts').parseDispatchPrompt>
      plainMd: ReturnType<typeof import('../src/features/orca-chat/dispatchPromptParser.ts').parseDispatchPrompt>
      hubSummaryWithIntent: string | undefined
    }
  }>(`
    import { parseDispatchPrompt } from './src/features/orca-chat/dispatchPromptParser.ts'
    import { summarizeRawAutomationText } from './src/features/orca-chat/OrcaMessageRow.tsx'

    export function runParserChecks() {
      const exec = parseDispatchPrompt([
        '[Anywhere 转发任务 · AnywhereAI (prj8zeZjzHur62-bbGd) · intent=execute]',
        '任务内容：核实 AnywhereAI 派单消息在 Bot 对话里的渲染顺序，并改用方案 A 右对齐气泡。',
        '保留现有展开状态记忆与复制能力。',
        '',
        '用户/来源明确给出的验收标准：',
        '- 派单气泡始终显示在思考气泡上方',
        '- 折叠态直接展示任务摘要与意图徽标',
        '',
        '说明：上游仅转发原始任务诉求，具体拆分与执行细节由项目管家自主决定。',
        '',
        '背景线索：用户截图显示「正在思考… 已工作 41 秒」排在了「Anywhere 派单」上方。',
        '',
        '【相关历史探索摘要】',
        '- 曾排查过 OrcaTranscript.tsx 的分组逻辑',
        '',
        '关联任务：tsk_order_42（执行中）',
        '待办与验收提示：完成后在系统待办中勾掉对应子项。',
        '[回执提示] 任务完成后请通过 anywhere 回执工具上报总管。',
      ].join('\\n'))

      const mergedSync = parseDispatchPrompt([
        '[Anywhere 转发任务 · AnywhereAI (prj8zeZjzHur62-bbGd) · intent=sync]',
        '[工单去重增量合并] 已合并到进行中的同名工单，仅同步增量需求。',
        '任务内容：补充深色模式下的对比度检查。',
      ].join('\\n'))

      const implicitSync = parseDispatchPrompt([
        '[Anywhere 转发任务 · DocsBot (prj_docs)]',
        '任务内容：同步最新上线版本号 v0.1.2。',
        '[单向同步 · 无需回复总管]',
      ].join('\\n'))

      const readOnlyNoGoal = parseDispatchPrompt([
        '[Anywhere 转发任务 · ReadOnlyProj (prj_ro) · intent=query]',
        '[权限提示] 当前项目为只读模式，禁止修改仓库文件。',
        '背景线索：只需要排查构建失败原因。',
      ].join('\\n'))

      const plainMd = parseDispatchPrompt([
        '## 核查构建流水线',
        '- 查看最新 CI 日志',
        '- 定位失败测试并汇报',
      ].join('\\n'))

      const hubSummaryWithIntent = summarizeRawAutomationText(
        '[Anywhere 转发任务 · AnywhereAI (prj8zeZjzHur62-bbGd) · intent=execute]\\n任务内容：核实配额状态',
      )

      return { exec, mergedSync, implicitSync, readOnlyNoGoal, plainMd, hubSummaryWithIntent }
    }
  `)

  const out = mod.runParserChecks()

  assert.equal(out.exec.structured, true)
  assert.equal(out.exec.projectName, 'AnywhereAI')
  assert.equal(out.exec.projectId, 'prj8zeZjzHur62-bbGd')
  assert.equal(out.exec.intent, 'execute')
  assert.equal(out.exec.merged, false)
  assert.equal(out.exec.taskId, 'tsk_order_42')
  assert.ok(out.exec.summary.includes('核实 AnywhereAI 派单消息'), `expected goal summary, got: ${out.exec.summary}`)
  assert.ok(!out.exec.summary.includes('[Anywhere 转发任务'), 'summary must never expose raw bracket header')
  assert.ok(out.exec.goal.includes('保留现有展开状态记忆与复制能力。'), 'multi-line goal preserved')
  assert.deepEqual(out.exec.criteria, [
    '派单气泡始终显示在思考气泡上方',
    '折叠态直接展示任务摘要与意图徽标',
  ])
  assert.ok(out.exec.context?.includes('用户截图显示'))
  assert.ok(out.exec.relatedHistory?.includes('OrcaTranscript.tsx'))
  assert.ok(out.exec.protocolNotes.some((p) => p.includes('[Anywhere 转发任务')))
  assert.ok(out.exec.protocolNotes.some((p) => p.includes('[回执提示]')))
  assert.ok(out.exec.protocolNotes.some((p) => p.includes('待办与验收提示')))

  assert.equal(out.mergedSync.structured, true)
  assert.equal(out.mergedSync.intent, 'sync')
  assert.equal(out.mergedSync.merged, true)
  assert.ok(out.mergedSync.mergeNotice?.includes('已合并到进行中的同名工单'))

  assert.equal(out.implicitSync.structured, true)
  assert.equal(out.implicitSync.intent, 'sync')

  assert.equal(out.readOnlyNoGoal.structured, true)
  assert.equal(out.readOnlyNoGoal.intent, 'query')
  assert.ok(out.readOnlyNoGoal.readOnlyNotice?.includes('只读模式'))
  assert.equal(out.readOnlyNoGoal.goal, '', 'must not duplicate context into goal when 任务内容 is omitted')
  assert.ok(out.readOnlyNoGoal.summary.includes('只需要排查构建失败原因'))

  assert.equal(out.plainMd.structured, false)
  assert.equal(out.plainMd.summary, '核查构建流水线')

  assert.equal(out.hubSummaryWithIntent, '转发至 AnywhereAI：核实配额状态')
})

test('OrcaTranscript + foldEvents keep dispatch bubble above Bot turn on turn-opening race and preserve genuine mid-turn steers', async () => {
  const mod = await loadInlineTsx<{
    runRenderChecks: () => {
      invertedRunningHtml: string
      invertedDoneHtml: string
      midTurnSteerHtml: string
      midTurnThoughtCount: number
      earlierCompletedTurnHtml: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { StoreProvider } from './src/lib/store'
    import { I18nProvider } from './src/lib/i18n'

    const t0 = 1796900000000
    const dispatchText = [
      '[Anywhere 转发任务 · AnywhereAI (prj8zeZjzHur62-bbGd) · intent=execute]',
      '任务内容：修复派单消息排在思考气泡下方的问题并上线方案 A',
      '[回执提示] 完成后向总管汇报',
    ].join('\\n')

    const botProjectEnv = {
      projects: [],
      sessions: [],
      agents: [],
      devices: [],
      botProject: {
        id: 'prj8zeZjzHur62-bbGd',
        name: 'AnywhereAI',
      } as never,
    }

    const renderTx = (tx: ReturnType<typeof foldEvents>, running: boolean) =>
      renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <OrcaTranscript
              nodes={tx.nodes}
              turns={tx.turns}
              running={running}
              chiefSession={true}
              projectEnv={botProjectEnv}
              loading={false}
              empty={null}
              canResult={false}
              onResult={() => {}}
              go={() => {}}
            />
          </I18nProvider>
        </StoreProvider>,
      )

    export function runRenderChecks() {
      // Case A: Exact screenshot race — turn.start + thought.delta arrive before chief user_message,
      // then more thought.delta streams on the same thought ID.
      const invertedRunningTx = foldEvents([
        { t: 'turn.start', turn: 1, at: t0, seq: 1 },
        { t: 'thought.delta', id: 'th_1', text: '先检查当前会话事件流…', at: t0 + 100, seq: 2 },
        { t: 'user', id: 'u_dispatch_1', from: 'chief', text: dispatchText, at: t0 + 200, seq: 3 },
        { t: 'thought.delta', id: 'th_1', text: ' 再定位 OrcaTranscript 渲染顺序。', at: t0 + 400, seq: 4 },
      ])

      // Case B: Completed turn whose opening thought arrived before the chief dispatch.
      const invertedDoneTx = foldEvents([
        { t: 'turn.start', turn: 1, at: t0, seq: 1 },
        { t: 'thought.delta', id: 'th_1', text: '分析派单目标…', at: t0 + 100, seq: 2 },
        { t: 'user', id: 'u_dispatch_2', from: 'chief', text: dispatchText, at: t0 + 200, seq: 3 },
        { t: 'tool.start', callId: 'c1', name: 'read_file', kind: 'read', title: 'OrcaTranscript.tsx', input: { path: 'OrcaTranscript.tsx' }, at: t0 + 300, seq: 4 },
        { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: t0 + 500, seq: 5 },
        { t: 'text.delta', id: 'a1', text: '已完成排序修复与方案 A 气泡改版。', at: t0 + 700, seq: 6 },
        { t: 'text.end', id: 'a1', at: t0 + 800, seq: 7 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 1000, seq: 8 },
      ])

      // Case C: Genuine mid-turn steer — turn 1 already has its own prompt u0 and active thought,
      // then chief injects a follow-up dispatch u1 mid-turn, and more thought/reply follows on the same turn.
      const midTurnSteerTx = foldEvents([
        { t: 'user', id: 'u0', text: '先帮我检查一下构建日志', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'thought.delta', id: 'th_mid', text: '读取第一段日志…', at: t0 + 200, seq: 3 },
        { t: 'user', id: 'u1', from: 'chief', text: '[Anywhere 转发任务 · AnywhereAI (prj_1) · intent=execute]\\n任务内容：顺便核对一下移动端样式', at: t0 + 500, seq: 4 },
        { t: 'thought.delta', id: 'th_mid', text: '接着检查移动端样式…', at: t0 + 600, seq: 5 },
        { t: 'text.delta', id: 'a_mid', text: '日志和移动端样式都已核对完毕。', at: t0 + 900, seq: 6 },
        { t: 'text.end', id: 'a_mid', at: t0 + 950, seq: 7 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 1000, seq: 8 },
      ])

      // Case D: Earlier completed unprompted turn followed much later by a dispatch — must NOT reorder.
      const earlierCompletedTurnTx = foldEvents([
        { t: 'turn.start', turn: 1, at: t0, seq: 1 },
        { t: 'thought.delta', id: 'th_old', text: '例行巡检…', at: t0 + 100, seq: 2 },
        { t: 'text.delta', id: 'a_old', text: '后台巡检完成，一切正常。', at: t0 + 300, seq: 3 },
        { t: 'text.end', id: 'a_old', at: t0 + 350, seq: 4 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 500, seq: 5 },
        { t: 'user', id: 'u_later', from: 'chief', text: '[Anywhere 转发任务 · AnywhereAI (prj_1) · intent=sync]\\n任务内容：同步发布窗口', at: t0 + 60_000, seq: 6 },
      ])

      return {
        invertedRunningHtml: renderTx(invertedRunningTx, true),
        invertedDoneHtml: renderTx(invertedDoneTx, false),
        midTurnSteerHtml: renderTx(midTurnSteerTx, false),
        midTurnThoughtCount: midTurnSteerTx.nodes.filter((n) => n.k === 'thought').length,
        earlierCompletedTurnHtml: renderTx(earlierCompletedTurnTx, false),
      }
    }
  `)

  const out = mod.runRenderChecks()

  // Case A assertions: dispatch bubble is ABOVE working drawer, renders Option A summary + intent badge,
  // and does not leak the raw bracket header or trailing arrow in collapsed view.
  const idxRunningDispatch = out.invertedRunningHtml.indexOf('data-testid="dispatch-prompt-msg"')
  const idxRunningDrawer = out.invertedRunningHtml.indexOf('data-bot-drawer-head')
  assert.ok(idxRunningDispatch >= 0, 'dispatch-prompt-msg must render')
  assert.ok(idxRunningDrawer >= 0, 'working Bot drawer must render')
  assert.ok(
    idxRunningDispatch < idxRunningDrawer,
    `dispatch bubble must appear ABOVE working Bot drawer (dispatch=${idxRunningDispatch}, drawer=${idxRunningDrawer})`,
  )
  assert.ok(out.invertedRunningHtml.includes('修复派单消息排在思考气泡下方的问题并上线方案 A'))
  assert.ok(!out.invertedRunningHtml.includes('[Anywhere 转发任务'), 'collapsed summary must hide raw envelope header')
  assert.ok(out.invertedRunningHtml.includes('data-testid="dispatch-prompt-intent"'))
  assert.ok(out.invertedRunningHtml.includes('>执行<'))
  assert.ok(out.invertedRunningHtml.includes('Anywhere 派单'))
  assert.ok(!out.invertedRunningHtml.includes('Anywhere 派单 →'))

  // Case B assertions: dispatch bubble appears ABOVE unified completed Bot turn card.
  const idxDoneDispatch = out.invertedDoneHtml.indexOf('data-testid="dispatch-prompt-msg"')
  const idxDoneBotTurn = out.invertedDoneHtml.indexOf('data-bot-turn="')
  const idxDoneAnswer = out.invertedDoneHtml.indexOf('已完成排序修复与方案 A 气泡改版。')
  assert.ok(idxDoneDispatch >= 0 && idxDoneBotTurn >= 0 && idxDoneAnswer >= 0)
  assert.ok(idxDoneDispatch < idxDoneBotTurn, 'dispatch must precede completed Bot turn')
  assert.ok(idxDoneBotTurn < idxDoneAnswer, 'answer must stay inside Bot turn below dispatch')
  assert.equal(
    (out.invertedDoneHtml.match(/data-bot-turn="/g) ?? []).length,
    1,
    'inverted opening thought and post-dispatch tool/reply must merge into one Bot turn card',
  )

  // Case C assertions: genuine mid-turn steer splits active thought stream cleanly and keeps both segments visible.
  assert.equal(out.midTurnThoughtCount, 2, 'mid-turn prompt must split same-id thought stream into before/after nodes')
  const idxU0 = out.midTurnSteerHtml.indexOf('先帮我检查一下构建日志')
  const firstDrawer = out.midTurnSteerHtml.indexOf('data-bot-drawer-head')
  const idxSteer = out.midTurnSteerHtml.indexOf('data-testid="dispatch-prompt-msg"')
  const secondDrawer = out.midTurnSteerHtml.indexOf('data-bot-drawer-head', idxSteer)
  const idxMidAnswer = out.midTurnSteerHtml.indexOf('日志和移动端样式都已核对完毕。')
  assert.ok(idxU0 >= 0 && firstDrawer > idxU0, 'first Bot drawer must follow initial user message u0')
  assert.ok(idxSteer > firstDrawer, 'mid-turn steer dispatch must stay below pre-steer Bot segment')
  assert.ok(secondDrawer > idxSteer, 'post-steer Bot segment must render its own visible TurnHeader below steer')
  assert.ok(idxMidAnswer > secondDrawer, 'final reply must render below post-steer drawer')
  assert.ok(!out.midTurnSteerHtml.includes('cx-bot-turn is-empty'), 'post-steer segment must not collapse into .is-empty')

  // Case D assertions: earlier completed unprompted turn must NOT be pushed below a later dispatch.
  const idxOldAnswer = out.earlierCompletedTurnHtml.indexOf('后台巡检完成，一切正常。')
  const idxLateDispatch = out.earlierCompletedTurnHtml.indexOf('data-testid="dispatch-prompt-msg"')
  assert.ok(idxOldAnswer >= 0 && idxLateDispatch >= 0)
  assert.ok(idxOldAnswer < idxLateDispatch, 'earlier completed turn must remain above a later dispatch')
})
