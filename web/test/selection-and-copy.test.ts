import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const platformDir = resolve(webDir, '..')

async function loadTs<T = Record<string, any>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(webDir, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

type Listener = (event: any) => void

function makeEventTarget() {
  const listeners = new Map<string, Set<Listener>>()
  return {
    addEventListener(type: string, fn: Listener) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type: string, event: any) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
    },
  }
}

test('isCopyShortcutEvent matches Cmd+C on macOS, Ctrl+C elsewhere, IME KeyC, and avoids Dvorak Cmd+J', async () => {
  const { isCopyShortcutEvent } = await loadTs<typeof import('../src/lib/clipboard.ts')>('src/lib/clipboard.ts')

  const base = { key: 'c', code: 'KeyC', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false }
  assert.equal(isCopyShortcutEvent({ ...base, metaKey: true }, true), true)
  assert.equal(isCopyShortcutEvent({ ...base, key: 'C', metaKey: true }, true), true)
  assert.equal(isCopyShortcutEvent({ ...base, ctrlKey: true }, true), false)
  assert.equal(isCopyShortcutEvent({ ...base, ctrlKey: true }, false), true)
  assert.equal(isCopyShortcutEvent({ ...base, metaKey: true }, false), false)
  // IME / non-Latin layout on physical C key
  assert.equal(isCopyShortcutEvent({ ...base, key: 'Process', code: 'KeyC', metaKey: true }, true), true)
  assert.equal(isCopyShortcutEvent({ ...base, key: 'с', code: 'KeyC', ctrlKey: true }, false), true)
  // Dvorak Cmd+J has key='j' on physical KeyC — must NOT be mistaken for copy
  assert.equal(isCopyShortcutEvent({ ...base, key: 'j', code: 'KeyC', metaKey: true }, true), false)
  // Modifiers / repeat guard
  assert.equal(isCopyShortcutEvent({ ...base, metaKey: true, altKey: true }, true), false)
  assert.equal(isCopyShortcutEvent({ ...base, metaKey: true, shiftKey: true }, true), false)
  assert.equal(isCopyShortcutEvent({ ...base, metaKey: true, repeat: true }, true), false)
})

function stubNavigator(val: { platform?: string; userAgent?: string }): () => void {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { value: val, configurable: true, writable: true })
  return () => {
    if (prevDesc) Object.defineProperty(globalThis, 'navigator', prevDesc)
    else delete (globalThis as any).navigator
  }
}

