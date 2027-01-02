import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'keeper-card-preview-and-avatar-test')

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
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    }
  }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-keeper-card.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, () => ({
              contents: `export const useLang = () => 'zh'; export const useT = () => (k: string) => k;`,
              loader: 'ts',
            }))
          },
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('cleanBotPreview, stripPreviewText, mapSession, and safeSessionPreview reject lone `[` and silent [NO_REPLY]/[PASS] artifacts', async () => {
  const mod = await loadInlineTsx<{
    runPreviewChecks: () => Record<string, unknown>
  }>(`
    import { cleanBotPreview, isSilentPreviewArtifact, liveSessionPreview, stripPreviewText } from './src/features/chat/sessionPreview.ts'
    import { safeSessionPreview } from './src/features/command/commandModel.ts'
    import { mapSession } from './src/lib/api/mappers.ts'

    export function runPreviewChecks() {
      const badInputs = [
        '[', ' [ ', '\`', '\`[', '[N', '[NO', '[NO_', '[NO_REPLY', '[NO_REPLY]', '[NO_REPLY]根', '\`[NO_REPLY]\`',
        '**[NO_REPLY]**', '*[NO_REPLY]*', '> [NO_REPLY]', '### [PASS]', '_[NO_REPLY]_', '**[', '**[NO',
        '\\\`\\\`\\\`text\\n[NO_REPLY]\\n\\\`\\\`\\\`',
        '[NO_REPLY]advance [NO_REPLY]\\n\\n\\\`\\\`\\\`\\nInside thought – emit strictly \`[NO_REPLY]\`.\\n\\\`\\\`\\\`\\n\\n[NO_REPLY]',
        '[NO_REPLY]advance [NO_REPLY] \\\`\\\`\\\` Inside thought – emit strictly \`[NO_REPLY]\`. \\\`\\\`\\\` [NO_REPLY]',
        '[NO_REPLY]advance [NO_REPLY] \\\`\\\`\\\`markdown Inside thought – emit strictly \`[NO_REPLY]\`. \\\`\\\`\\\` [NO_REPLY]',
        '[NO_REPLY]advance [NO_REPLY] \\\`\\\`\\\` Inside th',
        '[NO_REPLY]advance [NO_REPLY] \\\`\\\`\\\` Inside thought – emit str',
        '[P', '[PA', '[PASS', '[PASS]', ']', '[]', '[[', '...', '…', '【', '**', '##',
      ]
      const badBotResults = badInputs.map((x) => [x, cleanBotPreview(x)])
      const badStripResults = badInputs.map((x) => [x, stripPreviewText(x)])

      const liveFallback = liveSessionPreview(
        { id: 's1', agentId: 'bot1', title: 'fwm 管家', state: 'idle', startedBy: 'you', writes: true, lastAt: '2026-12-30T00:00:00Z', lastPreview: '[' },
        {
          meta: { privacy: 'normal' },
          transcript: {
            nodes: [
              { k: 'assistant', text: '已派发 devcloud 执行验证' },
              { k: 'assistant', text: '[NO_REPLY]' },
            ],
          },
        },
      )

      const mappedCorrupt = mapSession({
        id: 's_corrupt',
        agentId: 'keeper_1',
        deviceId: 'dev_1',
        title: 'fwm 管家',
        state: 'idle',
        startedBy: 'you',
        writes: true,
        queued: 0,
        privacy: 'normal',
        kind: 'normal',
        createdAt: 1000,
        lastAt: 2000,
        lastSeq: 5,
        turnCount: 1,
        lastPreview: '[',
      } as never)

      const mappedReal = mapSession({
        id: 's_real',
        agentId: 'keeper_1',
        deviceId: 'dev_1',
        title: 'fwm 管家',
        state: 'idle',
        startedBy: 'you',
        writes: true,
        queued: 0,
        privacy: 'normal',
        kind: 'normal',
        createdAt: 1000,
        lastAt: 2000,
        lastSeq: 5,
        turnCount: 1,
        lastPreview: '[OK] 编译与单测全部通过',
      } as never)

      return {
        badBotResults,
        badStripResults,
        goodBracket: cleanBotPreview('[OK] 编译与单测全部通过'),
        goodAttachment: cleanBotPreview('[screenshot.png]'),
        goodEmoji: cleanBotPreview('👍'),
        goodWikilink: cleanBotPreview('已更新 [[projects/fwm/index|fwm 主文档]]'),
        goodBookendBiz: cleanBotPreview('[NO_REPLY] 还有别的事 [NO_REPLY]'),
        goodThoughtBiz: cleanBotPreview('[NO_REPLY]\\nInside thought – user must approve PR #42.\\n[NO_REPLY]'),
        goodFailedFence: stripPreviewText('[NO_REPLY] \`\`\`FAILED [NO_REPLY]'),
        liveFallback,
        mappedCorruptPreview: mappedCorrupt.lastPreview,
        mappedRealPreview: mappedReal.lastPreview,
        cmdCorrupt: safeSessionPreview({ privacy: 'normal', lastPreview: '[' }),
        cmdSilent: safeSessionPreview({ privacy: 'normal', lastPreview: '[NO_REPLY]' }),
        cmdReal: safeSessionPreview({ privacy: 'normal', lastPreview: '已完成发布前核查' }),
        isSilentPrefixTrue: isSilentPreviewArtifact('[NO_REP'),
        isSilentPrefixFalse: isSilentPreviewArtifact('NO_REPLY'),
      }
    }
  `)

  const out = mod.runPreviewChecks()
  for (const [input, result] of out.badBotResults as [string, string][]) {
    assert.equal(result, '', `cleanBotPreview(${JSON.stringify(input)}) must return empty string`)
  }
  for (const [input, result] of out.badStripResults as [string, string][]) {
    assert.equal(result, '', `stripPreviewText(${JSON.stringify(input)}) must return empty string`)
  }
  assert.equal(out.goodBracket, '[OK] 编译与单测全部通过')
  assert.equal(out.goodAttachment, '[screenshot.png]')
  assert.equal(out.goodEmoji, '👍')
  assert.equal(out.goodWikilink, '已更新 fwm 主文档')
  assert.ok(String(out.goodBookendBiz).includes('还有别的事'), 'bookended business preview must be preserved')
  assert.ok(String(out.goodThoughtBiz).includes('user must approve PR') && String(out.goodThoughtBiz).includes('42'), 'real business thought preview must be preserved')
  assert.ok(String(out.goodFailedFence).includes('FAILED'), 'non-silent fenced preview must be preserved')
  assert.equal(out.liveFallback, '已派发 devcloud 执行验证', 'liveSessionPreview must skip corrupted `[` and `[NO_REPLY]` nodes to show last real reply')
  assert.equal(out.mappedCorruptPreview, undefined, 'mapSession must strip corrupted `[` lastPreview from wire DTO')
  assert.equal(out.mappedRealPreview, '[OK] 编译与单测全部通过')
  assert.equal(out.cmdCorrupt, undefined)
  assert.equal(out.cmdSilent, undefined)
  assert.equal(out.cmdReal, '已完成发布前核查')
  assert.equal(out.isSilentPrefixTrue, true)
  assert.equal(out.isSilentPrefixFalse, false)
})

