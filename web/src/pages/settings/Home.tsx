/** Settings → Home: the home page is read-only; customizing it is a settings matter (ask the agent, or edit the source document). */
import { useMemo, useState } from 'react'
import { BookOpen, FolderPlus, LayoutDashboard, Package, RotateCcw, Shuffle } from 'lucide-react'
import { FileText, AiMark } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, Card, Check_, Overlay, Pill, SectionHeader, SelectField } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useDemoMode, useLiveMode } from '../../lib/api/hub'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { hubClient } from '../../lib/api'
import { docSync } from '../../features/live/docSync'
import { applyLiveResetPlan } from '../../lib/setupDocs'
import { widgetSpec, type CardBlock, type HomeCard } from '../../lib/workbench'
import { WORKBENCH_PATH, defaultWorkbenchText, parseWorkbench } from '../../lib/workbenchDoc'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'
import { BODIES } from '../docs/data'
import { PACKS, applyResetPlan, needsConfirm, packById, resetPlan, type PackId, type ResetScope } from '../../lib/presets'
import { HomeLayoutEditor, filterActiveHomeCards } from '../today/HomeLayoutEditor'
import { setPrefs, usePrefs } from './prefs'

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

/** What the user is about to do to the pack-owned documents; the plan is recomputed from the live documents. */
interface Pending { kind: 'switch' | 'home' | 'guides' | 'missing'; pack: PackId }

