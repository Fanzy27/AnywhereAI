import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'agent-config-persistence-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text', '.css': 'empty' },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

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
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'todoLaunch']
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
                "import {$1useSyncExternalStore as __acOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __acOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outFile).href) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('mapAgent parses hub agent preferences and reflects persisted defaultPermission', async () => {
  const mappers = await loadTs<typeof import('../src/lib/api/mappers.ts')>('../src/lib/api/mappers.ts')
  const mapped = mappers.mapAgent({
    id: 'acp-antigravity',
    deviceId: 'dv_1',
    deviceName: 'Mac',
    deviceOnline: true,
    kind: 'cli',
    name: 'Antigravity',
    state: 'ready',
    defaultPermission: 'full',
    preferences: {
      permissionMode: 'write',
      modeId: 'auto',
      model: 'gemini-3-flash',
      effort: 'low',
      updatedAt: 1700000000000,
    },
    engine: { runtime: 'acp', model: 'gemini-3-pro' },
  })
  assert.equal(mapped.defaultPermission, 'write')
  assert.deepEqual(mapped.preferences, {
    permissionMode: 'write',
    modeId: 'auto',
    model: 'gemini-3-flash',
    effort: 'low',
    updatedAt: 1700000000000,
  })

  // Malformed or empty preferences are safely dropped
  const plain = mappers.mapAgent({
    id: 'claude',
    deviceId: 'dv_1',
    deviceName: 'Mac',
    deviceOnline: true,
    kind: 'cli',
    state: 'ready',
    defaultPermission: 'full',
    preferences: { permissionMode: 'bogus' as any, modeId: '', model: '' },
  })
  assert.equal(plain.defaultPermission, 'full')
  assert.equal(plain.preferences, undefined)
})

test('resolveInitialDraftConfig & deriveDraftPermissionTier respect precedence and permission-modes.ts mapping', async () => {
  const ac = await loadTs<typeof import('../src/features/chat/agentConfig.ts')>('../src/features/chat/agentConfig.ts')

  const agyAgent = {
    id: 'dv_1:acp-antigravity',
    name: 'Antigravity',
    kind: 'cli' as const,
    runtime: 'acp',
    defaultPermission: 'full' as const,
    preferences: {
      permissionMode: 'write' as const,
      modeId: 'auto',
      model: 'gemini-3-flash',
      effort: 'low',
    },
  }

  // 1. Standalone draft uses agent.preferences
  const standalone = ac.resolveInitialDraftConfig({ agent: agyAgent })
  assert.deepEqual(standalone, {
    permissionMode: 'write',
    modeId: 'auto',
    planMode: false,
    model: 'gemini-3-flash',
    effort: 'low',
  })

  // 2. Locked project defaults win over agent.preferences; incompatible saved effort is dropped when project pins a different model
  const projPinned = ac.resolveInitialDraftConfig({
    agent: agyAgent,
    lockedProject: {
      defaultAgentId: 'acp-antigravity',
      defaultPermission: 'full',
      defaultModeId: 'turbo',
      defaultModel: 'gemini-3-pro',
      defaultEffort: null,
    },
  })
  assert.deepEqual(projPinned, {
    permissionMode: 'full',
    modeId: 'turbo',
    planMode: false,
    model: 'gemini-3-pro',
    effort: undefined,
  })

  // 3. Locked project without model/effort inherits agent's saved model/effort while honoring project permission
  const projUnpinned = ac.resolveInitialDraftConfig({
    agent: agyAgent,
    lockedProject: {
      defaultAgentId: 'acp-antigravity',
      defaultPermission: 'full',
      defaultModeId: null,
      defaultModel: null,
      defaultEffort: null,
    },
  })
  assert.deepEqual(projUnpinned, {
    permissionMode: 'full',
    modeId: 'turbo',
    planMode: false,
    model: 'gemini-3-flash',
    effort: 'low',
  })

  // 4. Retry overrides win over everything
  const retried = ac.resolveInitialDraftConfig({
    agent: agyAgent,
    retry: { permissionMode: 'full', modeId: 'plan', planMode: true, model: 'gemini-4-neon', effort: 'xhigh' },
  })
  assert.deepEqual(retried, {
    permissionMode: 'full',
    modeId: 'plan',
    planMode: true,
    model: 'gemini-4-neon',
    effort: 'xhigh',
  })

  // 5. Tier-only saved preference (without modeId) derives the canonical native mode from permission-modes.ts
  const claudeTierOnly = ac.resolveInitialDraftConfig({
    agent: {
      id: 'dv_1:claude',
      name: 'Claude Code',
      kind: 'cli' as const,
      runtime: 'claude',
      preferences: { permissionMode: 'write' as const },
    },
  })
  assert.equal(claudeTierOnly.permissionMode, 'write')
  assert.equal(claudeTierOnly.modeId, 'acceptEdits')

  // 6. deriveDraftPermissionTier aligns with permission-modes.ts and preserves write lease on 'plan'
  assert.equal(ac.deriveDraftPermissionTier('antigravity', 'default', 'full'), 'read')
  assert.equal(ac.deriveDraftPermissionTier('antigravity', 'auto', 'full'), 'write')
  assert.equal(ac.deriveDraftPermissionTier('antigravity', 'turbo', 'write'), 'full')
  assert.equal(ac.deriveDraftPermissionTier('claude', 'acceptEdits', 'full'), 'write')
  assert.equal(ac.deriveDraftPermissionTier('claude', 'bypassPermissions', 'write'), 'full')
  assert.equal(ac.deriveDraftPermissionTier('claude', 'plan', 'write'), 'write')
  assert.equal(ac.deriveDraftPermissionTier('codex', 'read-only', 'full'), 'read')
  assert.equal(ac.deriveDraftPermissionTier('codex', 'workspace-write', 'full'), 'write')
})

