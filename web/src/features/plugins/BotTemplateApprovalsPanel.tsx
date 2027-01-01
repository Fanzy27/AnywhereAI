/**
 * Bot Template Upgrade & Pending Tool / Outbound Domain Approval Panel (`0.2.0` Phase 2A).
 *
 * Allows users to:
 *  - Review and approve/reject newly added `tier: 'act'` tools or `network:outbound` domains
 *    introduced by a Bot template upgrade (`pending_user_approval`).
 *  - Switch between `append_rules` (auto-updating template base + appended user rules) and
 *    `fork_override` (`merge3` three-way merge with conflict inspection & resolution).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import {
  decideBotTemplateApprovalApi,
  fetchBotTemplateState,
  updateBotTemplatePromptApi,
  type BotTemplatePromptState,
} from '../../lib/api/plugins'
import { Button, Pill } from '../../ui'

export interface BotTemplateApprovalsPanelProps {
  botId: string
  onUpdated?: (state: BotTemplatePromptState) => void
}

export function BotTemplateApprovalsPanel({ botId, onUpdated }: BotTemplateApprovalsPanelProps) {
  const t = useT()
  const { toast } = useStore()
  const [state, setState] = useState<BotTemplatePromptState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [mode, setMode] = useState<'append_rules' | 'fork_override'>('append_rules')
  const [rulesDraft, setRulesDraft] = useState('')
  const [forkDraft, setForkDraft] = useState('')
  const [savingPrompt, setSavingPrompt] = useState(false)
  const reqSeqRef = useRef(0)
  const botIdRef = useRef(botId)
  botIdRef.current = botId

  const syncFromState = (next: BotTemplatePromptState) => {
    setState(next)
    setMode(next.userPromptMode)
    setRulesDraft(next.userRulesText ?? '')
    setForkDraft(next.userForkedPrompt ?? next.templateBasePrompt ?? '')
  }

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const res = await fetchBotTemplateState(botId)
      if (seq !== reqSeqRef.current) return
      syncFromState(res.state)
    } catch (err) {
      if (seq !== reqSeqRef.current) return
      setState(null)
      setLoadError(err instanceof Error ? err.message : t('plugins.botTemplate.loadFailed'))
    } finally {
      if (seq === reqSeqRef.current) setLoading(false)
    }
  }, [botId, t])

  useEffect(() => { void load() }, [load])

  const decide = async (approvalId: string, decision: 'approve' | 'reject') => {
    const reqBotId = botId
    setBusyId(approvalId)
    try {
      const res = await decideBotTemplateApprovalApi(reqBotId, approvalId, decision)
      if (reqBotId !== botIdRef.current) return
      syncFromState(res.state)
      onUpdated?.(res.state)
      toast(t(decision === 'approve' ? 'plugins.botTemplate.approvedToast' : 'plugins.botTemplate.rejectedToast'), { tone: 'ok' })
    } catch (err) {
      if (reqBotId !== botIdRef.current) return
      toast(err instanceof Error ? err.message : t('plugins.botTemplate.decideFailed'), { tone: 'danger' })
    } finally {
      if (reqBotId === botIdRef.current) setBusyId(null)
    }
  }

  const savePrompt = async () => {
    const reqBotId = botId
    setSavingPrompt(true)
    try {
      const res = await updateBotTemplatePromptApi(reqBotId, {
        userPromptMode: mode,
        ...(mode === 'append_rules'
          ? { userRulesText: rulesDraft }
          : { userForkedPrompt: forkDraft, resolveConflict: true }),
      })
      if (reqBotId !== botIdRef.current) return
      syncFromState(res.state)
      onUpdated?.(res.state)
      toast(t('plugins.botTemplate.promptSaved'), { tone: 'ok' })
    } catch (err) {
      if (reqBotId !== botIdRef.current) return
      toast(err instanceof Error ? err.message : t('plugins.botTemplate.promptSaveFailed'), { tone: 'danger' })
    } finally {
      if (reqBotId === botIdRef.current) setSavingPrompt(false)
    }
  }

  if (loading) return null
  if (loadError) {
    return (
      <div className="settings-hint" role="alert" data-testid="bot-template-load-error">
        {loadError}
      </div>
    )
  }
  if (!state || !state.templateId) return null

  const pendingApprovals = state.pendingToolApprovals.filter((a) => a.status === 'pending_user_approval')

  return (
    <div className="stack gap-3" data-testid="bot-template-approvals-panel">
      <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
        <strong>{t('plugins.botTemplate.title')}</strong>
        <Pill>{state.templateId}</Pill>
        {state.approvedTemplateVersion && <Pill tone="ok">v{state.approvedTemplateVersion}</Pill>}
        {state.hasPromptConflict && <Pill tone="warn">{t('plugins.botTemplate.conflictBadge')}</Pill>}
      </div>

      {pendingApprovals.length > 0 && (
        <div className="stack gap-2" data-testid="bot-template-pending-list">
          <div className="settings-hint">{t('plugins.botTemplate.pendingHint', { count: pendingApprovals.length })}</div>
          {pendingApprovals.map((item) => (
            <div key={item.id} className="settings-panel row gap-2" style={{ alignItems: 'center', justifyContent: 'space-between' }} data-approval-id={item.id}>
              <div className="stack gap-1">
                <div className="row gap-2" style={{ alignItems: 'center' }}>
                  <Pill tone="warn">{item.kind === 'act_tool' ? t('plugins.botTemplate.kindActTool') : t('plugins.botTemplate.kindDomain')}</Pill>
                  <code>{item.target}</code>
                </div>
                {item.reason && <span className="settings-hint">{item.reason}</span>}
              </div>
              <div className="row gap-1">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busyId === item.id}
                  onClick={() => void decide(item.id, 'approve')}
                >
                  {t('plugins.botTemplate.approve')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busyId === item.id}
                  onClick={() => void decide(item.id, 'reject')}
                >
                  {t('plugins.botTemplate.reject')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="stack gap-2">
        {state.templateBasePrompt && (
          <details className="settings-panel">
            <summary className="settings-hint">{t('plugins.botTemplate.basePromptPreview')}</summary>
            <pre className="sdui-md-pre" style={{ marginTop: 8, whiteSpace: 'pre-wrap' }}>{state.templateBasePrompt}</pre>
          </details>
        )}
        <div className="row gap-2">
          <Button size="sm" variant={mode === 'append_rules' ? 'primary' : 'ghost'} onClick={() => setMode('append_rules')}>
            {t('plugins.botTemplate.modeAppend')}
          </Button>
          <Button size="sm" variant={mode === 'fork_override' ? 'primary' : 'ghost'} onClick={() => setMode('fork_override')}>
            {t('plugins.botTemplate.modeFork')}
          </Button>
        </div>

        {mode === 'append_rules' ? (
          <textarea
            className="sdui-textarea"
            rows={4}
            value={rulesDraft}
            placeholder={t('plugins.botTemplate.rulesPlaceholder')}
            onChange={(e) => setRulesDraft(e.target.value)}
          />
        ) : (
          <textarea
            className="sdui-textarea"
            rows={6}
            value={forkDraft}
            placeholder={t('plugins.botTemplate.forkPlaceholder')}
            onChange={(e) => setForkDraft(e.target.value)}
          />
        )}

        <div>
          <Button size="sm" variant="primary" disabled={savingPrompt} onClick={() => void savePrompt()}>
            {t('plugins.botTemplate.savePrompt')}
          </Button>
        </div>
      </div>
    </div>
  )
}
