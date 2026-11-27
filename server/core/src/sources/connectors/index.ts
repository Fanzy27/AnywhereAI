import type { CloudConnector } from './types.ts'
import { wechatClawbotConnector } from './wechat-clawbot.ts'
import { feishuConnector } from './feishu.ts'
import { imapConnector } from './imap.ts'
import { gmailOAuthConnector } from './gmail-oauth.ts'
import { outlookOAuthConnector } from './outlook-oauth.ts'
import { telegramConnector } from './telegram.ts'
import { slackConnector } from './slack.ts'
import { discordConnector } from './discord.ts'

export * from './types.ts'
export { ClawbotLoginStore, wechatClawbotConnector, parseClawbotMessages } from './wechat-clawbot.ts'
export { feishuConnector, encodeFeishuFrame, decodeFeishuFrame, extractFeishuMessageText } from './feishu.ts'
export { imapConnector, parseRfc822, decodeImapUtf7, decodeRfc2047 } from './imap.ts'
export { gmailOAuthConnector, extractGmailBody } from './gmail-oauth.ts'
export { outlookOAuthConnector } from './outlook-oauth.ts'
export { telegramConnector } from './telegram.ts'
export { slackConnector } from './slack.ts'
export { discordConnector } from './discord.ts'

const REGISTRY = new Map<string, CloudConnector>([
  [wechatClawbotConnector.provider, wechatClawbotConnector],
  [feishuConnector.provider, feishuConnector],
  ['feishu_oauth', feishuConnector],
  [imapConnector.provider, imapConnector],
  [gmailOAuthConnector.provider, gmailOAuthConnector],
  [outlookOAuthConnector.provider, outlookOAuthConnector],
  [telegramConnector.provider, telegramConnector],
  [slackConnector.provider, slackConnector],
  ['slack_oauth', slackConnector],
  [discordConnector.provider, discordConnector],
  ['discord_oauth', discordConnector],
])

export function getCloudConnector(provider: string): CloudConnector | undefined {
  return REGISTRY.get(provider)
}

export function isCloudConnectorProvider(provider: string): boolean {
  return REGISTRY.has(provider)
}
