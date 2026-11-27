/**
 * Third-party brand marks for the agents, model providers, device platforms and sources the platform connects to.
 * They identify an integration (nominative use); they are never recoloured or redrawn beyond the vendor's own
 * single-colour variant. Sources (see NOTICE):
 *   - AI brands (Claude, Codex, DeepSeek, OpenAI, Anthropic): @lobehub/icons-static-svg 1.106.0 (MIT)
 *   - platforms, WeChat and Obsidian (Apple, Android, Linux, WeChat, Obsidian): simple-icons 16.38.1 (CC0-1.0)
 *   - Feishu / Lark (the current bird mark, line style) and Windows (line style): ByteDance IconPark `new-lark`, `windows`
 *     via @iconify-json/icon-park 1.2.4 (Apache-2.0)
 * Trademarks belong to their owners. The web platform keeps a generic icon. Our own agents (Chief, platform Bots) use the AnywhereAI mark, not a vendor's.
 */
import type { CSSProperties } from 'react'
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

const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')

export type Brand = 'claude' | 'codex' | 'deepseek' | 'openai' | 'anthropic' | 'apple' | 'android' | 'linux' | 'wechat' | 'feishu' | 'windows' | 'obsidian'

/** `mono` follows `currentColor` (avatars, dark mode); `color` is the vendor's own colour mark where one exists. */
const SVG: Record<Brand, { mono: string; color?: string }> = {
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
}

/** Display names for accessible labels and titles. */
export const BRAND_NAME: Record<Brand, string> = {
  claude: 'Claude', codex: 'Codex', deepseek: 'DeepSeek', openai: 'OpenAI', anthropic: 'Anthropic',
  apple: 'Apple', android: 'Android', linux: 'Linux', wechat: 'WeChat', feishu: 'Feishu', windows: 'Windows', obsidian: 'Obsidian',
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
export function brandOfAgent(agent: { id?: string; name?: string; kind?: string; model?: string } | undefined): Brand | null {
  if (!agent || agent.kind === 'super' || agent.kind === 'server-bot') return null
  const s = `${agent.id ?? ''} ${agent.name ?? ''} ${agent.model ?? ''}`.toLowerCase()
  if (/claude/.test(s)) return 'claude'
  if (/codex/.test(s)) return 'codex'
  if (/\bdsh\b|deepseek/.test(s)) return 'deepseek'
  return null
}

/** Device platform marks (the web keeps a generic icon). */
export const PLATFORM_BRAND: Partial<Record<'macos' | 'ios' | 'android' | 'linux' | 'windows' | 'web', Brand>> = {
  macos: 'apple', ios: 'apple', android: 'android', linux: 'linux', windows: 'windows',
}
