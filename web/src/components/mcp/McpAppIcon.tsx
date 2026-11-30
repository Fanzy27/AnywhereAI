/**
 * Brand icon tiles for MCP catalog presets and configured MCP servers.
 * Uses static CC0 paths extracted from `simple-icons` plus inline multi-color vector marks
 * (zero external network fetches, fully CSP-safe in Electron/Web/Mobile, light & dark aware).
 */
import type { CSSProperties, ReactNode } from 'react'
import { Brain, Folder, Plug, Sparkles, Terminal } from 'lucide-react'
import { MCP_SIMPLE_ICONS } from './mcpIconsData'

const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')

export type McpAppIconSize = 'xs' | 'sm' | 'md' | 'lg'

export interface McpAppIdentity {
  id?: string | null
  slug?: string | null
  name?: string | null
  url?: string | null
  command?: string | null
  args?: readonly string[] | null
}

const KNOWN_IDS = new Set([
  // Productivity
  'obsidian', 'google-drive', 'google-calendar', 'google-workspace', 'google-sheets',
  'notion', 'atlassian', 'linear', 'asana', 'clickup', 'airtable', 'monday',
  'todoist', 'coda', 'box', 'dropbox', 'trello', 'zapier', 'composio',
  // Communication
  'gmail', 'outlook', 'slack', 'teams', 'feishu', 'zoom', 'granola', 'intercom',
  'calendly', 'discord', 'telegram', 'x',
  // Design & media
  'figma', 'canva', 'miro', 'gamma', 'webflow',
  // Developer
  'github', 'gitlab', 'vercel', 'cloudflare', 'supabase', 'neon', 'netlify',
  'render', 'context7', 'deepwiki', 'huggingface', 'playwright', 'docker', 'sanity',
  // Monitoring & data
  'sentry', 'datadog', 'posthog', 'grafana', 'pagerduty', 'postgres', 'sqlite',
  // Business
  'stripe', 'hubspot', 'salesforce', 'zendesk', 'paypal', 'square', 'shopify',
  // Research & local
  'exa', 'tavily', 'firecrawl', 'brave', 'filesystem', 'memory', 'sequential-thinking',
])

const HOST_PATTERNS: readonly [RegExp, string][] = [
  [/githubcopilot\.com|github\.com/i, 'github'],
  [/gitlab\./i, 'gitlab'],
  [/linear\.app/i, 'linear'],
  [/notion\./i, 'notion'],
  [/atlassian\.com|jira\.|confluence\./i, 'atlassian'],
  [/gmailmcp\.googleapis\.com/i, 'gmail'],
  [/drivemcp\.googleapis\.com/i, 'google-drive'],
  [/calendarmcp\.googleapis\.com/i, 'google-calendar'],
  [/workspacemcp\.googleapis\.com/i, 'google-workspace'],
  [/slack\.com/i, 'slack'],
  [/mcp_teamsserver|teams\.microsoft/i, 'teams'],
  [/feishu\.cn|larksuite\.com|getlark\.ai/i, 'feishu'],
  [/zoom\.us/i, 'zoom'],
  [/figma\.com/i, 'figma'],
  [/canva\.com/i, 'canva'],
  [/miro\.com/i, 'miro'],
  [/gamma\.app/i, 'gamma'],
  [/webflow\.com/i, 'webflow'],
  [/asana\.com/i, 'asana'],
  [/clickup\.com/i, 'clickup'],
  [/airtable\.com/i, 'airtable'],
  [/monday\.com/i, 'monday'],
  [/todoist\./i, 'todoist'],
  [/coda\.io/i, 'coda'],
  [/box\.com/i, 'box'],
  [/dropbox\.com/i, 'dropbox'],
  [/trello\.com/i, 'trello'],
  [/zapier\.com/i, 'zapier'],
  [/composio\.dev/i, 'composio'],
  [/vercel\.com/i, 'vercel'],
  [/cloudflare\.com/i, 'cloudflare'],
  [/supabase\.com/i, 'supabase'],
  [/neon\.tech/i, 'neon'],
  [/netlify\.com/i, 'netlify'],
  [/render\.com/i, 'render'],
  [/context7\.com/i, 'context7'],
  [/deepwiki\.com/i, 'deepwiki'],
  [/huggingface\.co/i, 'huggingface'],
  [/sentry\.dev|sentry\.io/i, 'sentry'],
  [/datadoghq\./i, 'datadog'],
  [/posthog\.com/i, 'posthog'],
  [/grafana\./i, 'grafana'],
  [/pagerduty\.com/i, 'pagerduty'],
  [/stripe\.com/i, 'stripe'],
  [/hubspot\.com/i, 'hubspot'],
  [/salesforce\.com/i, 'salesforce'],
  [/zendesk\.com/i, 'zendesk'],
  [/intercom\.com/i, 'intercom'],
  [/granola\.ai/i, 'granola'],
  [/calendly\.com/i, 'calendly'],
  [/paypal\.com/i, 'paypal'],
  [/squareup\.com/i, 'square'],
  [/shopify\./i, 'shopify'],
  [/exa\.ai/i, 'exa'],
  [/tavily\.com/i, 'tavily'],
  [/firecrawl\.dev/i, 'firecrawl'],
  [/brave\.com/i, 'brave'],
]

