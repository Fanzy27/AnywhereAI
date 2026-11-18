/**
 * Onboarding — the single question: "What is the fewest steps to get me up and running?"
 * 4 steps + a calm "ready" moment (peak-end). Skippable at any time; each step has exactly one primary button.
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Check, Copy } from 'lucide-react'
import type { PageId } from '../../lib/router'
import { Button, Pill, Progress, Segmented, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import type { Lang } from '../../data/types'
import { BODIES } from '../docs/data'
import { DEFAULT_PACK, PACKS, applyResetPlan, packById, packFolders, resetPlan, type PackId } from '../../lib/presets'
import { estimateInterruptions, getPrefs, setPrefs, usePrefs } from './prefs'
import { PairPanel } from './shared'

const PRESETS = {
  quiet: { from: '21:00', to: '09:00', digests: 1 as const },
  balanced: { from: '22:00', to: '08:00', digests: 2 as const },
  active: { from: '23:00', to: '07:00', digests: 3 as const },
}
type Preset = keyof typeof PRESETS
const TOTAL = 4
const PROVIDERS = ['deepseek', 'anthropic', 'openai', 'ccgw'] as const
const URLS: Record<string, string> = { deepseek: 'https://api.deepseek.com', anthropic: 'https://api.anthropic.com', openai: 'https://api.example.com/v1', ccgw: 'http://192.168.1.20:8080' }

export default function Onboarding({ go }: { go: (p: PageId, param?: string) => void }) {
  const t = useT()
  const { lang, setLang, setQuietHours, toast, documentBodies, putDocumentBody } = useStore()
  const p = usePrefs()
  const [step, setStep] = useState(1)          // 1..4, 5 = ready
  const [provider, setProvider] = useState<(typeof PROVIDERS)[number]>('deepseek')
  const [url, setUrl] = useState(URLS.deepseek)
  const [key, setKey] = useState('')
  const [test, setTest] = useState<'idle' | 'testing' | 'ok' | 'nokey'>('idle')
  const [preset, setPreset] = useState<Preset>('balanced')
  const root = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLHeadingElement>(null)

  // First run only: the pack picker is shown while no pack has been written. Skipping = the General pack. Later switching: Settings → Home.
  const pickerOn = !p.packApplied
  const applyPack = (id: PackId) => {
    if (getPrefs().packApplied) return
    const plan = resetPlan(id, 'all-pack-docs', { ...BODIES[lang], ...documentBodies }, lang)
    applyResetPlan(plan, documentBodies, putDocumentBody)
    setPrefs({ pack: id, packApplied: true })
  }
  const exit = (done: boolean) => { if (done) setPrefs({ onboardingDone: true }); else applyPack(DEFAULT_PACK); go('settings') }
  const skipRef = useRef(() => {}); skipRef.current = () => exit(false)
  const finish = () => { applyPack(p.pack); setPrefs({ onboardingDone: true }); setStep(5) }

  // focus management + focus trap + Esc = skip
  useEffect(() => { head.current?.focus() }, [step])
  useEffect(() => {
    const el = root.current; if (!el) return
    const prev = document.activeElement as HTMLElement | null
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.scrim')) { e.preventDefault(); skipRef.current(); return }
      if (e.key !== 'Tab') return
      const f = Array.from(el.querySelectorAll<HTMLElement>('button, input, select, [tabindex="0"]')).filter((x) => !x.hasAttribute('disabled') && x.offsetParent !== null)
      if (!f.length) return
      const first = f[0], last = f[f.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('keydown', key); prev?.focus?.() }
  }, [go])

  const pickPreset = (k: Preset) => { setPreset(k); setQuietHours({ from: PRESETS[k].from, to: PRESETS[k].to }); setPrefs({ digests: PRESETS[k].digests }) }
  const pickProvider = (k: (typeof PROVIDERS)[number]) => { setProvider(k); setUrl(URLS[k]); setTest('idle') }
  const runTest = () => {
    if (!key.trim()) { setTest('nokey'); return }
    setTest('testing'); window.setTimeout(() => setTest('ok'), 700)
  }
  const saveModel = () => { if (key.trim()) setPrefs({ providers: { ...p.providers, [provider]: { url, keySet: true } } }) }

  const next = () => { if (step === 2) saveModel(); step === TOTAL ? finish() : setStep(step + 1) }
  const copyExample = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast(t('onboarding.done.copied'), { tone: 'ok' }) } catch { toast(t('onboarding.done.copyFail')) }
  }

  const ready = step === 5
  const est = estimateInterruptions(PRESETS[preset].from, PRESETS[preset].to, PRESETS[preset].digests)
  const mainLabel = step === TOTAL ? t('onboarding.finish') : t('onboarding.next')

  return (
    <div className="onb" ref={root} role="dialog" aria-modal="true" aria-label={t('onboarding.title')}>
      <header className="onb-top">
        {ready ? <span className="grow" /> : (
          <div className="grow stack gap-2">
            <span className="onb-step" aria-live="polite">{t('onboarding.step', { n: step, m: TOTAL })}</span>
            <Progress value={step / TOTAL} />
          </div>
        )}
        {!ready && <Button variant="ghost" onClick={() => exit(false)}>{t('onboarding.skip')}</Button>}
      </header>

      <main className="onb-main">
        <div className="onb-card">
          {step === 1 && (
            <section className="stack gap-4" aria-labelledby="onb-h">
              <div><h1 id="onb-h" tabIndex={-1} ref={head}>{t('onboarding.s1.title')}</h1><p className="muted">{t('onboarding.s1.sub')}</p></div>
              <div className="stack gap-2">
                <span className="field-label" id="onb-lang-l">{t('onboarding.s1.lang')}</span>
                <Segmented<Lang> label={t('onboarding.s1.lang')} value={lang} options={[{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }]} onChange={setLang} />
              </div>
              {pickerOn ? (
                <div className="onb-packs" role="radiogroup" aria-label={t('onboarding.s1.pack')}>
                  {PACKS.map((k) => (
                    <label key={k.id} className={cx('onb-pack', p.pack === k.id && 'is-on')}>
                      <input type="radio" name="onb-pack" checked={p.pack === k.id} onChange={() => setPrefs({ pack: k.id })} />
                      <span className="row gap-2 between"><strong>{k.name[lang]}</strong>{k.id === DEFAULT_PACK && <Pill tone="accent">{t('onboarding.recommended')}</Pill>}</span>
                      <span className="muted">{k.description[lang]}</span>
                      <span className="settings-hint">{k.persona[lang]}</span>
                      <span className="onb-tree" aria-label={t('onboarding.s1.preview')}>{packFolders(k).map((d) => <code key={d}>{d}/</code>)}</span>
                    </label>
                  ))}
                </div>
              ) : <p className="settings-hint">{t('onboarding.s1.packDone', { name: packById(p.pack)?.name[lang] ?? p.pack })}</p>}
            </section>
          )}

          {step === 2 && (
            <section className="stack gap-4" aria-labelledby="onb-h">
              <div><h1 id="onb-h" tabIndex={-1} ref={head}>{t('onboarding.s2.title')}</h1><p className="muted">{t('onboarding.s2.sub')}</p></div>
              <div><label className="field-label" htmlFor="onb-provider">{t('onboarding.s2.provider')}</label>
                <select id="onb-provider" className="select" value={provider} onChange={(e) => pickProvider(e.target.value as (typeof PROVIDERS)[number])}>
                  {PROVIDERS.map((k) => <option key={k} value={k}>{t(`settings.prov.${k}`)}</option>)}
                </select></div>
              <div><label className="field-label" htmlFor="onb-url">{t('settings.prov.url')}</label><input id="onb-url" className="input num" inputMode="url" value={url} onChange={(e) => { setUrl(e.target.value); setTest('idle') }} /></div>
              <div><label className="field-label" htmlFor="onb-key">{t('settings.prov.key')}</label><input id="onb-key" className="input" type="password" autoComplete="new-password" placeholder={t('settings.prov.key.placeholder')} value={key} onChange={(e) => { setKey(e.target.value); setTest('idle') }} /></div>
              <div className="row gap-3 wrap">
                <Button disabled={test === 'testing'} onClick={runTest}>{test === 'testing' ? t('settings.prov.testing') : t('settings.prov.test')}</Button>
                <span role="status" className={cx('onb-result', test === 'ok' && 'is-ok', test === 'nokey' && 'is-bad')}>
                  {test === 'ok' && <><Check size={16} strokeWidth={2.5} aria-hidden />{t('onboarding.s2.ok')}</>}
                  {test === 'nokey' && t('onboarding.s2.nokey')}
                </span>
              </div>
            </section>
          )}

          {step === 3 && (
            <section className="stack gap-4" aria-labelledby="onb-h">
              <div><h1 id="onb-h" tabIndex={-1} ref={head}>{t('onboarding.s3.title')}</h1><p className="muted">{t('onboarding.s3.sub')}</p></div>
              <PairPanel prefix="onboarding.pair" />
            </section>
          )}

          {step === 4 && (
            <section className="stack gap-4" aria-labelledby="onb-h">
              <div><h1 id="onb-h" tabIndex={-1} ref={head}>{t('onboarding.s4.title')}</h1><p className="muted">{t('onboarding.s4.sub')}</p></div>
              <div className="onb-packs" role="radiogroup" aria-label={t('onboarding.s4.title')}>
                {(Object.keys(PRESETS) as Preset[]).map((k) => (
                  <label key={k} className={cx('onb-pack', preset === k && 'is-on')}>
                    <input type="radio" name="onb-preset" checked={preset === k} onChange={() => pickPreset(k)} />
                    <span className="row gap-2 between"><strong>{t(`onboarding.preset.${k}`)}</strong>{k === 'balanced' && <Pill tone="accent">{t('onboarding.recommended')}</Pill>}</span>
                    <span className="muted">{t(`onboarding.preset.${k}.one`, { from: PRESETS[k].from, to: PRESETS[k].to, n: PRESETS[k].digests })}</span>
                  </label>
                ))}
              </div>
              <p className="onb-est" aria-live="polite">{t('onboarding.s4.est', { n: est.total })}</p>
            </section>
          )}

          {ready && (
            <section className="stack gap-4 onb-ready" aria-labelledby="onb-h">
              <span className="onb-check" aria-hidden><Check size={30} strokeWidth={2.2} /></span>
              <div><h1 id="onb-h" tabIndex={-1} ref={head}>{t('onboarding.done.title')}</h1><p className="muted">{t('onboarding.done.sub')}</p></div>
              <div className="stack gap-2 onb-try">
                <span className="eyebrow">{t('onboarding.done.try')}</span>
                {[1, 2, 3].map((n) => (
                  <button key={n} className="onb-example" onClick={() => copyExample(t(`onboarding.done.ex${n}`))}>
                    <span className="grow">{t(`onboarding.done.ex${n}`)}</span><Copy size={15} strokeWidth={1.8} aria-hidden /><span className="sr-only">{t('onboarding.done.copy')}</span>
                  </button>
                ))}
                <span className="settings-hint">{t('onboarding.done.tryHint')}</span>
              </div>
            </section>
          )}
        </div>
      </main>

      <footer className="onb-foot">
        {ready ? (
          <Button variant="primary" size="lg" block onClick={() => exit(true)}>{t('onboarding.go')}</Button>
        ) : (
          <>
            <Button variant="primary" size="lg" className="onb-main-btn" onClick={next}>{mainLabel}</Button>
            <div className="onb-sec">
              {step > 1 ? <Button variant="ghost" size="lg" icon={ArrowLeft} onClick={() => setStep(step - 1)}>{t('onboarding.back')}</Button> : <span />}
              {(step === 2 || step === 3) && <Button variant="ghost" size="lg" onClick={() => setStep(step + 1)}>{t('onboarding.later')}</Button>}
            </div>
          </>
        )}
      </footer>
    </div>
  )
}
