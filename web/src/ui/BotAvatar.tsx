import { useEffect, useState, type CSSProperties } from 'react'
import type { Agent } from '../data/types'
import { useLang, useT } from '../lib/i18n'
import {
  BOT_CAT_POSES,
  BOT_DOT_TONES,
  BOT_DOT_TONE_MAP,
  BOT_USER_POSE_IDS,
  resolveBotAvatar,
  subscribeBotAvatars,
  type BotAvatarSpec,
  type BotCatPoseId,
  type BotDotToneId,
} from './bot-avatars'

function useAvatarRevision(): number {
  const [rev, setRev] = useState(0)
  useEffect(() => subscribeBotAvatars(() => setRev((n) => n + 1)), [])
  return rev
}

/** Pure 24×24 Quiet Cat Clan SVG glyph (body follows currentColor; dot carries its subtle Morandi accent). */
export function BotCatIcon({
  pose = 'chief',
  tone = 'terra',
  size = 18,
  mono = false,
  showDot = true,
  className,
  style,
  title,
}: {
  pose?: BotCatPoseId
  tone?: BotDotToneId
  size?: number | string
  mono?: boolean
  /** Hide the decorative Morandi dot when the parent container already overlays a corner presence/status dot. */
  showDot?: boolean
  className?: string
  style?: CSSProperties
  title?: string
}) {
  const spec = BOT_CAT_POSES[pose] ?? BOT_CAT_POSES.chief
  const palette = BOT_DOT_TONE_MAP[tone] ?? BOT_DOT_TONE_MAP.terra
  const dotFill = mono ? 'currentColor' : 'var(--bot-dot, ' + palette.color + ')'
  const cssVars = mono || !showDot
    ? style
    : ({
        '--bot-dot-light': palette.color,
        '--bot-dot-dark': palette.darkColor,
        ...style,
      } as CSSProperties)

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={['aa-cat-ic', `aa-cat-${spec.id}`, !mono && showDot && `aa-tone-${palette.id}`, className].filter(Boolean).join(' ')}
      style={cssVars}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <path fill="currentColor" fillRule="evenodd" d={spec.d} />
      {showDot && <circle className="aa-cat-dot" cx={spec.dot.cx} cy={spec.dot.cy} r={spec.dot.r} fill={dotFill} />}
    </svg>
  )
}

/** Resolves and renders an AnywhereAI Bot's Quiet Cat Clan avatar (reactive to local avatar updates). */
export function BotAvatar({
  agent,
  size = 18,
  mono = false,
  showDot = true,
  className,
  style,
}: {
  agent?: Partial<Pick<Agent, 'id' | 'botId' | 'color' | 'name' | 'role' | 'kind'>>
  size?: number | string
  mono?: boolean
  showDot?: boolean
  className?: string
  style?: CSSProperties
}) {
  useAvatarRevision()
  const { pose, tone } = resolveBotAvatar(agent)
  return <BotCatIcon pose={pose} tone={tone} size={size} mono={mono} showDot={showDot} className={className} style={style} />
}

/** Reactive helper returning the resolved Quiet Cat Clan avatar spec for an agent. */
export function useBotAvatarSpec(agent?: Partial<Pick<Agent, 'id' | 'name' | 'role' | 'kind'>>): BotAvatarSpec {
  useAvatarRevision()
  return resolveBotAvatar(agent)
}

/** Compact Quiet Cat Clan pose + 8-tone Morandi dot picker used in BotCreate. */
export function BotAvatarPicker({
  value,
  onChange,
  disabled,
}: {
  value: BotAvatarSpec
  onChange: (next: BotAvatarSpec) => void
  disabled?: boolean
}) {
  const lang = useLang()
  const t = useT()
  const activePose = BOT_CAT_POSES[value.pose] ?? BOT_CAT_POSES.scholar
  const activeTone = BOT_DOT_TONE_MAP[value.tone] ?? BOT_DOT_TONE_MAP.slate

  return (
    <div className="bot-picker">
      <div className="bot-picker-head">
        <span className="bot-picker-preview" data-tone={value.tone} aria-hidden>
          <BotCatIcon pose={value.pose} tone={value.tone} size={28} />
        </span>
        <div className="bot-picker-meta">
          <span className="bot-picker-name">{lang === 'zh' ? activePose.name.zh : activePose.name.en}</span>
          <span className="bot-picker-sub">{lang === 'zh' ? activeTone.name.zh : activeTone.name.en}</span>
        </div>
        <div className="bot-tone-row" role="radiogroup" aria-label={t('chat.bot.tone')}>
          {BOT_DOT_TONES.map((tone) => {
            const sel = tone.id === value.tone
            const label = lang === 'zh' ? tone.name.zh : tone.name.en
            return (
              <button
                key={tone.id}
                type="button"
                role="radio"
                aria-checked={sel}
                aria-label={label}
                title={label}
                disabled={disabled}
                className={['bot-tone-swatch', sel && 'is-sel'].filter(Boolean).join(' ')}
                style={{ '--swatch': tone.color } as CSSProperties}
                onClick={() => onChange({ ...value, tone: tone.id })}
              />
            )
          })}
        </div>
      </div>
      <div className="bot-pose-grid" role="radiogroup" aria-label={t('chat.bot.avatar')}>
        {BOT_USER_POSE_IDS.map((poseId) => {
          const pose = BOT_CAT_POSES[poseId]
          const sel = poseId === value.pose
          const label = lang === 'zh' ? pose.name.zh : pose.name.en
          return (
            <button
              key={poseId}
              type="button"
              role="radio"
              aria-checked={sel}
              aria-label={label}
              title={label}
              disabled={disabled}
              className={['bot-pose-btn', sel && 'is-sel'].filter(Boolean).join(' ')}
              onClick={() => onChange({ ...value, pose: poseId })}
            >
              <BotCatIcon pose={poseId} tone={value.tone} size={20} />
            </button>
          )
        })}
      </div>
    </div>
  )
}
