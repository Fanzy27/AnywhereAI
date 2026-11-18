/** Settings → Home: the home page is read-only; customizing it is a settings matter (ask the agent, or edit the source document). */
import { useMemo } from 'react'
import { FileText, RotateCcw, Sparkles } from 'lucide-react'
import type { PageProps } from '../../App'
import { Button, Card, Pill, SectionHeader } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { widgetSpec, type CardBlock, type HomeCard } from '../../lib/workbench'
import { WORKBENCH_PATH, defaultWorkbenchText, parseWorkbench } from '../../lib/workbenchDoc'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'

const settingsText = (s?: Record<string, unknown>) => { const kv = Object.entries(s ?? {}).map(([k, v]) => `${k}: ${v}`); return kv.length ? ` {${kv.join(', ')}}` : '' }

function BlockLine({ b }: { b: CardBlock }) {
  const t = useT(); const lang = useLang()
  const kind = t(`settings.home.kind.${b.kind}`)
  const text = b.kind === 'widget' ? `${widgetSpec(b.id)?.title[lang] ?? b.id}${settingsText(b.settings)}`
    : b.kind === 'query' ? b.text.split('\n')[0]
    : b.kind === 'embed' ? `${b.target}${b.section ? ` › ${b.section}` : ''}`
    : b.kind === 'md' ? b.text.replace(/\s+/g, ' ').slice(0, 60)
    : t(`docs.err.${b.code}.msg`, b.params)
  return <li className="settings-home-block"><Pill tone={b.kind === 'error' ? 'warn' : undefined}>{kind}</Pill><span className="clamp-1">{text}</span></li>
}

function Column({ title, cards }: { title: string; cards: HomeCard[] }) {
  const t = useT(); const lang = useLang()
  return (
    <div className="settings-home-col">
      <div className="eyebrow">{title}</div>
      {cards.length === 0 && <p className="settings-hint">{t('settings.home.empty')}</p>}
      {cards.map((c, k) => (
        <div key={k} className="settings-home-card">
          <strong>{c.title ?? (c.blocks[0]?.kind === 'widget' ? widgetSpec(c.blocks[0].id)?.title[lang] : undefined) ?? t('settings.home.untitled')}</strong>
          <ul className="settings-home-blocks">{c.blocks.map((b, i) => <BlockLine key={i} b={b} />)}</ul>
        </div>
      ))}
    </div>
  )
}

export function Home({ go }: { go: PageProps['go'] }) {
  const t = useT(); const lang = useLang()
  const { documentBodies, putDocumentBody, toast } = useStore()
  const source = documentBodies[WORKBENCH_PATH] ?? defaultWorkbenchText(lang)
  const parsed = useMemo(() => parseWorkbench(source), [source])

  const ask = () => { prefillDraft(CHIEF_SESSION, t('settings.home.prefill', { path: WORKBENCH_PATH })); go('chat', CHIEF_SESSION) }
  const restore = () => {
    const had = documentBodies[WORKBENCH_PATH]
    putDocumentBody(WORKBENCH_PATH, defaultWorkbenchText(lang))
    toast(t('settings.home.restored'), { tone: 'ok', undo: () => putDocumentBody(WORKBENCH_PATH, had) })
  }

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <SectionHeader title={t('settings.home.actions')} />
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.home.ask')}</span><span className="settings-hint">{t('settings.home.ask.hint')}</span></div>
          <Button variant="primary" icon={Sparkles} onClick={ask}>{t('settings.home.ask')}</Button>
        </div>
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.home.view')}</span><span className="settings-hint">{t('settings.home.view.hint')}</span></div>
          <Button icon={FileText} onClick={() => go('docs', WORKBENCH_PATH)}>{t('settings.home.view')}</Button>
        </div>
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.home.restore')}</span><span className="settings-hint">{t('settings.home.restore.hint')}</span></div>
          <Button icon={RotateCcw} onClick={restore}>{t('settings.home.restore')}</Button>
        </div>
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('settings.home.preview')} sub={t('settings.home.preview.hint')} />
        {parsed.errors.length > 0 && <p className="settings-hint settings-home-warn" role="status">{t('settings.home.invalid', { n: parsed.errors.length })}</p>}
        <div className="settings-home-cols">
          <Column title={t('settings.home.main')} cards={parsed.layout.main} />
          <Column title={t('settings.home.side')} cards={parsed.layout.side} />
        </div>
      </Card>
    </div>
  )
}
