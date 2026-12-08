const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  shouldHideMainWindowOnClose,
  buildAppMenuTemplate,
  buildEditableContextMenuTemplate,
} = require('../src/main.cjs')

test('SHELL-01: macOS and tray-backed windows hide on close instead of destroying unless quitting', () => {
  assert.equal(shouldHideMainWindowOnClose({ platform: 'darwin', quitting: false, hasTray: false }), true)
  assert.equal(shouldHideMainWindowOnClose({ platform: 'darwin', quitting: false, hasTray: true }), true)
  assert.equal(shouldHideMainWindowOnClose({ platform: 'darwin', quitting: true, hasTray: true }), false)

  assert.equal(shouldHideMainWindowOnClose({ platform: 'win32', quitting: false, hasTray: true }), true)
  assert.equal(shouldHideMainWindowOnClose({ platform: 'win32', quitting: false, hasTray: false }), false)
  assert.equal(shouldHideMainWindowOnClose({ platform: 'linux', quitting: true, hasTray: true }), false)
})

test('SHELL-01: bilingual application menu exposes Cmd+, Cmd+N Cmd+J Cmd+\\ and Cmd+[/]', () => {
  for (const lang of ['zh', 'en']) {
    const called = []
    const tpl = buildAppMenuTemplate({
      mac: true,
      lang,
      dev: false,
      actions: {
        openSettings: () => called.push('settings'),
        newConversation: () => called.push('new'),
        toggleSidebar: () => called.push('sidebar'),
        goBack: () => called.push('back'),
        goForward: () => called.push('forward'),
      },
    })
    const items = tpl.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : []))
    const byAccel = new Map(items.filter((i) => i.accelerator).map((i) => [i.accelerator, i]))

    for (const accel of [
      'CommandOrControl+,',
      'CommandOrControl+N',
      'CommandOrControl+J',
      'CommandOrControl+\\',
      'CommandOrControl+[',
      'CommandOrControl+]',
    ]) {
      assert.ok(byAccel.has(accel), `${lang} menu must include ${accel}`)
    }
    byAccel.get('CommandOrControl+,').click()
    byAccel.get('CommandOrControl+N').click()
    byAccel.get('CommandOrControl+\\').click()
    byAccel.get('CommandOrControl+[').click()
    byAccel.get('CommandOrControl+]').click()
    assert.deepEqual(called, ['settings', 'new', 'sidebar', 'back', 'forward'])
  }
})

test('SHELL-01: context menu supports non-editable links & images while preserving editable roles', () => {
  const editableMac = buildEditableContextMenuTemplate({ isEditable: true, editFlags: { canCut: true, canCopy: true } }, { mac: true })
  assert.deepEqual(
    editableMac.map((x) => x.role || x.type),
    ['cut', 'copy', 'paste', 'pasteAndMatchStyle', 'separator', 'selectAll'],
  )

  const copied = []
  const opened = []
  let copiedImg = 0
  const linkAndImg = buildEditableContextMenuTemplate(
    { isEditable: false, selectionText: 'hello', linkURL: 'https://example.com', mediaType: 'image', editFlags: { canCopy: true } },
    { mac: true, lang: 'zh', onCopyText: (u) => copied.push(u), onOpenLink: (u) => opened.push(u), onCopyImage: () => { copiedImg += 1 } },
  )
  assert.equal(linkAndImg[0].role, 'copy')
  const copyLinkItem = linkAndImg.find((i) => i.label === '复制链接地址')
  const openLinkItem = linkAndImg.find((i) => i.label === '在浏览器中打开')
  const copyImgItem = linkAndImg.find((i) => i.label === '复制图片')
  assert.ok(copyLinkItem && openLinkItem && copyImgItem)
  copyLinkItem.click()
  openLinkItem.click()
  copyImgItem.click()
  assert.deepEqual(copied, ['https://example.com'])
  assert.deepEqual(opened, ['https://example.com'])
  assert.equal(copiedImg, 1)

  // javascript: URLs must be rejected
  const unsafe = buildEditableContextMenuTemplate(
    { isEditable: false, linkURL: 'javascript:alert(1)' },
    { mac: true, lang: 'en' },
  )
  assert.equal(unsafe.length, 0)
})
