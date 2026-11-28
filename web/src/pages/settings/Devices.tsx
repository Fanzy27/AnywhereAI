/** Settings > Devices when not connected to a server: honest offline prompt (no fake mock devices). */
import { Cloud } from 'lucide-react'
import { Smartphone } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, Card, EmptyState } from '../../ui'
import { useT } from '../../lib/i18n'

export function Devices({ go }: { go?: PageProps['go'] }) {
  const t = useT()
  return (
    <div className="settings-stack">
      <Card>
        <EmptyState
          icon={Smartphone}
          title={t('settings.dev.offline.title')}
          body={t('settings.dev.offline.body')}
          action={go ? <Button variant="primary" icon={Cloud} onClick={() => go('settings', 'server')}>{t('settings.notif.offline.action')}</Button> : undefined}
        />
      </Card>
    </div>
  )
}
