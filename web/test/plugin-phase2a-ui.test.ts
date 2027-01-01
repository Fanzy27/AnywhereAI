/**
 * Phase 2A (0.2.0) Frontend Verification Suite:
 *  - Closed 16-primitive `sdui/v1` client-side validator, JSONPath/template interpolation,
 *    and strict zero-script `Image` URL whitelisting.
 *  - Declarative `sdui/v1` panel manifest registration & Inspector integration.
 *  - `anywhere.sources` plugin disabling/uninstallation UI decoupling across `uiRegistry`,
 *    `commandModel`, `Settings > Autonomy` (`autonomySubCards` vs kernel permission matrix),
 *    `Shell`, `Sources`, and `StarterChecklist`.
 */
import { describe, test, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

type Bundle = {
  SDUI_PRIMITIVES: typeof import('../src/features/plugins/sdui/types.ts').SDUI_PRIMITIVES
  resolveJsonPath: typeof import('../src/features/plugins/sdui/types.ts').resolveJsonPath
  interpolateSduiString: typeof import('../src/features/plugins/sdui/types.ts').interpolateSduiString
  isSafeSduiApiPath: typeof import('../src/features/plugins/sdui/types.ts').isSafeSduiApiPath
  isSafeSduiNavigateRoute: typeof import('../src/features/plugins/sdui/types.ts').isSafeSduiNavigateRoute
  resolveSduiTemplateObject: typeof import('../src/features/plugins/sdui/types.ts').resolveSduiTemplateObject
  resolveWhitelistedSduiImagePath: typeof import('../src/features/plugins/sdui/types.ts').resolveWhitelistedSduiImagePath
  validateSduiViewSpecClient: typeof import('../src/features/plugins/sdui/validate.ts').validateSduiViewSpecClient
  getUiContributionsSnapshot: typeof import('../src/kernel/uiRegistry.ts').getUiContributionsSnapshot
  isPluginEnabled: typeof import('../src/kernel/uiRegistry.ts').isPluginEnabled
  registerAutonomySubCard: typeof import('../src/kernel/uiRegistry.ts').registerAutonomySubCard
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  buildCommandItems: typeof import('../src/features/command/commandModel.ts').buildCommandItems
}

let B!: Bundle

async function loadBundle(): Promise<Bundle> {
  const out = await build({
    stdin: {
      contents: `
        export {
          SDUI_PRIMITIVES,
          resolveJsonPath,
          interpolateSduiString,
          isSafeSduiApiPath,
          isSafeSduiNavigateRoute,
          resolveSduiTemplateObject,
          resolveWhitelistedSduiImagePath,
        } from './src/features/plugins/sdui/types.ts'
        export {
          validateSduiViewSpecClient,
        } from './src/features/plugins/sdui/validate.ts'
        export {
          getUiContributionsSnapshot,
          isPluginEnabled,
          registerAutonomySubCard,
          resetUiContributionsForTest,
          setPluginsUiState,
        } from './src/kernel/uiRegistry.ts'
        export { buildCommandItems } from './src/features/command/commandModel.ts'
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    plugins: [
      {
        name: 'stub-react',
        setup(buildApi) {
          buildApi.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub-react' }))
          buildApi.onLoad({ filter: /.*/, namespace: 'stub-react' }, () => ({
            contents: [
              'export const useSyncExternalStore = (_sub, getSnap) => getSnap();',
              'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
              'export const useEffect = () => {};',
              'export const useCallback = (fn) => fn;',
              'export const useRef = (v) => ({ current: v });',
              'export const useMemo = (fn) => fn();',
              'export const useContext = () => ({});',
              'export const createContext = (v) => ({ Provider: () => null, _currentValue: v });',
              'export default {};',
            ].join('\n'),
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<Bundle>
}

describe('Phase 2A Frontend SDUI/v1 & anywhere.sources Decoupling', () => {
  before(async () => {
    B = await loadBundle()
  })

  beforeEach(() => {
    B.resetUiContributionsForTest()
  })

  test('SDUI/v1 defines all 16 closed primitives and rejects unsafe nodes/images/routes', () => {
    assert.equal(B.SDUI_PRIMITIVES.length, 16)

    const okSpec = {
      schemaVersion: 'sdui/1' as const,
      dataEndpoint: 'status',
      root: {
        type: 'Stack' as const,
        direction: 'col' as const,
        children: [
          { type: 'StatMetric' as const, label: { zh: '数', en: 'Count' }, value: '{{count}}' },
          { type: 'Image' as const, blobPath: 'blobs/b1.png', alt: 'Chart' },
          {
            type: 'Form' as const,
            submitLabel: { zh: '提交', en: 'Submit' },
            fields: {
              q: { type: 'string' as const, title: 'Query', uiWidget: 'text' as const },
            },
            submitAction: { kind: 'api' as const, method: 'POST' as const, path: 'query', bodyTemplate: { q: '{{form.q}}' } },
          },
        ],
      },
    }
    const okRes = B.validateSduiViewSpecClient(okSpec)
    assert.equal(okRes.ok, true, okRes.issues.join('; '))

    // Unsafe raw HTML & unsafe image sources rejected
    assert.equal(
      B.validateSduiViewSpecClient({
        schemaVersion: 'sdui/1',
        root: { type: 'Markdown', value: 'Hi <script>alert(1)</script>' },
      }).ok,
      false,
    )
    assert.equal(B.resolveWhitelistedSduiImagePath('demo.x', { blobPath: 'https://evil.test/x.png' }, {}), null)
    assert.equal(B.resolveWhitelistedSduiImagePath('demo.x', { blobPath: 'javascript:alert(1)' }, {}), null)
    assert.equal(B.resolveWhitelistedSduiImagePath('demo.x', { blobPath: '../other/b1' }, {}), null)
    assert.equal(
      B.resolveWhitelistedSduiImagePath('demo.x', { blobPath: 'blobs/b1.png' }, {}),
      '/api/v1/plugins/demo.x/blobs/b1.png',
    )
    assert.equal(
      B.resolveWhitelistedSduiImagePath('demo.x', { attachmentId: 'att_123' }, {}),
      '/api/v1/attachments/att_123',
    )

    // JSONPath & template interpolation
    assert.equal(B.resolveJsonPath({ a: { b: 42 } }, '$.a.b'), 42)
    assert.equal(B.resolveJsonPath({ a: 1 }, '$.__proto__.polluted'), undefined)
    assert.equal(B.interpolateSduiString('Item $.id (:tab)', { id: '42' }, { tab: 'info' }), 'Item 42 (info)')
    assert.deepEqual(
      B.resolveSduiTemplateObject({ name: '$.title', id: '$.id' }, { id: 'p1', title: 'Alpha' }, { extra: true }),
      { extra: true, name: 'Alpha', id: 'p1' },
    )

    // Adversarial runtime-interpolation safety & scheme/prototype checks
    assert.equal(B.isSafeSduiApiPath('items/../../../../admin/wipe'), false)
    assert.equal(B.isSafeSduiApiPath('items/%2e%2e/secret'), false)
    assert.equal(B.isSafeSduiApiPath('//evil.test/api'), false)
    assert.equal(B.isSafeSduiApiPath('items/42'), true)
    assert.equal(B.isSafeSduiNavigateRoute('#//evil.test/phish'), false)
    assert.equal(B.isSafeSduiNavigateRoute('#/docs/..%2fsecret'), false)
    assert.equal(B.isSafeSduiNavigateRoute('java\tscript:alert(1)'), false)
    assert.equal(B.isSafeSduiNavigateRoute('#/p/demo/view?id=1'), true)
    assert.equal(
      B.validateSduiViewSpecClient({
        schemaVersion: 'sdui/1',
        root: { type: 'Markdown', value: '[x](data:image/svg+xml;base64,PHN2Zz4=)' },
      }).ok,
      false,
    )
    assert.equal(
      B.validateSduiViewSpecClient({
        schemaVersion: 'sdui/1',
        root: { type: 'DataList', itemsPath: '$.__proto__.x', itemTemplate: { type: 'Text', value: 'x' } },
      }).ok,
      false,
    )
    assert.equal(
      B.validateSduiViewSpecClient({
        schemaVersion: 'sdui/1',
        root: { type: 'DataList', itemsPath: '$.items', groupBy: 'constructor', itemTemplate: { type: 'Text', value: 'x' } },
      }).ok,
      false,
    )
    assert.equal(
      B.validateSduiViewSpecClient({
        schemaVersion: 'sdui/1',
        root: {
          type: 'Form',
          fields: {
            bad: { type: 'string', title: '<script>alert(1)</script>' },
          },
          submitLabel: 'Go',
          submitAction: { kind: 'api', method: 'POST', path: 'submit' },
        },
      }).ok,
      false,
    )
    assert.equal(B.resolveWhitelistedSduiImagePath('demo.x', { blobPath: 'blobs/%2e%2e/secret' }, {}), null)
    assert.equal(B.resolveWhitelistedSduiImagePath('demo.x', { blobPath: '/etc/passwd' }, {}), null)
  })

  test('SduiRenderer never uses dangerouslySetInnerHTML and SduiPanel re-validates interpolated paths/routes', () => {
    const rendererSrc = readFileSync(resolve(webRoot, 'src/features/plugins/sdui/SduiRenderer.tsx'), 'utf8')
    const codeOnly = rendererSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
    assert.ok(!codeOnly.includes('dangerouslySetInnerHTML'), 'SduiRenderer must NEVER use dangerouslySetInnerHTML')
    for (const prim of B.SDUI_PRIMITIVES) {
      assert.ok(codeOnly.includes(`case '${prim}':`), `SduiRenderer must handle primitive "${prim}"`)
    }
    const panelSrc = readFileSync(resolve(webRoot, 'src/features/plugins/sdui/SduiPanel.tsx'), 'utf8')
    assert.ok(panelSrc.includes('isSafeSduiApiPath(resolvedPath)'), 'SduiPanel must validate interpolated dataEndpoint')
    assert.ok(panelSrc.includes('isSafeSduiApiPath(subPath)'), 'SduiPanel must validate interpolated api action path')
    assert.ok(panelSrc.includes('isSafeSduiNavigateRoute(route)'), 'SduiPanel must validate interpolated navigate route')
  })

  test('disabling anywhere.sources hides Sources from Autonomy sub-cards and Command Palette without crashing', () => {
    B.registerAutonomySubCard({
      id: 'anywhere.sources:extraction-quotas',
      pluginId: 'anywhere.sources',
      title: { zh: '信息源提取策略', en: 'Source extraction policies' },
      order: 10,
    })

    // Enabled by default
    assert.equal(B.isPluginEnabled('anywhere.sources'), true)
    assert.equal(B.getUiContributionsSnapshot().autonomySubCards.length, 1)

    const baseInput = {
      query: 'sources',
      lang: 'en' as const,
      t: (k: string) => k,
      live: true,
      docs: [],
      documentBodies: {},
      sessions: [],
      agents: [],
      todos: [],
      events: [],
      sources: [{ id: 'src_1', name: 'Gmail Sources Feed', kind: 'protocol' as const, state: 'ok' as const, last: '', perDay: 5, screening: false }],
      resolvedTheme: 'light' as const,
    }
    const enabledCmds = B.buildCommandItems(baseInput)
    assert.ok(enabledCmds.items.some((i) => i.id === 'nav:sources'))
    assert.ok(enabledCmds.items.some((i) => i.id === 'nav:settings:sources'))
    assert.ok(enabledCmds.items.some((i) => i.id === 'source:src_1'))

    // Now simulate disabling `anywhere.sources` from Hub
    B.setPluginsUiState({
      enabledPluginIds: ['anywhere.reports'],
      disabledPluginIds: ['anywhere.sources'],
    })
    assert.equal(B.isPluginEnabled('anywhere.sources'), false)
    assert.equal(B.getUiContributionsSnapshot().autonomySubCards.length, 0)

    const disabledCmds = B.buildCommandItems(baseInput)
    assert.ok(!disabledCmds.items.some((i) => i.id === 'nav:sources'), 'nav:sources must hide when anywhere.sources disabled')
    assert.ok(!disabledCmds.items.some((i) => i.id === 'nav:settings:sources'), 'settings:sources must hide when anywhere.sources disabled')
    assert.ok(!disabledCmds.items.some((i) => i.id === 'source:src_1'), 'source hits must hide when anywhere.sources disabled')
  })
})
