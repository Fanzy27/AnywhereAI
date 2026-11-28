/** Settings > Data & privacy: real storage locations (desktop bridge), honest document zones, and Obsidian import. */
import { useEffect, useState } from 'react'
import { BrandIcon, Button, Card, Pill, SectionHeader } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useHub } from '../../lib/api'
import { ObsidianImportModal } from '../../features/docs/ObsidianImportModal'

type StorageKey = 'home' | 'vault' | 'workspace' | 'shellData'
type Location = { path: string } | string
interface StorageBridge {
  get(): Promise<{ ok: boolean; value?: { locations: Record<string, Location>; locked: StorageKey[] }; error?: { message: string } }>
  move(key: StorageKey): Promise<{ ok: boolean; error?: { message: string } }>
}

const storageBridge = () => (window as unknown as { aaStorage?: StorageBridge }).aaStorage
const REAL_ZONES = ['open', 'system', 'sealed'] as const

export function DataPrivacy() {
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const { toast } = useStore()
  const bridge = storageBridge()

  const [locations, setLocations] = useState<Record<string, Location>>({})
  const [locked, setLocked] = useState<StorageKey[]>([])
  const [busyKey, setBusyKey] = useState<StorageKey | null>(null)
  const [serverUrl, setServerUrl] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => { if (alive && r.ok) setServerUrl(r.value.serverUrl ?? null) }).catch(() => undefined)
    return () => { alive = false }
  }, [hub?.url])

  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.get().then((r) => {
      if (!alive || !r.ok) return
      setLocations(r.value?.locations ?? {})
      setLocked(r.value?.locked ?? [])
    }).catch(() => undefined)
    return () => { alive = false }
  }, [bridge])

  const moveLocation = async (k: StorageKey) => {
    if (!bridge || busyKey) return
    setBusyKey(k)
    try {
      const r = await bridge.move(k)
      if (!r.ok) throw new Error('E_STORAGE')
      const v = await bridge.get()
      if (v.ok) {
        setLocations(v.value?.locations ?? {})
        setLocked(v.value?.locked ?? [])
      }
      toast(t('settings.saved'), { tone: 'ok' })
    } catch {
      toast(t('settings.data.storage.failed'), { tone: 'danger' })
    } finally { setBusyKey(null) }
  }

  const locationLabel = (k: StorageKey) =>
    k === 'home' ? (lang === 'zh' ? '应用数据' : 'Application data')
      : k === 'vault' ? (lang === 'zh' ? '文档副本' : 'Document copies')
      : k === 'workspace' ? (lang === 'zh' ? '工作区' : 'Workspace')
      : (lang === 'zh' ? '界面数据' : 'UI data')

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <SectionHeader title={t('settings.data.storage.title')} sub={t('settings.data.storage.sub')} />
        {bridge ? (
          <div className="stack gap-2">
            {(['home', 'vault', 'workspace', 'shellData'] as const).map((k) => (
              <div className="onb-location" key={k}>
                <div className="grow">
                  <strong>{locationLabel(k)}</strong>
                  <code>{typeof locations[k] === 'string' ? locations[k] as string : (locations[k] as { path?: string })?.path ?? '—'}</code>
                </div>
                <Button
                  size="sm"
                  disabled={busyKey !== null || k === 'shellData' || locked.includes(k)}
                  title={k === 'shellData' || locked.includes(k) ? t('settings.data.storage.locked') : undefined}
                  onClick={() => void moveLocation(k)}
                >
                  {t('first.storage.change')}
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <p className="settings-hint">
            {hub ? t('settings.data.storage.webLive', { url: serverUrl || hub.url || window.location.origin }) : t('settings.data.storage.webOffline')}
          </p>
        )}
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('settings.data.move')} />
        <div className="settings-action-row">
          <div className="stack gap-1">
            <strong>{t('settings.data.import')}</strong>
            <span className="settings-hint">{t('settings.data.import.hint')}</span>
          </div>
          <Button variant="secondary" onClick={() => setImportOpen(true)}>
            <BrandIcon brand="obsidian" variant="mono" size={16} />
            <span>{t('settings.data.import.btn')}</span>
          </Button>
        </div>
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('settings.data.zones')} sub={t('settings.data.zones.sub')} />
        <ul className="settings-zones">
          {REAL_ZONES.map((z) => (
            <li key={z}>
              <Pill tone={z === 'system' ? 'warn' : z === 'sealed' ? 'danger' : undefined}>{t(`settings.data.zone.${z}`)}</Pill>
              <div className="stack gap-1">
                <span>{t(`settings.data.zone.${z}.what`)}</span>
                <span className="settings-hint">{t(`settings.data.zone.${z}.who`)}</span>
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <ObsidianImportModal open={importOpen} onClose={() => setImportOpen(false)} />
    </div>
  )
}