const CMD_PATTERNS: readonly [RegExp, string][] = [
  [/obsidian/i, 'obsidian'],
  [/ms-365|outlook/i, 'outlook'],
  [/lark-mcp|feishu/i, 'feishu'],
  [/playwright/i, 'playwright'],
  [/server-filesystem/i, 'filesystem'],
  [/server-memory/i, 'memory'],
  [/sequential-thinking/i, 'sequential-thinking'],
  [/postgres/i, 'postgres'],
  [/sqlite/i, 'sqlite'],
  [/discord/i, 'discord'],
  [/telegram/i, 'telegram'],
  [/slack/i, 'slack'],
  [/brave-search/i, 'brave'],
  [/docker/i, 'docker'],
]

/** Infer canonical icon id from explicit preset id, slug, URL, command/args, or name. */
export function resolveMcpIconId(item: McpAppIdentity): string | null {
  const candidates = [item.id, item.slug, item.name]
  for (const raw of candidates) {
    if (!raw) continue
    const norm = raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    if (KNOWN_IDS.has(norm)) return norm
    // Strip numeric dedup suffixes like `github-2`, `notion-3`
    const base = norm.replace(/-\d+$/, '')
    if (KNOWN_IDS.has(base)) return base
  }
  const url = item.url?.trim()
  if (url) {
    for (const [re, id] of HOST_PATTERNS) {
      if (re.test(url)) return id
    }
  }
  const cmdLine = [item.command ?? '', ...(item.args ?? [])].join(' ')
  if (cmdLine.trim()) {
    for (const [re, id] of CMD_PATTERNS) {
      if (re.test(cmdLine)) return id
    }
  }
  return null
}

interface SolidTileSpec {
  bg: string
  fg: string
}

/** Brands rendered on their signature colored tile (matches GrokBot / modern app picker look). */
const SOLID_TILES: Readonly<Record<string, SolidTileSpec>> = {
  obsidian: { bg: '#7C3AED', fg: '#FFFFFF' },
  x: { bg: '#0A0A0A', fg: '#FFFFFF' },
  github: { bg: '#181717', fg: '#FFFFFF' },
  linear: { bg: '#5E6AD2', fg: '#FFFFFF' },
  vercel: { bg: '#0A0A0A', fg: '#FFFFFF' },
  sentry: { bg: '#362D59', fg: '#FFFFFF' },
  datadog: { bg: '#632CA6', fg: '#FFFFFF' },
  supabase: { bg: '#1C1C1C', fg: '#3FCF8E' },
  neon: { bg: '#0B0F0E', fg: '#34D59A' },
  zoom: { bg: '#0B5CFF', fg: '#FFFFFF' },
  box: { bg: '#0061D5', fg: '#FFFFFF' },
  intercom: { bg: '#171717', fg: '#FFFFFF' },
  stripe: { bg: '#635BFF', fg: '#FFFFFF' },
  miro: { bg: '#FFD02F', fg: '#050038' },
  discord: { bg: '#5865F2', fg: '#FFFFFF' },
  telegram: { bg: '#26A5E4', fg: '#FFFFFF' },
  render: { bg: '#111111', fg: '#FFFFFF' },
  square: { bg: '#111111', fg: '#FFFFFF' },
  webflow: { bg: '#146EF5', fg: '#FFFFFF' },
  zendesk: { bg: '#03363D', fg: '#FFFFFF' },
  dropbox: { bg: '#0061FF', fg: '#FFFFFF' },
  trello: { bg: '#0052CC', fg: '#FFFFFF' },
  docker: { bg: '#2496ED', fg: '#FFFFFF' },
}

