/**
 * Third-party brand marks for the agents, model providers, device platforms and sources the platform connects to.
 * They identify an integration (nominative use); they are never recoloured or redrawn beyond the vendor's own
 * single-colour variant. Sources (see NOTICE):
 *   - AI brands (Claude, Codex, DeepSeek, OpenAI, Anthropic) and Microsoft: @lobehub/icons-static-svg 1.106.0 (MIT)
 *   - platforms, messaging and mail (Apple, Android, Linux, WeChat, Obsidian, Gmail, Google, Discord, Telegram, QQ, WhatsApp,
 *     iMessage): simple-icons 16.38.1 (CC0-1.0)
 *   - Slack: gilbarbara/logos `slack-icon` via @iconify-json/logos 1.2.21 (CC0-1.0); mono = the same paths in currentColor
 *   - Feishu / Lark (the current bird mark, line style) and Windows (line style): ByteDance IconPark `new-lark`, `windows`
 *     via @iconify-json/icon-park 1.2.4 (Apache-2.0)
 *   - DingTalk and WeCom: Ant Design Icons `dingtalk-outlined`, `wechat-work-outlined` via @iconify-json/ant-design 1.2.5 (MIT)
 * Trademarks belong to their owners. The web platform keeps a generic icon. Our own agents (Chief, platform Bots) use the AnywhereAI mark, not a vendor's.
 */
import type { CSSProperties } from 'react'
import type { LucideIcon } from 'lucide-react'
import anywhereColor from './brands/anywhere-color.svg?raw'
import anywhere from './brands/anywhere.svg?raw'
import claudeColor from './brands/claude-color.svg?raw'
import claude from './brands/claude.svg?raw'
import codexColor from './brands/codex-color.svg?raw'
import codex from './brands/codex.svg?raw'
import deepseekColor from './brands/deepseek-color.svg?raw'
import deepseek from './brands/deepseek.svg?raw'
import openai from './brands/openai.svg?raw'
import anthropic from './brands/anthropic.svg?raw'
import apple from './brands/apple.svg?raw'
import android from './brands/android.svg?raw'
import linux from './brands/linux.svg?raw'
import wechat from './brands/wechat.svg?raw'
import feishu from './brands/feishu.svg?raw'
import windows from './brands/windows.svg?raw'
import obsidian from './brands/obsidian.svg?raw'
import gmail from './brands/gmail.svg?raw'
import google from './brands/google.svg?raw'
import microsoft from './brands/microsoft.svg?raw'
import slack from './brands/slack.svg?raw'
import slackColor from './brands/slack-color.svg?raw'
import discord from './brands/discord.svg?raw'
import telegram from './brands/telegram.svg?raw'
import qq from './brands/qq.svg?raw'
import whatsapp from './brands/whatsapp.svg?raw'
import imessage from './brands/imessage.svg?raw'
import dingtalk from './brands/dingtalk.svg?raw'
import wecom from './brands/wecom.svg?raw'
import cursor from './brands/cursor.svg?raw'
import gemini from './brands/gemini.svg?raw'
import copilot from './brands/copilot.svg?raw'
import opencode from './brands/opencode.svg?raw'
import kimi from './brands/kimi.svg?raw'
import qwen from './brands/qwen.svg?raw'
import cline from './brands/cline.svg?raw'
import mistral from './brands/mistral.svg?raw'
import jetbrains from './brands/jetbrains.svg?raw'
import minimax from './brands/minimax.svg?raw'
import codebuddy from './brands/codebuddy.svg?raw'

const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')

export type Brand = 'anywhere' | 'claude' | 'codex' | 'deepseek' | 'openai' | 'anthropic' | 'apple' | 'android' | 'linux' | 'wechat' | 'feishu' | 'windows' | 'obsidian'
  | 'gmail' | 'google' | 'microsoft' | 'slack' | 'discord' | 'telegram' | 'qq' | 'whatsapp' | 'imessage' | 'dingtalk' | 'wecom'
  | 'cursor' | 'gemini' | 'copilot' | 'opencode' | 'kimi' | 'qwen' | 'cline' | 'mistral' | 'jetbrains' | 'minimax' | 'codebuddy'

/** `mono` follows `currentColor` (avatars, dark mode); `color` is the vendor's own colour mark where one exists. */
const SVG: Record<Brand, { mono: string; color?: string }> = {
  anywhere: { mono: anywhere, color: anywhereColor },
  claude: { mono: claude, color: claudeColor },
  codex: { mono: codex, color: codexColor },
  deepseek: { mono: deepseek, color: deepseekColor },
  openai: { mono: openai },
  anthropic: { mono: anthropic },
  apple: { mono: apple },
  android: { mono: android },
  linux: { mono: linux },
  wechat: { mono: wechat },
  feishu: { mono: feishu },
  windows: { mono: windows },
  obsidian: { mono: obsidian },
  gmail: { mono: gmail },
  google: { mono: google },
  microsoft: { mono: microsoft },
  slack: { mono: slack, color: slackColor },
  discord: { mono: discord },
  telegram: { mono: telegram },
  qq: { mono: qq },
  whatsapp: { mono: whatsapp },
  imessage: { mono: imessage },
  dingtalk: { mono: dingtalk },
  wecom: { mono: wecom },
  cursor: { mono: cursor },
  gemini: { mono: gemini },
  copilot: { mono: copilot },
  opencode: { mono: opencode },
  kimi: { mono: kimi },
  qwen: { mono: qwen },
  cline: { mono: cline },
  mistral: { mono: mistral },
  jetbrains: { mono: jetbrains },
  minimax: { mono: minimax },
  codebuddy: { mono: codebuddy },
}

