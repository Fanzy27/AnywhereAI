/** Model credentials are validated and stored by the desktop main process, never in preferences. Own work. */
import { Suspense, lazy, useEffect, useState } from 'react'
import { Button, Card } from '../../ui'
import { useT } from '../../lib/i18n'
import { setHub } from '../../lib/api'
import { setupValue, type ModelInput } from '../../lib/setup'
import { getPrefs, setPrefs } from './prefs'
const AssistantChat = lazy(() => import('../chat'))
export function ModelConfiguration() {
 const t = useT(), bridge = window.aaSetup
 const [protocol,setProtocol] = useState<ModelInput['protocol']>('anthropic')
 const [url,setUrl] = useState('https://api.anthropic.com'), [model,setModel] = useState(''), [key,setKey] = useState('')
 const [assistant,setAssistant] = useState<string|null>(null)
 const [busy,setBusy] = useState(false), [latency,setLatency] = useState<number|null>(null), [error,setError] = useState(''), [configured,setConfigured] = useState(false)
 useEffect(() => { if (!bridge) return; void setupValue(bridge.status()).then(s => { if (s.model?.configured) { setConfigured(true); setProtocol(s.model.protocol === 'openai' ? 'openai' : 'anthropic'); setUrl(s.model.url); setModel(s.model.model) } }).catch(() => {}) }, [])
 const test = async () => {
  if (!bridge) return
  setBusy(true);setError('');setLatency(null)
  try { const r = await setupValue(bridge.configureModel({protocol,url,model:model.trim(),key:key.trim()}));setLatency(r.latencyMs);setConfigured(true);setKey('');setPrefs({providers:{...getPrefs().providers,[protocol]:{url,keySet:true}}}) }
  catch (e) {setError(e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_MODEL_CONNECTION')}
  finally {setBusy(false)}
 }
 return <Card className="settings-card"><div className="stack gap-3"><h3>{t('first.model.title')}</h3><p className="settings-hint">{t('first.model.sub')}</p>{!bridge ? <p className="onb-notice">{t('first.model.web')}</p> : <>
 <div><label className="field-label" htmlFor="settings-api-protocol">{t('first.model.protocol')}</label><select id="settings-api-protocol" className="select" value={protocol} onChange={e=>{const v=e.target.value as ModelInput['protocol'];setProtocol(v);setUrl(v==='anthropic'?'https://api.anthropic.com':'https://api.openai.com/v1');setConfigured(false);setLatency(null)}}><option value="anthropic">Anthropic Messages / Claude Code</option><option value="openai">OpenAI Responses / Codex</option></select></div>
 <div><label className="field-label" htmlFor="settings-api-url">{t('settings.prov.url')}</label><input id="settings-api-url" className="input" inputMode="url" value={url} onChange={e=>{setUrl(e.target.value);setConfigured(false);setLatency(null)}} /></div>
 <div><label className="field-label" htmlFor="settings-api-model">{t('first.model.name')}</label><input id="settings-api-model" className="input" value={model} onChange={e=>{setModel(e.target.value);setConfigured(false);setLatency(null)}} /></div>
 <div><label className="field-label" htmlFor="settings-api-key">{t('settings.prov.key')}</label><input id="settings-api-key" className="input" type="password" autoComplete="new-password" value={key} onChange={e=>{setKey(e.target.value);setLatency(null)}} /><p className="settings-hint">{configured?t('settings.prov.key.set'):t('settings.prov.key.unset')}</p></div>
 <div><Button disabled={busy||!key.trim()||!model.trim()} onClick={()=>void test()}>{t(busy?'first.busy':'first.model.test')}</Button></div>
 <Button disabled={busy || !configured} onClick={() => { if (!bridge) return; setBusy(true); void setupValue(bridge.openAssistant()).then(r => { setHub(r.hub); setAssistant(r.sessionId) }).catch(e => setError(e.message)).finally(() => setBusy(false)) }}>{t('first.assistant.open')}</Button>
 {assistant && <section className="onb-assistant" role="dialog" aria-modal="true" aria-label={t('first.assistant.title')}><header><h2>{t('first.assistant.title')}</h2><Button onClick={() => setAssistant(null)}>{t('first.assistant.back')}</Button></header><Suspense fallback={<p>{t('first.busy')}</p>}><AssistantChat param={assistant} go={(_p,id) => { if (id) setAssistant(id) }} /></Suspense></section>}
 {latency!==null && <p className="onb-result is-ok" role="status">{t('first.model.ok',{n:latency})}</p>}{error&&<p className="onb-result is-bad" role="alert">{error === 'E_SECURE_STORAGE_UNAVAILABLE' ? t('first.error.keychain') : t('first.error',{code:error})}</p>}
 </>}</div></Card>
}
