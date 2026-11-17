// Extra demo data for settings (language-neutral values; labels come from i18n).
export const IMPORT_DIRS: { dir: string; count: number }[] = [
  { dir: 'Projects', count: 48 }, { dir: 'Daily', count: 190 }, { dir: 'People', count: 22 }, { dir: 'Papers', count: 31 }, { dir: 'Misc', count: 21 },
]
export const IMPORT_TOTAL = IMPORT_DIRS.reduce((n, d) => n + d.count, 0)
export const ZONES = ['open', 'personal', 'system', 'sealed'] as const
export const APP_VERSION = '1.0.0 (build 2026.11.17)'
export const DEVICE_ID = 'dv_web_7f3a9c21'
export const HUB_URL = 'https://hub.anywhere.example'
export const LICENSES = ['React · MIT', 'Lucide · ISC', 'Vite · MIT', 'DS-Bot runtime · Apache-2.0']
export const ONBOARDING_PACKS: Record<'general' | 'researcher' | 'minimal', string[]> = {
  general: ['Inbox', 'Projects', 'Daily', 'People', 'Notes'],
  researcher: ['Papers', 'Experiments', 'Projects', 'Reading notes', 'Daily'],
  minimal: ['Inbox', 'Notes', 'Daily', 'Archive'],
}