/** Display names for accessible labels and titles. */
export const BRAND_NAME: Record<Brand, string> = {
  anywhere: 'AnywhereAI',
  claude: 'Claude', codex: 'Codex', deepseek: 'DeepSeek', openai: 'OpenAI', anthropic: 'Anthropic',
  apple: 'Apple', android: 'Android', linux: 'Linux', wechat: 'WeChat', feishu: 'Feishu', windows: 'Windows', obsidian: 'Obsidian',
  gmail: 'Gmail', google: 'Google', microsoft: 'Microsoft', slack: 'Slack', discord: 'Discord', telegram: 'Telegram', qq: 'QQ',
  whatsapp: 'WhatsApp', imessage: 'iMessage', dingtalk: 'DingTalk', wecom: 'WeCom',
  cursor: 'Cursor', gemini: 'Gemini', copilot: 'GitHub Copilot', opencode: 'OpenCode', kimi: 'Kimi',
  qwen: 'Qwen', cline: 'Cline', mistral: 'Mistral', jetbrains: 'JetBrains', minimax: 'MiniMax', codebuddy: 'CodeBuddy',
}

export function BrandIcon({ brand, size = 16, variant = 'color', className, style, title }: {
  brand: Brand; size?: number | string; variant?: 'color' | 'mono'; className?: string; style?: CSSProperties
  /** Set when the mark is the only label of its control; decorative marks stay hidden from assistive tech. */
  title?: string
}) {
  const svg = (variant === 'color' ? SVG[brand].color : undefined) ?? SVG[brand].mono
  const px = typeof size === 'number' ? `${size}px` : size
  return (
    <span className={cx('brand-ic', `brand-${brand}`, className)} style={{ width: px, height: px, ...style }}
      role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true} title={title}
      dangerouslySetInnerHTML={{ __html: svg }} />
  )
}

/** Which vendor an agent runs on: device CLIs and their engines. Platform agents (super, server Bots) return null. */
export function brandOfAgent(agent: { id?: string; name?: string; kind?: string; model?: string; runtime?: string } | undefined): Brand | null {
  if (!agent) return null
  if (agent.kind === 'super' || /^anywhere$/i.test((agent.name ?? '').trim())) return 'anywhere'
  if (agent.kind === 'server-bot') return null
  // Match agent identity (id, name, runtime) first so a Cursor/OpenCode session running a Claude or Gemini model
  // still renders its own CLI brand icon instead of switching to Claude/Gemini.
  const ident = `${agent.id ?? ''} ${agent.name ?? ''} ${agent.runtime ?? ''}`.toLowerCase()
  const matchIdent = (s: string): Brand | null => {
    if (/\bcursor\b|cursor-agent/.test(s)) return 'cursor'
    if (/codebuddy/.test(s)) return 'codebuddy'
    if (/opencode/.test(s)) return 'opencode'
    if (/copilot/.test(s)) return 'copilot'
    if (/\bkimi\b/.test(s)) return 'kimi'
    if (/\bqwen\b|qwen-code/.test(s)) return 'qwen'
    if (/\bcline\b/.test(s)) return 'cline'
    if (/mistral|\bvibe\b/.test(s)) return 'mistral'
    if (/\bjunie\b|jetbrains/.test(s)) return 'jetbrains'
    if (/minimax|\bmcode\b/.test(s)) return 'minimax'
    if (/antigravity|\bagy\b/.test(s)) return 'google'
    if (/gemini/.test(s)) return 'gemini'
    if (/claude/.test(s)) return 'claude'
    if (/codex/.test(s)) return 'codex'
    if (/\bdsh\b|deepseek/.test(s)) return 'deepseek'
    return null
  }
  const byIdent = matchIdent(ident)
  if (byIdent) return byIdent
  if (agent.model) return matchIdent(agent.model.toLowerCase())
  return null
}

/** Device platform marks (the web keeps a generic icon). */
export const PLATFORM_BRAND: Partial<Record<'macos' | 'ios' | 'android' | 'linux' | 'windows' | 'web', Brand>> = {
  macos: 'apple', ios: 'apple', android: 'android', linux: 'linux', windows: 'windows',
}

/** A brand mark shaped like a lucide icon component, for icon maps and `icon=` props (mono, follows currentColor). */
export function brandIcon(brand: Brand): LucideIcon {
  const Mark = ({ size = 16, className }: { size?: number | string; className?: string }) => <BrandIcon brand={brand} variant="mono" size={size} className={className} />
  Mark.displayName = `BrandIcon(${brand})`
  return Mark as unknown as LucideIcon
}
