import test from 'node:test'
import assert from 'node:assert/strict'
import zhSources from '../src/i18n/zh/sources.ts'
import enSources from '../src/i18n/en/sources.ts'
import type { SourceKind } from '../src/lib/api/sources.ts'
import {
  detectImapPresetFromEmail,
  diagnoseConnectorError,
  isInboxSubject,
  isMailSource,
  providerGuideSteps,
  supportsAllMode,
  targetIdGuidance,
} from '../src/pages/sources/sourceGuidance.ts'

test('sourceGuidance detects email presets and defaults mail/bot sources to all-mode', () => {
  assert.equal(supportsAllMode('email', 'imap'), true)
  assert.equal(supportsAllMode('email', 'gmail_oauth'), true)
  assert.equal(supportsAllMode('outlook', 'outlook_oauth'), true)
  assert.equal(supportsAllMode('wechat', 'wechat_clawbot'), true)
  assert.equal(supportsAllMode('telegram', 'telegram_bot'), true)
  assert.equal(supportsAllMode('wechat', 'wechat_weflow'), false)
  assert.equal(supportsAllMode('feishu', 'feishu_app'), false)
  assert.equal(supportsAllMode('slack', 'slack_oauth'), false)

  assert.equal(isMailSource('email', 'imap'), true)
  assert.equal(isMailSource('outlook', 'outlook_oauth'), true)
  assert.equal(isMailSource('feishu', 'feishu_oauth'), false)

  assert.deepEqual(detectImapPresetFromEmail('Alice@gmail.com'), { presetId: 'gmail' })
  assert.deepEqual(detectImapPresetFromEmail('user@foxmail.com'), { presetId: 'qq' })
  assert.deepEqual(detectImapPresetFromEmail('bob@163.com'), { presetId: 'netease163' })
  assert.deepEqual(detectImapPresetFromEmail('carol@icloud.com'), { presetId: 'icloud' })
  assert.deepEqual(detectImapPresetFromEmail('dave@fastmail.com'), { presetId: 'fastmail' })
  assert.deepEqual(detectImapPresetFromEmail('eve@outlook.com'), { outlookNotice: true })
  assert.deepEqual(detectImapPresetFromEmail('work@company.org'), {})

  assert.equal(isInboxSubject({ id: 'gmail:label:INBOX', label: 'INBOX' }), true)
  assert.equal(isInboxSubject({ id: 'email:folder:INBOX', label: 'INBOX' }), true)
  assert.equal(isInboxSubject({ id: 'outlook:folder:abc', label: 'Inbox' }), true)
  assert.equal(isInboxSubject({ id: 'email:folder:Sent', label: 'Sent' }), false)
})

test('sourceGuidance exposes direct official links and valid i18n keys for all providers and target types', () => {
  const zh = zhSources as Record<string, string>
  const en = enSources as Record<string, string>

  const gmailSteps = providerGuideSteps('imap', { imapPresetId: 'gmail' })
  assert.ok(gmailSteps.some((s) => s.link?.url === 'https://myaccount.google.com/apppasswords'))
  assert.ok(gmailSteps.some((s) => s.link?.url === 'https://myaccount.google.com/signinoptions/two-step-verification'))

  const checkSteps = (steps: ReturnType<typeof providerGuideSteps>) => {
    for (const s of steps) {
      assert.ok(zh[s.textKey], `missing zh key ${s.textKey}`)
      assert.ok(en[s.textKey], `missing en key ${s.textKey}`)
      if (s.link) {
        assert.ok(s.link.url.startsWith('https://'))
        assert.ok(zh[s.link.labelKey], `missing zh link key ${s.link.labelKey}`)
        assert.ok(en[s.link.labelKey], `missing en link key ${s.link.labelKey}`)
      }
    }
  }

  for (const preset of ['gmail', 'qq', 'netease163', 'icloud', 'fastmail', 'custom'] as const) {
    checkSteps(providerGuideSteps('imap', { imapPresetId: preset }))
  }
  checkSteps(providerGuideSteps('wechat_weflow'))
  checkSteps(providerGuideSteps('feishu_app', { feishuRegion: 'feishu' }))
  checkSteps(providerGuideSteps('feishu_app', { feishuRegion: 'lark' }))
  checkSteps(providerGuideSteps('telegram_bot'))
  checkSteps(providerGuideSteps('slack_socket'))
  checkSteps(providerGuideSteps('discord_bot'))
  checkSteps(providerGuideSteps('external_bridge'))

  const kinds: SourceKind[] = ['email', 'outlook', 'feishu', 'slack', 'discord', 'telegram', 'wechat', 'meeting', 'webhook']
  for (const k of kinds) {
    const g = targetIdGuidance(k)
    assert.ok(g.placeholder.length > 0, `placeholder missing for ${k}`)
    assert.ok(zh[g.hintKey], `missing zh hint ${g.hintKey}`)
    assert.ok(en[g.hintKey], `missing en hint ${g.hintKey}`)
    assert.ok(zh[g.labelPlaceholderKey], `missing zh labelPh ${g.labelPlaceholderKey}`)
    assert.ok(en[g.labelPlaceholderKey], `missing en labelPh ${g.labelPlaceholderKey}`)
  }
  assert.equal(targetIdGuidance('email', 'gmail_oauth').placeholder, 'gmail:label:INBOX')

  const diagKeys = [
    diagnoseConnectorError({ provider: 'imap', imapPresetId: 'gmail', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'imap', imapPresetId: 'gmail', errorCode: 'E_CONNECTOR_UNAVAILABLE' }),
    diagnoseConnectorError({ provider: 'imap', imapPresetId: 'qq', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'imap', imapPresetId: 'icloud', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'wechat_weflow', errorCode: 'E_DEVICE_OFFLINE' }),
    diagnoseConnectorError({ provider: 'telegram_bot', errorCode: 'E_CONNECTOR_CONFIG' }),
    diagnoseConnectorError({ provider: 'discord_bot', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'slack_socket', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'feishu_app', errorCode: 'E_CONNECTOR_CONFIG' }),
  ]
  for (const k of diagKeys) {
    assert.ok(k && zh[k] && en[k], `missing diag key ${k}`)
  }
})