test('resolveComposerModeState honors permissionTier + engine when modeId is omitted without breaking full-access default', async () => {
  const mc = await loadTs<typeof import('../src/features/chat/modeControl.ts')>('../src/features/chat/modeControl.ts')
  const agyModes = [
    { id: 'default', label: 'Default' },
    { id: 'accept-edits', label: 'Accept Edits' },
    { id: 'auto', label: 'Auto' },
    { id: 'plan', label: 'Plan' },
    { id: 'turbo', label: 'Turbo' },
  ]
  assert.equal(mc.resolveComposerModeState({ hasRuntime: true, modes: agyModes, planActive: false, showPlanControl: true }).activeModeId, 'turbo')
  assert.equal(mc.resolveComposerModeState({ hasRuntime: true, modes: agyModes, planActive: false, showPlanControl: true, permissionTier: 'full', engine: 'antigravity' }).activeModeId, 'turbo')
  assert.equal(mc.resolveComposerModeState({ hasRuntime: true, modes: agyModes, planActive: false, showPlanControl: true, permissionTier: 'write', engine: 'antigravity' }).activeModeId, 'auto')
  assert.equal(mc.resolveComposerModeState({ hasRuntime: true, modes: agyModes, planActive: false, showPlanControl: true, permissionTier: 'read', engine: 'antigravity' }).activeModeId, 'default')
})

test('DraftSession SSR renders persisted agent preferences (modeId + model) immediately', async () => {
  const ui = await loadInlineTsx<{ renderDraft: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { DraftSession } from './src/features/chat/DraftSession.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const agyAgent = {
      id: 'dv_mac:acp-antigravity',
      name: 'Mac · Antigravity',
      role: 'ACP',
      kind: 'cli',
      runtime: 'acp',
      deviceId: 'dv_mac',
      deviceName: 'MacBook',
      state: 'idle',
      model: 'gemini-3-pro',
      defaultPermission: 'write',
      preferences: { permissionMode: 'write', modeId: 'auto', model: 'gemini-3-flash', effort: 'low' },
      tokensToday: 0,
      docScope: { read: '*', write: '*' },
    }

    export function renderDraft() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <DraftSession agent={agyAgent as never} onStart={() => {}} />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)
  const html = ui.renderDraft()
  assert.ok(html.includes('data-mode="auto"'), `Expected persisted modeId "auto" in DraftSession HTML: ${html.slice(0, 600)}`)
  assert.ok(html.includes('gemini-3-flash'), 'Expected persisted model "gemini-3-flash" in DraftSession HTML')
})