const SIZE_PX: Record<McpAppIconSize, { box: number; glyph: number; radius: number }> = {
  xs: { box: 20, glyph: 12, radius: 5 },
  sm: { box: 26, glyph: 15, radius: 7 },
  md: { box: 34, glyph: 19, radius: 9 },
  lg: { box: 38, glyph: 22, radius: 10 },
}

function renderMultiColorMark(id: string, px: number): { node: ReactNode; tileBg?: string } | null {
  switch (id) {
    case 'gmail':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M2 6.5V18a2 2 0 0 0 2 2h2V11.2L2 8.2V6.5Z" fill="#4285F4" />
            <path d="M22 6.5V18a2 2 0 0 1-2 2h-2V11.2l4-3V6.5Z" fill="#34A853" />
            <path d="M18 11.2V5.8l2-1.5A2 2 0 0 1 22 5.9v2.3l-4 3Z" fill="#FBBC04" />
            <path d="M6 11.2V5.8l6 4.5 6-4.5v5.4l-6 4.5-6-4.5Z" fill="#EA4335" />
            <path d="M2 5.9a2 2 0 0 1 2-1.6l2 1.5v5.4l-4-3V5.9Z" fill="#C5221F" />
          </svg>
        ),
      }
    case 'google-drive':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M8.2 3.5h7.6l6.7 11.6h-7.6L8.2 3.5Z" fill="#FBBC04" />
            <path d="M1.5 15.1 8.2 3.5l3.8 6.6-6.7 11.6-3.8-6.6Z" fill="#0F9D58" />
            <path d="M5.3 21.7h13.4l3.8-6.6H9.1l-3.8 6.6Z" fill="#4285F4" />
          </svg>
        ),
      }
    case 'google-calendar':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <rect x="3" y="3" width="18" height="18" rx="3.5" fill="#FFFFFF" stroke="#4285F4" strokeWidth="2.2" />
            <path d="M16 3h1.5A3.5 3.5 0 0 1 21 6.5V8h-5V3Z" fill="#EA4335" />
            <path d="M16 16h5v1.5a3.5 3.5 0 0 1-3.5 3.5H16v-5Z" fill="#FBBC04" />
            <path d="M3 16h5v5H6.5A3.5 3.5 0 0 1 3 17.5V16Z" fill="#34A853" />
            <text x="12" y="15.3" textAnchor="middle" fill="#1A73E8" fontSize="9.2" fontWeight="700" fontFamily="system-ui, sans-serif">31</text>
          </svg>
        ),
      }
    case 'google-workspace':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M21.8 12.23c0-.72-.06-1.42-.18-2.09H12v3.96h5.5a4.7 4.7 0 0 1-2.04 3.08v2.56h3.3c1.93-1.78 3.04-4.4 3.04-7.51Z" fill="#4285F4" />
            <path d="M12 22c2.76 0 5.07-.91 6.76-2.47l-3.3-2.56c-.91.61-2.08.98-3.46.98-2.66 0-4.92-1.8-5.72-4.22H2.87v2.64A10 10 0 0 0 12 22Z" fill="#34A853" />
            <path d="M6.28 13.73a6 6 0 0 1 0-3.46V7.63H2.87a10 10 0 0 0 0 8.74l3.41-2.64Z" fill="#FBBC04" />
            <path d="M12 6.05c1.5 0 2.85.52 3.91 1.53l2.93-2.93C17.06 2.99 14.76 2 12 2a10 10 0 0 0-9.13 5.63l3.41 2.64c.8-2.42 3.06-4.22 5.72-4.22Z" fill="#EA4335" />
          </svg>
        ),
      }
    case 'google-sheets':
      return {
        tileBg: '#1E8E3E',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <rect x="4" y="4" width="16" height="16" rx="2" stroke="#FFFFFF" strokeWidth="1.9" />
            <path d="M4 10h16M10 10v10" stroke="#FFFFFF" strokeWidth="1.9" />
          </svg>
        ),
      }
    case 'slack':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 256 256" fill="none" aria-hidden>
            <path fill="#E01E5A" d="M53.841 161.32c0 14.832-11.987 26.82-26.819 26.82S.203 176.152.203 161.32c0-14.831 11.987-26.818 26.82-26.818H53.84zm13.41 0c0-14.831 11.987-26.818 26.819-26.818s26.819 11.987 26.819 26.819v67.047c0 14.832-11.987 26.82-26.82 26.82c-14.83 0-26.818-11.988-26.818-26.82z" />
            <path fill="#36C5F0" d="M94.07 53.638c-14.832 0-26.82-11.987-26.82-26.819S79.239 0 94.07 0s26.819 11.987 26.819 26.819v26.82zm0 13.613c14.832 0 26.819 11.987 26.819 26.819s-11.987 26.819-26.82 26.819H26.82C11.987 120.889 0 108.902 0 94.069c0-14.83 11.987-26.818 26.819-26.818z" />
            <path fill="#2EB67D" d="M201.55 94.07c0-14.832 11.987-26.82 26.818-26.82s26.82 11.988 26.82 26.82s-11.988 26.819-26.82 26.819H201.55zm-13.41 0c0 14.832-11.988 26.819-26.82 26.819c-14.831 0-26.818-11.987-26.818-26.82V26.82C134.502 11.987 146.489 0 161.32 0s26.819 11.987 26.819 26.819z" />
            <path fill="#ECB22E" d="M161.32 201.55c14.832 0 26.82 11.987 26.82 26.818s-11.988 26.82-26.82 26.82c-14.831 0-26.818-11.988-26.818-26.82V201.55zm0-13.41c-14.831 0-26.818-11.988-26.818-26.82c0-14.831 11.987-26.818 26.819-26.818h67.25c14.832 0 26.82 11.987 26.82 26.819s-11.988 26.819-26.82 26.819z" />
          </svg>
        ),
      }
    case 'feishu':
      return {
        tileBg: '#EFF6FF',
        node: (
          <svg width={px} height={px} viewBox="0 0 48 48" fill="none" aria-hidden>
            <path stroke="#0066FF" strokeLinecap="round" strokeLinejoin="round" strokeWidth="4" d="M17 29C21 29 25 26.9339 28 23.4065C36 14 41.4242 16.8166 44 17.9998C38.5 20.9998 40.5 29.6233 33 35.9998C28.382 39.9259 23.4945 41.014 19 41C12.5231 40.9799 6.86226 37.7637 4 35.4063V16.9998" />
            <path fill="#00D6B9" d="M5.64808 15.8669C5.02231 14.9567 3.77715 14.7261 2.86694 15.3519C1.95673 15.9777 1.72615 17.2228 2.35192 18.1331L5.64808 15.8669ZM36.0021 35.7309C36.958 35.1774 37.2843 33.9539 36.7309 32.9979C36.1774 32.042 34.9539 31.7157 33.9979 32.2691L36.0021 35.7309ZM2.35192 18.1331C5.2435 22.339 10.7992 28.144 16.8865 32.2239C19.9345 34.2667 23.217 35.946 26.449 36.7324C29.6946 37.522 33.0451 37.4428 36.0021 35.7309L33.9979 32.2691C32.2049 33.3072 29.9929 33.478 27.3947 32.8458C24.783 32.2103 21.9405 30.7958 19.1135 28.9011C13.4508 25.106 8.2565 19.661 5.64808 15.8669L2.35192 18.1331Z" />
            <path stroke="#3370FF" strokeLinecap="round" strokeLinejoin="round" strokeWidth="4" d="M33.5947 17C32.84 14.7027 30.8551 9.94054 27.5947 7H11.5947C15.2174 10.6757 23.0002 16 27.0002 24" />
          </svg>
        ),
      }
    case 'outlook':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <rect x="8" y="4" width="13" height="16" rx="2" fill="#28A8EA" />
            <path d="M8 10.5 14.5 14 21 10.5V18a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2v-7.5Z" fill="#0078D4" />
            <rect x="2.5" y="6.5" width="11" height="11" rx="2" fill="#0364B8" />
            <circle cx="8" cy="12" r="3" stroke="#FFFFFF" strokeWidth="1.9" />
          </svg>
        ),
      }
    case 'teams':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <circle cx="17.5" cy="7.5" r="2.2" fill="#7B83EB" />
            <path d="M14.5 11.2h5a1.5 1.5 0 0 1 1.5 1.5v3.3a3 3 0 0 1-3 3h-1.5" fill="#5059C9" />
            <rect x="3" y="6.5" width="12" height="12" rx="2.4" fill="#4B53BC" />
            <path d="M6.6 9.8h4.8M9 9.8v5.6" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" />
          </svg>
        ),
      }
    case 'figma':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M8.5 3h3.5v6H8.5a3 3 0 0 1 0-6Z" fill="#F24E1E" />
            <path d="M12 3h3.5a3 3 0 0 1 0 6H12V3Z" fill="#FF7262" />
            <path d="M12 9h3.5a3 3 0 1 1 0 6H12V9Z" fill="#1ABCFE" />
            <path d="M8.5 9H12v6H8.5a3 3 0 1 1 0-6Z" fill="#A259FF" />
            <path d="M8.5 15H12v3a3 3 0 1 1-3.5-3Z" fill="#0ACF83" />
          </svg>
        ),
      }
    case 'canva':
      return {
        tileBg: 'linear-gradient(135deg, #00C4CC 0%, #5B6BF8 65%, #7D2AE8 100%)',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M15.8 14.9c-.8 1.5-2.3 2.5-4.1 2.5-2.8 0-4.9-2.2-4.9-5.3 0-3.2 2.2-5.6 5.1-5.6 1.7 0 3.1.8 3.7 2.1" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
        ),
      }
    case 'monday':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M4.6 17.5 8.5 8.5" stroke="#FF3D57" strokeWidth="3.2" strokeLinecap="round" />
            <path d="M11 17.5 14.9 8.5" stroke="#FFCB00" strokeWidth="3.2" strokeLinecap="round" />
            <circle cx="18.6" cy="17.2" r="2.1" fill="#00CA72" />
          </svg>
        ),
      }
    case 'salesforce':
      return {
        tileBg: '#00A1E0',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M9.6 8.3a3.7 3.7 0 0 1 6.7-.3 3.2 3.2 0 0 1 4.2 3.1 3.2 3.2 0 0 1-2.8 3.2 2.8 2.8 0 0 1-2.5 1.9 3 3 0 0 1-2.2-.9 3.4 3.4 0 0 1-5.6-.3 3 3 0 0 1-3.9-2.9 3.1 3.1 0 0 1 2.5-3 3.4 3.4 0 0 1 3.6-.8Z" fill="#FFFFFF" />
          </svg>
        ),
      }
    case 'context7':
      return {
        tileBg: '#007A55',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M10.4 8.2a3.8 3.8 0 1 0 0 7.6" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" />
            <path d="M13 8.2h5.2l-3.4 7.6" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ),
      }
    case 'playwright':
      return {
        tileBg: '#F4F6F8',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M3 8.5c0-1 3.4-2.5 5.8-2.5 2 0 3.7.7 4.2 1.5l-.9 6.3c-.4 2.4-2.4 4.2-4.7 4.2-2.6 0-4.4-2.1-4.4-5.2V8.5Z" fill="#E2574C" />
            <path d="M11 7.2c.6-.9 2.4-1.7 4.7-1.7 2.5 0 5.3 1.4 5.3 2.5v4.8c0 3.2-2 5.4-4.7 5.4-2.4 0-4.4-1.8-4.9-4.3l-.4-6.7Z" fill="#2EAD33" />
            <path d="M13.8 11.4h1.3M17.2 11.4h1.3M14.3 14.3c.7.9 2.5.9 3.2 0" stroke="#FFFFFF" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        ),
      }
    case 'granola':
      return {
        tileBg: '#B2C248',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M17.4 10.6h-5.2v2.4h2.7a3.4 3.4 0 1 1-.9-4.6l1.7-1.8A6 6 0 1 0 18 12c0-.5-.2-1-.6-1.4Z" fill="#1C1C1A" />
          </svg>
        ),
      }
    case 'composio':
      return {
        tileBg: '#111111',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <circle cx="9.5" cy="12" r="4.5" stroke="#FFFFFF" strokeWidth="2.1" />
            <circle cx="14.5" cy="12" r="4.5" stroke="#A78BFA" strokeWidth="2.1" />
          </svg>
        ),
      }
    case 'exa':
      return {
        tileBg: '#1F40ED',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M7.5 7.5h9M7.5 12h7.2M7.5 16.5h9M7.5 7.5v9" stroke="#FFFFFF" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ),
      }
    case 'tavily':
      return {
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M5 12.2 18.8 5.4 14.4 18.8l-2.8-4.5L5 12.2Z" fill="#2563EB" />
            <path d="M11.6 14.3 18.8 5.4l-4.4 13.4-2.8-4.5Z" fill="#F59E0B" />
          </svg>
        ),
      }
    case 'firecrawl':
      return {
        tileBg: '#FF4C00',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M12.7 4.2c.3 2.5-1.4 4-1.4 5.7 0 1 .7 1.8 1.7 1.8 1.3 0 2.1-1.3 2-3 2.1 1.6 3.2 4 3.2 6.2a6.2 6.2 0 0 1-12.4 0c0-3.3 2.1-6.5 6.9-10.7Z" fill="#FFFFFF" />
          </svg>
        ),
      }
    case 'deepwiki':
      return {
        tileBg: '#4F46E5',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M5 7.2c2.2-.8 4.8-.6 7 .9 2.2-1.5 4.8-1.7 7-.9v9.6c-2.2-.8-4.8-.5-7 1-2.2-1.5-4.8-1.8-7-1V7.2Z" stroke="#FFFFFF" strokeWidth="1.9" strokeLinejoin="round" />
            <path d="M12 8.1v9.7" stroke="#FFFFFF" strokeWidth="1.9" />
          </svg>
        ),
      }
    case 'gamma':
      return {
        tileBg: 'linear-gradient(135deg, #4F46E5 0%, #9333EA 100%)',
        node: (
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M7.5 7.5 12 13.5l4.5-6M12 13.5V18" stroke="#FFFFFF" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ),
      }
    case 'filesystem':
      return { tileBg: 'var(--surface-2)', node: <Folder size={px - 2} strokeWidth={1.85} style={{ color: '#D97706' }} aria-hidden /> }
    case 'memory':
      return { tileBg: 'var(--surface-2)', node: <Brain size={px - 2} strokeWidth={1.85} style={{ color: '#7C3AED' }} aria-hidden /> }
    case 'sequential-thinking':
      return { tileBg: 'var(--surface-2)', node: <Sparkles size={px - 2} strokeWidth={1.85} style={{ color: '#0EA5E9' }} aria-hidden /> }
    default:
      return null
  }
}

