/**
 * Honest disconnected state shown on server-backed pages when no server is connected
 * and explicit dev demo mode (`?aa-demo`) is not active. Never renders fake mock data.
 */
import { Cloud, CloudOff, type LucideIcon } from 'lucide-react'
import { Button, Card, EmptyState } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'

export interface ServerRequiredStateProps {
  icon?: LucideIcon
  titleKey: string
  bodyKey: string
  go?: (p: PageId, param?: string) => void
  embedded?: boolean
}

export function ServerRequiredState({
  icon = CloudOff,
  titleKey,
  bodyKey,
  go,
  embedded = false,
}: ServerRequiredStateProps) {
  const t = useT()
  const content = (
    <EmptyState
      icon={icon}
      title={t(titleKey)}
      body={t(bodyKey)}
      action={go ? (
        <Button variant="primary" icon={Cloud} onClick={() => go('settings', 'server')}>
          {t('offline.action.connect')}
        </Button>
      ) : undefined}
    />
  )
  if (embedded) {
    return (
      <div className="settings-stack" data-offline-state="true">
        <Card>{content}</Card>
      </div>
    )
  }
  return (
    <div className="page page-narrow" data-offline-state="true">
      {content}
    </div>
  )
}