export function Home({ go }: { go: PageProps['go'] }) {
  const t = useT(); const lang = useLang()
  const live = useLiveMode()
  const demo = useDemoMode()
  const { documentBodies, putDocumentBody, toast } = useStore()
  const prefs = usePrefs()
  const source = documentBodies[WORKBENCH_PATH] ?? defaultWorkbenchText(lang)
  const parsed = useMemo(() => parseWorkbench(source), [source])
  const pack = packById(prefs.pack) ?? PACKS[0]
  const [pending, setPending] = useState<Pending | null>(null)
  const [target, setTarget] = useState<PackId>(pack.id)
  const [overwriteStarter, setOverwriteStarter] = useState(false)
  const [applying, setApplying] = useState(false)

  const effectiveDocs = useMemo(() => ({ ...(demo ? BODIES[lang] : {}), ...documentBodies }), [demo, lang, documentBodies])
  const missingPlan = useMemo(() => resetPlan(pack.id, 'missing', effectiveDocs, lang), [pack.id, effectiveDocs, lang])
  const scope: ResetScope = pending?.kind === 'switch' ? 'all-pack-docs' : pending?.kind === 'guides' ? 'guides' : pending?.kind === 'missing' ? 'missing' : 'home'
  const plan = useMemo(() => pending ? resetPlan(pending.pack, scope, effectiveDocs, lang, { overwriteStarter }) : null, [pending, scope, effectiveDocs, lang, overwriteStarter])

  if (!live && !demo) {
    return (
      <ServerRequiredState
        icon={LayoutDashboard}
        titleKey="offline.home.title"
        bodyKey="offline.home.body"
        go={go}
        embedded
      />
    )
  }

  const ask = () => { prefillDraft(CHIEF_SESSION, t('settings.home.prefill', { path: WORKBENCH_PATH })); go('chat', CHIEF_SESSION) }
  const askRestore = () => { prefillDraft(CHIEF_SESSION, t('settings.pack.prefill', { pack: pack.id })); go('chat', CHIEF_SESSION) }
  const open = (p: Pending) => { setOverwriteStarter(false); setPending(p) }
  const confirm = async () => {
    if (!pending || !plan || applying) return
    const prevPack = prefs.pack
    const key = pending.kind === 'switch' ? 'settings.pack.switched' : pending.kind === 'guides' ? 'settings.pack.guidesDone' : pending.kind === 'missing' ? 'settings.pack.fillDone' : 'settings.home.restored'
    if (live && plan.writes.length > 0) {
      setApplying(true)
      try {
        const res = await applyLiveResetPlan(plan, lang, hubClient)
        if (res.documents.length) docSync.acceptCommitted(res.documents)
        if (pending.kind === 'switch') setPrefs({ pack: pending.pack, packApplied: true })
        setPending(null)
        toast(
          t(key, { name: packById(pending.pack)?.name[lang] ?? pending.pack, n: res.written }),
          {
            tone: 'ok',
            ...(res.changesetId ? { undo: () => { void docSync.revert(res.changesetId!, ''); if (pending.kind === 'switch') setPrefs({ pack: prevPack }) } } : {}),
          },
        )
      } catch (e) {
        const msg = e instanceof Error && e.message ? e.message : t('settings.pack.applyFail')
        toast(msg, { tone: 'danger' })
      } finally {
        setApplying(false)
      }
      return
    }
    const undo = applyResetPlan(plan, documentBodies, putDocumentBody)
    if (pending.kind === 'switch') setPrefs({ pack: pending.pack, packApplied: true })
    setPending(null)
    toast(t(key, { name: packById(pending.pack)?.name[lang] ?? pending.pack, n: plan.writes.length }), { tone: 'ok', undo: () => { undo?.(); if (pending.kind === 'switch') setPrefs({ pack: prevPack }) } })
  }

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <SectionHeader title={t('settings.pack.title')} sub={t('settings.pack.sub')} />
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.pack.current', { name: pack.name[lang] })}</span><span className="settings-hint">{pack.description[lang]}</span></div>
          <Pill tone="accent" icon={Package}>{pack.id}</Pill>
        </div>
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.pack.switch')}</span><span className="settings-hint">{t('settings.pack.switch.hint')}</span></div>
          <div className="row gap-2 wrap">
            <SelectField
              className="settings-pack-select"
              ariaLabel={t('settings.pack.switch')}
              sheetTitle={t('settings.pack.switch')}
              value={target}
              options={PACKS.map((k) => ({ value: k.id, label: k.name[lang], hint: k.description[lang] }))}
              onChange={(v) => setTarget(v as PackId)}
            />
            <Button icon={Shuffle} onClick={() => open({ kind: 'switch', pack: target })}>{t('settings.pack.preview')}</Button>
          </div>
        </div>
        <div className="settings-action-row">
          <div className="stack">
            <span className="settings-row-label">{t('settings.pack.fillMissing')}</span>
            <span className="settings-hint">
              {missingPlan.writes.length > 0
                ? t('settings.pack.fillMissing.pending', { n: missingPlan.writes.length })
                : t('settings.pack.fillMissing.hint')}
            </span>
          </div>
          <Button
            variant={missingPlan.writes.length > 0 ? 'primary' : undefined}
            icon={FolderPlus}
            onClick={() => open({ kind: 'missing', pack: pack.id })}
          >
            {t('settings.pack.fillMissing.btn')}
          </Button>
        </div>
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.home.restore')}</span><span className="settings-hint">{t('settings.home.restore.hint')}</span></div>
          <Button icon={RotateCcw} onClick={() => open({ kind: 'home', pack: pack.id })}>{t('settings.home.restore')}</Button>
        </div>
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.pack.guides')}</span><span className="settings-hint">{t('settings.pack.guides.hint')}</span></div>
          <Button icon={BookOpen} onClick={() => open({ kind: 'guides', pack: pack.id })}>{t('settings.pack.guides')}</Button>
        </div>
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.pack.agent')}</span><span className="settings-hint">{t('settings.pack.agent.hint')}</span></div>
          <Button icon={AiMark} onClick={askRestore}>{t('settings.pack.agent')}</Button>
        </div>
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('settings.home.actions')} />
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.home.ask')}</span><span className="settings-hint">{t('settings.home.ask.hint')}</span></div>
          <Button variant="primary" icon={AiMark} onClick={ask}>{t('settings.home.ask')}</Button>
        </div>
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.home.view')}</span><span className="settings-hint">{t('settings.home.view.hint')}</span></div>
          <Button icon={FileText} onClick={() => go('docs', WORKBENCH_PATH)}>{t('settings.home.view')}</Button>
        </div>
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('home.customize.title')} sub={t('home.customize.sub')} />
        <HomeLayoutEditor onOpenSource={() => go('docs', WORKBENCH_PATH)} />
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('settings.home.preview')} sub={t('settings.home.preview.hint')} />
        {parsed.errors.length > 0 && <p className="settings-hint settings-home-warn" role="status">{t('settings.home.invalid', { n: parsed.errors.length })}</p>}
        <div className="settings-home-cols">
          <Column title={t('settings.home.main')} cards={filterActiveHomeCards(parsed.layout.main)} />
          <Column title={t('settings.home.side')} cards={filterActiveHomeCards(parsed.layout.side)} />
        </div>
      </Card>

      <Overlay open={!!pending && !!plan} onClose={() => setPending(null)} title={pending ? t(`settings.pack.plan.${pending.kind}`, { name: packById(pending.pack)?.name[lang] ?? pending.pack }) : undefined}>
        {pending && plan && (
          <div className="stack gap-3">
            {plan.writes.length === 0 ? <p className="muted">{t('settings.pack.plan.none')}</p> : (
              <>
                <p className="muted">{t('settings.pack.plan.lead', { n: plan.writes.length })}</p>
                <ul className="settings-home-blocks">
                  {plan.writes.map((w) => (
                    <li key={w.path} className="settings-home-block">
                      <Pill tone={w.status === 'modified' ? 'warn' : 'info'}>{t(`settings.pack.st.${w.status}`)}</Pill>
                      <code className="grow clamp-1">{w.path}</code>
                      <span className="faint num">+{w.added} −{w.removed}</span>
                    </li>
                  ))}
                </ul>
                {needsConfirm(plan) && <p className="settings-hint settings-home-warn" role="status">{t('settings.pack.plan.overwrite')}</p>}
              </>
            )}
            {plan.keptStarter.length > 0 && <p className="settings-hint">{t('settings.pack.plan.kept', { n: plan.keptStarter.length })}</p>}
            <p className="settings-hint">{t('settings.pack.plan.safe')}</p>
            {pending.kind === 'switch' && plan.keptStarter.length > 0 && <Check_ checked={overwriteStarter} onChange={() => setOverwriteStarter(!overwriteStarter)} label={t('settings.pack.plan.overwriteStarter')} />}
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button disabled={applying} onClick={() => setPending(null)}>{t('common.cancel')}</Button>
              <Button variant="primary" disabled={applying || (plan.writes.length === 0 && pending.kind !== 'switch')} onClick={() => { void confirm() }}>{t('settings.pack.plan.confirm')}</Button>
            </div>
          </div>
        )}
      </Overlay>
    </div>
  )
}