export function McpAppIcon({
  item,
  size = 'md',
  className,
}: {
  item: McpAppIdentity
  size?: McpAppIconSize
  className?: string
}) {
  const { box, glyph, radius } = SIZE_PX[size]
  const iconId = resolveMcpIconId(item)

  const baseStyle: CSSProperties = {
    width: `${box}px`,
    height: `${box}px`,
    borderRadius: `${radius}px`,
  }

  if (iconId) {
    const multi = renderMultiColorMark(iconId, glyph)
    if (multi) {
      const hasSolidBg = Boolean(multi.tileBg && !multi.tileBg.startsWith('var('))
      return (
        <span
          className={cx('mcp-app-icon', hasSolidBg ? 'is-solid' : 'is-light', className)}
          style={{ ...baseStyle, ...(multi.tileBg ? { background: multi.tileBg } : {}) }}
          aria-hidden
        >
          {multi.node}
        </span>
      )
    }

    const si = MCP_SIMPLE_ICONS[iconId]
    if (si) {
      const solid = SOLID_TILES[iconId]
      const isDarkMonoMark = !solid && (si.hex.toLowerCase() === '#000000' || si.hex.toLowerCase() === '#0d0e12' || si.hex.toLowerCase() === '#050038')
      return (
        <span
          className={cx('mcp-app-icon', solid ? 'is-solid' : 'is-light', isDarkMonoMark && 'is-dark-ink', className)}
          style={{ ...baseStyle, ...(solid ? { background: solid.bg } : {}) }}
          aria-hidden
        >
          <svg width={glyph} height={glyph} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d={si.path} fill={solid ? solid.fg : si.hex} />
          </svg>
        </span>
      )
    }
  }

  const isStdio = Boolean(item.command && !item.url)
  return (
    <span className={cx('mcp-app-icon is-fallback', className)} style={baseStyle} aria-hidden>
      {isStdio ? <Terminal size={glyph - 2} strokeWidth={1.85} /> : <Plug size={glyph - 2} strokeWidth={1.85} />}
    </span>
  )
}
