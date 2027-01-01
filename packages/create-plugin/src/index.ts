/**
 * `@anywhereai/create-plugin` — Official Plugin Project Scaffolder (`0.2.0` Phase 5).
 * Generates validated plugin projects targeting frozen `@anywhereai/plugin-sdk@^1.0.0`
 * across 4 starter templates (`sdui-only`, `bot-and-tools`, `webview-companion`, `workspace-devops`).
 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProtocolError } from '@anywhereai/protocol'
import {
  isSafePluginLinkScheme,
  PLUGIN_ID_RE,
  PLUGIN_SLUG_RE,
  sdui,
  validatePluginManifest,
  WEBVIEW_BRIDGE_INLINE_SCRIPT,
  type PluginManifest,
} from '@anywhereai/plugin-sdk'

const OWN_TOOLING_VERSION: string = (() => {
  try {
    const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version?: unknown }
    return typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : '0.2.0'
  } catch {
    return '0.2.0'
  }
})()

export type PluginTemplateKind = 'sdui-only' | 'bot-and-tools' | 'webview-companion' | 'workspace-devops'

export const PLUGIN_TEMPLATE_KINDS: readonly PluginTemplateKind[] = [
  'sdui-only',
  'bot-and-tools',
  'webview-companion',
  'workspace-devops',
] as const

export interface ScaffoldPluginOptions {
  targetDir: string
  id?: string | undefined
  slug?: string | undefined
  displayName?: string | undefined
  description?: string | undefined
  author?: string | undefined
  template?: PluginTemplateKind | undefined
  force?: boolean | undefined
}

export interface ScaffoldPluginResult {
  dir: string
  pluginId: string
  slug: string
  template: PluginTemplateKind
  files: string[]
  manifest: PluginManifest
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function lstatOrNull(p: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
}

function deriveSafeLinkScheme(slug: string): string {
  if (isSafePluginLinkScheme(slug)) return slug
  const prefixed = `x${slug}`.slice(0, 16)
  if (isSafePluginLinkScheme(prefixed)) return prefixed
  return 'xviewer'
}
function deriveSlug(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 14)
  return cleaned.length >= 2 ? cleaned : 'myplug'
}

function deriveId(dirName: string): string {
  const clean = dirName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return `community.${clean || 'starter'}`
}

export function buildScaffoldManifest(opts: {
  id: string
  slug: string
  displayName: string
  description: string
  author: string
  template: PluginTemplateKind
}): PluginManifest {
  const isWorkspace = opts.template === 'workspace-devops'
  const isWebview = opts.template === 'webview-companion'
  const isBot = opts.template === 'bot-and-tools' || isWorkspace || isWebview
  const webviewScheme = deriveSafeLinkScheme(opts.slug)

  const permissions: PluginManifest['permissions'] = ['storage:kv', 'routes:http', 'ai:inject:bots', 'ai:inject:user-sessions']
  if (isWebview) permissions.push('storage:blobs')
  if (isBot) permissions.push('bot:register')
  if (isWorkspace) {
    permissions.push('workspace:allocate', {
      kind: 'device:verbs',
      verbs: ['git.inspect', 'workspace.read_meta'],
    })
  }

  const baseSdui = sdui.view(
    sdui.stack(
      'col',
      [
        sdui.statMetric({ zh: '条目标记', en: 'Items' }, '$.count', { tone: 'ok' }),
        sdui.dataList(
          '$.items',
          sdui.stack('row', [sdui.text('$.title', { variant: 'body', maxLines: 1 }), sdui.badge('$.status', 'info')], 'sm'),
          { searchable: true, emptyText: { zh: '暂无条目', en: 'No items yet' } },
        ),
      ],
      'md',
    ),
    { dataEndpoint: 'items' },
  )

  const manifest: PluginManifest = {
    id: opts.id,
    slug: opts.slug,
    version: '1.0.0',
    pluginApiVersion: '1.0',
    displayName: { zh: opts.displayName, en: opts.displayName },
    description: { zh: opts.description, en: opts.description },
    author: { name: opts.author },
    license: 'Apache-2.0',
    icon: isWorkspace ? 'git-branch' : isWebview ? 'book-open' : 'sparkles',
    distribution: {
      builtin: false,
      recommended: false,
      category: isWorkspace ? 'devtools' : isWebview ? 'research' : 'productivity',
    },
    engines: {
      anywhereai: '>=0.2.0-0',
      protocolFeatures: isWorkspace
        ? ['plugins.v1', 'bot.templates.v1', 'device.verbs.git.v1']
        : isBot
          ? ['plugins.v1', 'bot.templates.v1']
          : ['plugins.v1'],
    },
    runtime: {
      core: {
        kind: 'out-of-proc-sidecar',
        stateScope: isWorkspace ? 'device_workspace' : 'hub_singleton',
        defaultPlacement: isWorkspace ? 'device-workspace' : 'server-unit',
        transport: 'stdio',
        command: 'node',
        args: ['./dist/index.js'],
        idleSuspendSec: 600,
        memoryLimitMb: 128,
      },
      web: isWebview
        ? { tier: 'sandboxed-webview', assetsDir: './web-dist', sduiFile: './manifest.json' }
        : { tier: 'sdui', sduiFile: './manifest.json' },
    },
    permissions,
    migration: {
      schemaVersion: 1,
      export: 'migration.export',
      import: 'migration.import',
      fullResyncMethod: 'migration.fullResync',
    },
    contributes: {
      ui: {
        inspectorTabs: [
          {
            id: 'main-panel',
            title: { zh: opts.displayName, en: opts.displayName },
            icon: 'sparkles',
            order: 50,
            when: { surfaces: ['chat'] },
            keepMounted: false,
            sdui: baseSdui,
          },
        ],
        ...(isWebview
          ? {
              workspaceViewers: [
                {
                  id: 'companion-viewer',
                  title: { zh: `${opts.displayName} 伴读`, en: `${opts.displayName} Companion` },
                  icon: 'book-open',
                  resourceSchemes: [webviewScheme],
                  defaultSplitRatio: 0.5,
                  keepMounted: true,
                  view: {
                    tier: 'sandboxed-webview',
                    entry: 'companion.html',
                    mobileFallback: baseSdui,
                  },
                },
              ],
              linkSchemes: [
                {
                  scheme: webviewScheme,
                  icon: 'book-open',
                  onClick: { kind: 'open_viewer', viewerId: 'companion-viewer' },
                },
              ],
            }
          : {}),
        ...(isWorkspace
          ? {
              draftSessionOptions: [
                {
                  id: 'workspace-opts',
                  label: { zh: opts.displayName, en: opts.displayName },
                  when: { workspaceContains: ['.git'] },
                  fields: {
                    enableHelper: {
                      type: 'boolean',
                      title: { zh: '启用插件工作区辅助', en: 'Enable workspace helper' },
                      default: true,
                      uiWidget: 'toggle',
                    },
                  },
                },
              ],
            }
          : {}),
      },
      tools: [
        {
          name: 'list_items',
          description: `List items stored by ${opts.id}.`,
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          tier: 'read',
          recommendedTargets: { scopes: ['workspace_sessions', 'plugin_bots'] },
        },
        {
          name: 'save_item',
          description: `Save an item into ${opts.id} isolated KV storage.`,
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 160 },
              status: { type: 'string', maxLength: 40 },
            },
            required: ['title'],
            additionalProperties: false,
          },
          tier: 'act',
          taintPolicy: 'strict_confirm',
          idempotent: true,
          recommendedTargets: { scopes: ['workspace_sessions', 'plugin_bots'] },
        },
      ],
      prompts: [
        {
          id: 'default-guideline',
          channel: 'static_system',
          priority: 120,
          tokenBudget: { maxTokens: 120, overflow: 'truncate' },
          recommendedTargets: { scopes: ['workspace_sessions', 'plugin_bots'] },
          template: {
            zh: `${opts.displayName} 已启用：需要查询或记录数据时可调用 {{tool:list_items}} / {{tool:save_item}}。`,
            en: `${opts.displayName} active: use {{tool:list_items}} and {{tool:save_item}} to query or record entries.`,
          },
        },
      ],
      ...(isBot
        ? {
            botTemplates: [
              {
                key: 'helper',
                defaultName: { zh: `${opts.displayName} 助手`, en: `${opts.displayName} Helper` },
                defaultRole: { zh: opts.description, en: opts.description },
                cardinality: isWorkspace ? 'per_project' : 'singleton',
                autoProvision: false,
                nativeToolPolicy: 'readonly_sandbox',
                headless: true,
                executionStance: 'scoped_mcp_only',
                allowExternalMcpRelay: false,
                sessionMode: 'ephemeral_worker',
                baseSystemPrompt: {
                  zh: `你是 ${opts.displayName} 的专职只读助手，调用 {{tool:list_items}} 整理信息。`,
                  en: `You are the ${opts.displayName} specialist assistant. Call {{tool:list_items}} to gather structured context.`,
                },
                defaultToolGrants: {
                  pluginTools: ['list_items'],
                },
              },
            ],
          }
        : {}),
    },
  }

  validatePluginManifest(manifest, { trustTier: 'community_local' })
  return manifest
}

export function scaffoldPlugin(opts: ScaffoldPluginOptions): ScaffoldPluginResult {
  const dir = resolve(opts.targetDir)
  const template: PluginTemplateKind = opts.template ?? 'sdui-only'
  if (!PLUGIN_TEMPLATE_KINDS.includes(template)) {
    throw new ProtocolError('E_VALIDATION', `unknown template "${String(template)}"; expected one of ${PLUGIN_TEMPLATE_KINDS.join(', ')}`)
  }
  const baseName = basename(dir)
  const id = (opts.id ?? deriveId(baseName)).trim()
  const slug = (opts.slug ?? deriveSlug(id.split('.').pop() ?? baseName)).trim()
  if (!PLUGIN_ID_RE.test(id) || id.includes('..')) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin id "${id}"`)
  }
  if (id.startsWith('anywhere.')) {
    throw new ProtocolError('E_FORBIDDEN', `community plugins may not use reserved "anywhere.*" namespace ("${id}")`)
  }
  if (!PLUGIN_SLUG_RE.test(slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${slug}"`)
  }
  const dirLst = lstatOrNull(dir)
  if (dirLst) {
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      throw new ProtocolError('E_FORBIDDEN', `target path "${dir}" must be a regular directory (not a file or symlink)`)
    }
    if (readdirSync(dir).length > 0 && opts.force !== true) {
      throw new ProtocolError('E_CONFLICT', `target directory "${dir}" is not empty (pass --force to overwrite)`)
    }
  }

  const displayName = (opts.displayName ?? baseName).trim() || id
  const description = (opts.description ?? `AnywhereAI ${template} plugin (${id}).`).trim()
  const author = (opts.author ?? 'AnywhereAI Community').trim()

  const manifest = buildScaffoldManifest({ id, slug, displayName, description, author, template })
  const files: string[] = []
  const write = (relPath: string, content: string): void => {
    const full = join(dir, relPath)
    const parent = resolve(full, '..')
    mkdirSync(parent, { recursive: true })
    const parentLst = lstatOrNull(parent)
    if (parentLst?.isSymbolicLink()) {
      throw new ProtocolError('E_FORBIDDEN', `refusing to write through symlinked directory "${parent}"`)
    }
    const existingLst = lstatOrNull(full)
    if (existingLst?.isSymbolicLink()) {
      throw new ProtocolError('E_FORBIDDEN', `refusing to overwrite symlink "${full}"`)
    }
    writeFileSync(full, content, 'utf8')
    files.push(relPath)
  }

  write('manifest.json', JSON.stringify(manifest, null, 2) + '\n')
  write(
    'package.json',
    JSON.stringify(
      {
        name: id.replace(/\./g, '-'),
        version: '1.0.0',
        private: true,
        type: 'module',
        license: 'Apache-2.0',
        engines: { node: '>=24.9' },
        scripts: {
          build: 'tsc -p tsconfig.json',
          test: 'node --test --test-reporter=spec "test/*.test.ts"',
          validate: 'anywhereai-plugin validate .',
          pack: 'anywhereai-plugin pack . --sums dist/SHA256SUMS.txt',
        },
        dependencies: {
          '@anywhereai/plugin-sdk': '^1.0.0',
        },
        devDependencies: {
          '@anywhereai/plugin-cli': `^${OWN_TOOLING_VERSION}`,
          '@anywhereai/plugin-test-kit': `^${OWN_TOOLING_VERSION}`,
          '@types/node': '^24.0.0',
          typescript: '^5.9.0',
        },
      },
      null,
      2,
    ) + '\n',
  )
  write(
    'tsconfig.json',
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          outDir: 'dist',
          rootDir: 'src',
          skipLibCheck: true,
        },
        include: ['src'],
      },
      null,
      2,
    ) + '\n',
  )
  write(
    'src/index.ts',
    `import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { definePlugin, isDirectMainModule, runStdioSidecar, type PluginManifest } from '@anywhereai/plugin-sdk'

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../manifest.json', import.meta.url)), 'utf8'),
) as PluginManifest

const ITEMS_KEY = 'items:all'

export const plugin = definePlugin({
  manifest,
  tools: {
    async list_items(_args, ctx) {
      const items = (await ctx.storage.kv.get<unknown[]>(ITEMS_KEY)) ?? []
      return { ok: true, count: items.length, items }
    },
    async save_item(args, ctx) {
      const title = String(args['title'] ?? '').trim()
      if (!title) throw new Error('title is required')
      const items = (await ctx.storage.kv.get<Array<Record<string, unknown>>>(ITEMS_KEY)) ?? []
      const created = {
        id: \`item_\${items.length + 1}\`,
        title,
        status: String(args['status'] ?? 'open'),
        createdAt: Date.now(),
      }
      await ctx.storage.kv.set(ITEMS_KEY, [...items, created], { sensitivity: 'public' })
      return { ok: true, item: created, count: items.length + 1 }
    },
  },
  routes: {
    'GET:items': async (_req, ctx) => {
      const items = (await ctx.storage.kv.get<unknown[]>(ITEMS_KEY)) ?? []
      return { count: items.length, items }
    },
  },
  migration: {
    async export(_opts, ctx) {
      const items = (await ctx.storage.kv.get<unknown[]>(ITEMS_KEY)) ?? []
      return { payload: { items }, counts: { items: items.length } }
    },
    async import(input, ctx) {
      const incoming = Array.isArray(input.payload['items']) ? input.payload['items'] : []
      if (!input.dryRun) {
        await ctx.storage.kv.set(ITEMS_KEY, incoming, { sensitivity: 'public' })
      }
      return { imported: { items: incoming.length } }
    },
    async fullResync(_opts, ctx) {
      const items = (await ctx.storage.kv.get<unknown[]>(ITEMS_KEY)) ?? []
      return { ok: true, resynced: { items: items.length } }
    },
  },
})

export default plugin

if (isDirectMainModule(import.meta.url)) {
  runStdioSidecar(plugin)
}
`,
  )
  write(
    'test/plugin.test.ts',
    `import test from 'node:test'
import assert from 'node:assert/strict'
import { createMockPluginHost } from '@anywhereai/plugin-test-kit'
import { plugin } from '../src/index.ts'

test('${id} tools, sensitive-session gate & migration', async () => {
  const host = createMockPluginHost()
  await host.register(plugin)

  const saved = await host.callTool(plugin.manifest.id, 'save_item', { title: 'Hello AnywhereAI' })
  assert.equal(saved['ok'], true)
  assert.equal(saved['count'], 1)

  await assert.rejects(
    () => host.callTool(plugin.manifest.id, 'list_items', {}, { sessionPrivacy: 'sensitive' }),
    /sensitive/i,
  )

  const bundle = await host.exportMigration(plugin.manifest.id)
  const imported = await host.importMigration(plugin.manifest.id, bundle, { mode: 'replace' })
  assert.equal(imported.ok, true)
})
`,
  )
  write(
    '.github/workflows/release-plugin.yml',
    `name: Release Plugin

on:
  push:
    tags:
      - "v*.*.*"

permissions:
  contents: write
  id-token: write
  attestations: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: "24"
      - run: npm ci
      - run: npm run build
      - run: npm test
      - run: npm run validate
      - run: npm run pack
      - name: Attest build provenance
        uses: actions/attest-build-provenance@c074443f1aee8d4aeeae555aebba3282517141b2 # v2.2.3
        with:
          subject-path: "dist/*.aaplug"
      - name: Publish GitHub Release
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          TAG_NAME: \${{ github.ref_name }}
        run: gh release create "$TAG_NAME" dist/*.aaplug dist/SHA256SUMS.txt manifest.json --generate-notes
`,
  )
  write(
    'README.md',
    `# ${displayName} (\`${id}\`)

Generated with \`@anywhereai/create-plugin\` (template: \`${template}\`, SDK \`1.0.0\`).

\`\`\`bash
npm test
npx @anywhereai/plugin-cli validate .
npx @anywhereai/plugin-cli pack . --out dist/${slug}-1.0.0.aaplug
\`\`\`
`,
  )

  if (template === 'webview-companion') {
    const safeDisplay = escapeHtml(displayName)
    write(
      'web-dist/companion.html',
      `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeDisplay} Companion</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; padding: 16px; font-family: var(--font-sans, system-ui, sans-serif); background: var(--bg, #ffffff); color: var(--fg, #18181b); }
    .card { border: 1px solid var(--border, rgba(120,120,120,0.25)); background: var(--surface, rgba(120,120,120,0.06)); border-radius: 10px; padding: 14px; }
    .muted { color: var(--fg-muted, #71717a); font-size: 13px; }
    button { margin-top: 10px; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--border, #ccc); background: var(--accent, #2563eb); color: #fff; cursor: pointer; }
  </style>
</head>
<body>
  <main id="app" class="card">
    <h1>${safeDisplay}</h1>
    <p id="status" class="muted">Connecting to AnywhereAI bridge...</p>
    <button id="cite-btn" type="button">Insert Reference to Chat</button>
  </main>
  <script>${WEBVIEW_BRIDGE_INLINE_SCRIPT}</script>
  <script>
    (function () {
      var bridge = window.anywherePlugin;
      var statusEl = document.getElementById('status');
      var citeBtn = document.getElementById('cite-btn');
      var currentResource = 'item-1';
      if (!bridge) return;
      bridge.whenReady().then(function (init) {
        currentResource = init.resourceId || currentResource;
        statusEl.textContent = 'Connected (' + init.pluginId + ', theme=' + (init.theme || 'auto') + ')';
        return bridge.requestApi('GET', 'items').then(function (res) {
          var count = res && typeof res.count === 'number' ? res.count : 0;
          statusEl.textContent = 'Ready — ' + count + ' item(s) loaded.';
        }).catch(function () {});
      });
      bridge.onReveal(function (ev) {
        if (ev && ev.resourceId) {
          currentResource = ev.resourceId;
          statusEl.textContent = 'Revealed resource: ' + ev.resourceId;
        }
      });
      citeBtn.addEventListener('click', function () {
        bridge.insertChatReference({
          resourceId: currentResource,
          label: '${safeDisplay} #' + currentResource,
        });
      });
    })();
  </script>
</body>
</html>
`,
    )
  }

  return { dir, pluginId: id, slug, template, files, manifest }
}