test('BotAvatar hides decorative Morandi dot when showDot=false so keeper tiles with corner status dots never render double dots', async () => {
  const mod = await loadInlineTsx<{
    renderAvatars: () => { defaultDot: string; hiddenDot: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { BotCatIcon } from './src/ui/BotAvatar.tsx'

    export function renderAvatars() {
      return {
        defaultDot: renderToStaticMarkup(<BotCatIcon pose="pawprint" tone="violet" size={18} />),
        hiddenDot: renderToStaticMarkup(<BotCatIcon pose="pawprint" tone="violet" size={18} showDot={false} />),
      }
    }
  `)

  const { defaultDot, hiddenDot } = mod.renderAvatars()
  assert.ok(defaultDot.includes('<circle class="aa-cat-dot"'), 'default BotCatIcon renders tagged decorative .aa-cat-dot')
  assert.equal(hiddenDot.includes('<circle'), false, 'BotCatIcon with showDot={false} omits decorative circle completely')

  const chatPage = readFileSync(join(webRoot, 'src/pages/chat/index.tsx'), 'utf8')
  const phoneChat = readFileSync(join(webRoot, 'src/pages/chat/PhoneChat.tsx'), 'utf8')
  const phoneKeepers = readFileSync(join(webRoot, 'src/pages/chat/PhoneKeepers.tsx'), 'utf8')
  const chatCss = readFileSync(join(webRoot, 'src/pages/chat/chat.css'), 'utf8')
  const phoneCss = readFileSync(join(webRoot, 'src/pages/chat/phone-chat.css'), 'utf8')

  assert.ok(
    chatPage.includes('<BotAvatar agent={keeperAvatarAgent} size={18} showDot={false} />'),
    'Projects tab pinned keeper tile must pass showDot={false} to avoid colliding with .chat-proj-keeper-dot',
  )
  assert.ok(
    chatCss.includes('.chat-proj-keeper-tile:has(> .chat-proj-keeper-dot) .aa-cat-dot'),
    'chat.css must hide .aa-cat-dot inside .chat-proj-keeper-tile when .chat-proj-keeper-dot is present',
  )
  assert.ok(
    chatCss.includes('.chat-list[data-dock-enabled="on"] .chat-bot-tile:has(> .chat-bot-tile-dot, > .chat-bot-tile-badge) .aa-cat-dot'),
    'chat.css must cross-fade .aa-cat-dot out during 68px Dock morph as .chat-bot-tile-dot or .chat-bot-tile-badge fades in',
  )
  assert.ok(
    phoneCss.includes('.ph-avatar:has(> .ph-presence) .aa-cat-dot')
    && phoneCss.includes('.ph-running-chip-ic:has(> .ph-running-chip-dot, > .orca-monitoring-dot) .aa-cat-dot')
    && phoneCss.includes('.ph-proj-tile:has(> .ph-live-corner, > .ph-proj-badge) .aa-cat-dot')
    && phoneCss.includes('.ph-session-icon:has(> .ph-live-corner) .aa-cat-dot'),
    'phone-chat.css must suppress .aa-cat-dot across all phone avatar tiles with overlaid presence/live dots or badges',
  )
  assert.ok(
    phoneChat.includes('<BotAvatar agent={avatarAgent} size={24} showDot={false} />')
    && phoneChat.includes('showDot={!hasRunning && row.pendingApprovals === 0}')
    && phoneKeepers.includes('<KeeperGlyph agent={k.agent} size={22} showDot={false} />'),
    'PhoneChat and PhoneKeepers must also disable showDot in JSX whenever a corner status dot or badge is overlaid',
  )
})
