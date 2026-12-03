import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')

let cachedMod: Promise<typeof import('../src/pages/docs/LiveDoc.tsx')> | undefined
function loadLiveDocModule() {
  cachedMod ??= (async () => {
    const out = await build({
      entryPoints: [resolve(webDir, 'src/pages/docs/LiveDoc.tsx')],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'node',
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-ui-deps',
          setup(b) {
            b.onResolve({ filter: /\.(css|svg)(\?.*)?$/ }, (args) => ({ path: args.path, namespace: 'stub-cjs' }))
            b.onResolve({ filter: /^(react|react-dom|lucide-react)(\/.*)?$/ }, (args) => ({ path: args.path, namespace: 'stub-cjs' }))
            b.onResolve({ filter: /^\.\.\/\.\.\/(ui|lib\/i18n|lib\/store|features\/live\/docSync|lib\/api\/attachments|lib\/api\/docAssets)|^\.\/markdown$/ }, (args) => ({ path: args.path, namespace: 'stub-cjs' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-cjs' }, () => ({
              contents: `
                const fn = (...args) => (typeof args[0] === 'function' ? args[0] : null);
                module.exports = {
                  __esModule: true,
                  default: fn,
                  forwardRef: fn,
                  useCallback: fn,
                  useEffect: fn,
                  useImperativeHandle: fn,
                  useLayoutEffect: fn,
                  useMemo: fn,
                  useRef: fn,
                  useState: fn,
                  useSyncExternalStore: fn,
                  jsx: fn,
                  jsxs: fn,
                  Fragment: Symbol('Fragment'),
                  docSync: {},
                  Button: fn,
                  cx: fn,
                  Loader2: fn,
                  AlertTriangle: fn,
                  Check: fn,
                  X: fn,
                  useT: fn,
                  useStore: fn,
                  MdBlocks: fn,
                  bodyStart: fn,
                  parseLines: fn,
                  extractFilesFromDataTransfer: fn,
                  inferAttachmentMediaType: fn,
                  isImageFile: fn,
                  uploadDocAsset: fn,
                };
              `,
              loader: 'js',
            }))
          },
        },
      ],
    })
    return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<
      typeof import('../src/pages/docs/LiveDoc.tsx')
    >
  })()
  return cachedMod
}

test('LiveDoc applyLiveToggleTask: toggling a todo BELOW an expanded active block translates shifted line coordinates and preserves toggle across subsequent typing', async () => {
  const { applyLiveToggleTask, computeActiveEdges } = await loadLiveDocModule()

  // Original document (frozen `draft` state used to render `pre` and `post`):
  // 0: # Title
  // 1:
  // 2: Paragraph A   <-- active block opened at from=2, origLen=1
  // 3:
  // 4: - [ ] Task 1 <!-- todo:t1 -->
  // 5: - [ ] Task 2 <!-- todo:t2 -->
  const origLines = [
    '# Title',
    '',
    'Paragraph A',
    '',
    '- [ ] Task 1 <!-- todo:t1 -->',
    '- [ ] Task 2 <!-- todo:t2 -->',
  ]
  const initialEdges = computeActiveEdges(origLines, 2, 1)
  assert.equal(initialEdges.after, '\n- [ ] Task 1 <!-- todo:t1 -->\n- [ ] Task 2 <!-- todo:t2 -->')

  // User types two extra lines inside Paragraph A (active.len becomes 3, while frozen `draft` still has origLen=1).
  const editedActiveLines = ['Paragraph A line 1', 'Paragraph A line 2', 'Paragraph A line 3']
  const draftRefAfterTyping = [initialEdges.before, ...editedActiveLines, initialEdges.after].join('\n')

  // User clicks Task 1 checkbox in `post`, whose rendered line number is 4 (in frozen `draft` coordinates).
  // In draftRefAfterTyping, Task 1 is actually at index 6 (= 4 + (3 - 1))!
  const toggled = applyLiveToggleTask(draftRefAfterTyping, 4, { from: 2, len: 3, origLen: 1 })
  assert.equal(toggled.changed, true)
  if (!toggled.changed) return

  assert.equal(toggled.targetLine, 6)
  assert.equal(toggled.nextOrigLen, 3, 'origLen must sync to active.len so post does not duplicate active lines')
  assert.ok(toggled.nextDraft.includes('- [x] Task 1 <!-- todo:t1 -->'), 'Task 1 must be checked')
  assert.ok(toggled.nextDraft.includes('- [ ] Task 2 <!-- todo:t2 -->'), 'Task 2 must remain unchecked')
  assert.ok(toggled.nextEdges !== null)

  // Simulate another keystroke in the still-open textarea using the updated activeEdgesRef:
  // Previously stale edges.after reverted Task 1 back to `[ ]`!
  const editedAgain = ['Paragraph A line 1!', 'Paragraph A line 2', 'Paragraph A line 3']
  const draftAfterMoreTyping = [
    ...(toggled.nextEdges!.hasBefore ? [toggled.nextEdges!.before] : []),
    ...editedAgain,
    ...(toggled.nextEdges!.hasAfter ? [toggled.nextEdges!.after] : []),
  ].join('\n')

  assert.ok(draftAfterMoreTyping.includes('Paragraph A line 1!'), 'new keystroke preserved')
  assert.ok(draftAfterMoreTyping.includes('- [x] Task 1 <!-- todo:t1 -->'), 'toggled checkbox MUST survive subsequent keystrokes in open textarea')
})

test('LiveDoc applyLiveToggleTask: toggling a todo ABOVE an active block updates edges.before so subsequent typing does not revert it', async () => {
  const { applyLiveToggleTask } = await loadLiveDocModule()

  const draft = [
    '# Title',
    '- [ ] Pre Task <!-- todo:t0 -->',
    '',
    'Active paragraph edited',
    'Second line of active paragraph',
  ].join('\n')

  const toggled = applyLiveToggleTask(draft, 1, { from: 3, len: 2, origLen: 1 })
  assert.equal(toggled.changed, true)
  if (!toggled.changed) return

  assert.equal(toggled.targetLine, 1)
  assert.equal(toggled.nextOrigLen, 2)
  assert.ok(toggled.nextEdges?.before.includes('- [x] Pre Task <!-- todo:t0 -->'))

  // Subsequent keystroke in active block must keep Pre Task checked
  const afterKeystroke = [
    toggled.nextEdges!.before,
    'Active paragraph edited again',
    'Second line of active paragraph',
  ].join('\n')
  assert.ok(afterKeystroke.includes('- [x] Pre Task <!-- todo:t0 -->'))
  assert.ok(afterKeystroke.includes('Active paragraph edited again'))
})