test('installGlobalCopyShortcut copies DOM selection when focused input is collapsed and falls back when native copy does not fire', async () => {
  const copied: string[] = []
  const origWindow = (globalThis as any).window
  const origDocument = (globalThis as any).document
  const origElement = (globalThis as any).Element
  const restoreNavigator = stubNavigator({ platform: 'MacIntel', userAgent: 'Macintosh' })

  const docTarget = makeEventTarget()
  const winTarget = makeEventTarget()
  let activeElement: any = null
  let domSelectionText = ''

  const fakeDoc: any = {
    get activeElement() { return activeElement },
    defaultView: null,
    getSelection: () => ({ isCollapsed: domSelectionText.length === 0, toString: () => domSelectionText }),
    addEventListener: docTarget.addEventListener,
    removeEventListener: docTarget.removeEventListener,
  }
  const fakeWin: any = {
    document: fakeDoc,
    aaNative: { writeClipboard: (t: string) => { copied.push(t) } },
    getSelection: () => ({ isCollapsed: domSelectionText.length === 0, toString: () => domSelectionText }),
    addEventListener: winTarget.addEventListener,
    removeEventListener: winTarget.removeEventListener,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }
  fakeDoc.defaultView = fakeWin

  class FakeElement {
    closest() { return null }
  }

  ;(globalThis as any).window = fakeWin
  ;(globalThis as any).document = fakeDoc
  ;(globalThis as any).Element = FakeElement

  try {
    const { installGlobalCopyShortcut, readSelectedText } = await loadTs<typeof import('../src/lib/clipboard.ts')>('src/lib/clipboard.ts')
    const dispose = installGlobalCopyShortcut(fakeWin)

    // Case 1: textarea holds focus with collapsed caret, while page DOM has selected text
    activeElement = { tagName: 'TEXTAREA', value: 'draft text', selectionStart: 3, selectionEnd: 3 }
    domSelectionText = '选中的回复内容'
    assert.equal(readSelectedText(fakeDoc), '选中的回复内容')

    let prevented = false
    winTarget.dispatch('keydown', {
      key: 'c', code: 'KeyC', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false,
      defaultPrevented: false, target: new FakeElement(),
      preventDefault() { prevented = true; this.defaultPrevented = true },
    })
    assert.equal(prevented, true)
    assert.deepEqual(copied, ['选中的回复内容'])

    // Case 2: macOS Edit->Copy fires DOM `copy` directly while textarea caret is collapsed
    copied.length = 0
    const clipWrites: Array<[string, string]> = []
    let copyPrevented = false
    docTarget.dispatch('copy', {
      defaultPrevented: false,
      clipboardData: { setData: (k: string, v: string) => clipWrites.push([k, v]) },
      preventDefault() { copyPrevented = true; this.defaultPrevented = true },
    })
    assert.equal(copyPrevented, true)
    assert.deepEqual(clipWrites, [['text/plain', '选中的回复内容']])
    assert.deepEqual(copied, ['选中的回复内容'])

    // Case 3: normal DOM selection + keydown where native copy does NOT fire → fallback copies
    copied.length = 0
    activeElement = null
    domSelectionText = 'fallback selected text'
    winTarget.dispatch('keydown', {
      key: 'c', code: 'KeyC', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false,
      defaultPrevented: false, target: new FakeElement(),
      preventDefault() { this.defaultPrevented = true },
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(copied, ['fallback selected text'])

    // Case 4: normal DOM selection + keydown followed synchronously by native copy → no duplicate override
    copied.length = 0
    domSelectionText = 'native rich selection'
    winTarget.dispatch('keydown', {
      key: 'c', code: 'KeyC', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false,
      defaultPrevented: false, target: new FakeElement(),
      preventDefault() { this.defaultPrevented = true },
    })
    docTarget.dispatch('copy', {
      defaultPrevented: false,
      clipboardData: { setData: () => {} },
      preventDefault() { this.defaultPrevented = true },
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(copied, [])

    dispose()
  } finally {
    ;(globalThis as any).window = origWindow
    ;(globalThis as any).document = origDocument
    ;(globalThis as any).Element = origElement
    restoreNavigator()
  }
})

test('bindXtermCopyShortcut copies selected terminal output on Cmd+C and DOM copy, preserving Ctrl+C SIGINT when unselected', async () => {
  const copied: string[] = []
  const origWindow = (globalThis as any).window
  const restoreNavigator = stubNavigator({ platform: 'Linux', userAgent: 'Linux' })

  ;(globalThis as any).window = { aaNative: { writeClipboard: (t: string) => { copied.push(t) } } }

  try {
    const { bindXtermCopyShortcut } = await loadTs<typeof import('../src/lib/clipboard.ts')>('src/lib/clipboard.ts')
    let keyHandler: ((e: KeyboardEvent) => boolean) | undefined
    let selection = ''
    const hostTarget = makeEventTarget()

    const unbind = bindXtermCopyShortcut(
      {
        hasSelection: () => selection.length > 0,
        getSelection: () => selection,
        attachCustomKeyEventHandler: (fn) => { keyHandler = fn },
      },
      hostTarget as unknown as HTMLElement,
    )
    assert.ok(keyHandler)

    // Without selection, Ctrl+C passes through to PTY as SIGINT
    assert.equal(keyHandler!({
      type: 'keydown', key: 'c', code: 'KeyC', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false,
      preventDefault() {},
    } as unknown as KeyboardEvent), true)
    assert.deepEqual(copied, [])

    // With selection, Ctrl+C copies selection and intercepts xterm SIGINT
    selection = 'npm run build'
    let prevented = false
    assert.equal(keyHandler!({
      type: 'keydown', key: 'c', code: 'KeyC', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false,
      preventDefault() { prevented = true },
    } as unknown as KeyboardEvent), false)
    assert.equal(prevented, true)
    assert.deepEqual(copied, ['npm run build'])

    // DOM copy event (macOS Electron Edit->Copy) copies xterm selection
    copied.length = 0
    const clipWrites: Array<[string, string]> = []
    hostTarget.dispatch('copy', {
      clipboardData: { setData: (k: string, v: string) => clipWrites.push([k, v]) },
      preventDefault() {},
    })
    assert.deepEqual(clipWrites, [['text/plain', 'npm run build']])
    assert.deepEqual(copied, ['npm run build'])

    unbind()
  } finally {
    ;(globalThis as any).window = origWindow
    restoreNavigator()
  }
})

test('selection CSS tokens, user copy button markup, and desktop pet/tray copy hooks are wired cleanly', () => {
  const tokensCss = readFileSync(resolve(webDir, 'src/styles/tokens.css'), 'utf8')
  const baseCss = readFileSync(resolve(webDir, 'src/styles/base.css'), 'utf8')
  const dshThemeCss = readFileSync(resolve(webDir, 'src/features/chat/dsh-theme.css'), 'utf8')
  const rowTsx = readFileSync(resolve(webDir, 'src/features/orca-chat/OrcaMessageRow.tsx'), 'utf8')
  const optimisticTsx = readFileSync(resolve(webDir, 'src/features/chat/OptimisticSend.tsx'), 'utf8')
  const mainTsx = readFileSync(resolve(webDir, 'src/main.tsx'), 'utf8')
  const petCjs = readFileSync(resolve(platformDir, 'desktop/src/desktop-pet.cjs'), 'utf8')
  const trayCjs = readFileSync(resolve(platformDir, 'desktop/src/tray-popover.cjs'), 'utf8')

  assert.match(tokensCss, /--selection-bg:\s*rgba\(0,\s*122,\s*255,\s*0\.13\)/)
  assert.match(tokensCss, /--selection-bg:\s*rgba\(64,\s*156,\s*255,\s*0\.26\)/)
  assert.match(baseCss, /::selection\s*\{\s*background:\s*var\(--selection-bg/)
  assert.doesNotMatch(baseCss, /var\(--terra\)/)
  assert.match(dshThemeCss, /--dsw-alias-bg-document-selection:\s*var\(--selection-bg/)
  assert.match(rowTsx, /className="cx-user-actions"/)
  assert.match(rowTsx, /testId="user-copy-btn"/)
  assert.match(optimisticTsx, /className="cx-user-actions"/)
  assert.match(mainTsx, /installGlobalCopyShortcut\(\)/)
  assert.match(petCjs, /aa:pet-win:copy-selection/)
  assert.match(trayCjs, /trayWin\.webContents\.copy\(\)/)
})
