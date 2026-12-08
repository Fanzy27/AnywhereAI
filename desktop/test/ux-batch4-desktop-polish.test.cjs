'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { buildAppMenuTemplate } = require('../src/main.cjs')

test('SHELL-05 Batch 4: bilingual Electron menu includes Help > Keyboard Shortcuts (Cmd+/) and View > Toggle Right Workbench (Cmd+Shift+B)', () => {
  for (const lang of ['zh', 'en']) {
    const called = []
    const tpl = buildAppMenuTemplate({
      mac: true,
      lang,
      dev: false,
      actions: {
        toggleInspector: () => called.push('inspector'),
        openShortcuts: () => called.push('shortcuts'),
      },
    })
    const items = tpl.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : []))
    const byAccel = new Map(items.filter((i) => i.accelerator).map((i) => [i.accelerator, i]))

    assert.ok(byAccel.has('CommandOrControl+Shift+B'), `${lang} View menu must include Toggle Right Workbench (Cmd+Shift+B)`)
    assert.ok(byAccel.has('CommandOrControl+/'), `${lang} Help menu must include Keyboard Shortcuts (Cmd+/)`)

    byAccel.get('CommandOrControl+Shift+B').click()
    byAccel.get('CommandOrControl+/').click()
    assert.deepEqual(called, ['inspector', 'shortcuts'])
  }
})

test('SHELL-05 Batch 4: Desktop Pet & Tray Popover wire native context-menu and bilingual primary routes', () => {
  const petSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'desktop-pet.cjs'), 'utf8')
  const traySrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'tray-popover.cjs'), 'utf8')
  assert.ok(petSrc.includes("petWin.webContents.on('context-menu'"), 'Desktop Pet window must bind native context-menu')
  assert.ok(traySrc.includes("trayWin.webContents.on('context-menu'"), 'Tray Popover window must bind native context-menu')
  assert.ok(traySrc.includes("#/chat") && traySrc.includes("#/docs"), 'Tray right-click menu must include Chat and Docs shortcuts')
})
