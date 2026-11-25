// Own mapping of pinned DS-Bot 0.3.8 question/approval views into platform requests.
// DS-Bot card schema + APIs are dependencies (Apache-2.0); no upstream modifications.
export function pendingFromState(state) {
  // Ordinary DSH has native waterfall requests, not DS-Bot state cards.
  const out = [...(state?.nativeRequests ?? [])]
  for (const [sessionId, q] of Object.entries(state?.questions ?? {})) {
    if (typeof q?.id !== 'string' || typeof q.question !== 'string') continue
    out.push({ sessionId, requestId: q.id, native: q, body: { kind: 'app_request', requestId: q.id, type: 'dsh/ask_user', requestKind: 'question', persistent: true, ...(q.callId ? { callId: q.callId } : {}), action: q.question, ...(q.detail ? { detail: q.detail } : {}), questions: [{ id: q.id, text: q.question, options: (q.options ?? []).filter(o => typeof o?.label === 'string').map(o => ({ id: o.label, label: o.label, ...(o.description ? { hint: o.description } : {}) })), multi: q.multiSelect === true, allowOther: q.allowCustom === true }] } })
  }
  for (const a of state?.work?.approvals ?? []) {
    if (typeof a?.id !== 'string' || typeof a.sessionId !== 'string' || a.answerable !== true) continue
    out.push({ sessionId: a.sessionId, requestId: a.id, native: a, body: { kind: 'app_request', requestId: a.id, type: 'dsh/approval', requestKind: 'approval', action: a.tool || a.reason || 'Approval required', detail: [a.reason,a.detail?.text,a.detail?.code].filter(Boolean).join('\n'), options: [{ id:'allow',kind:'allow_once',name:'Allow once' },{ id:'reject',kind:'deny',name:'Reject' }], optionsSource:'native' } })
  }
  return out
}
export function questionAnswer(request, input) {
  const q=request.native; const raw=input?.answers?.[q.id] ?? (typeof input?.optionId==='string' ? input.optionId : undefined)
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('E_DSH_EMPTY_ANSWER')
  let values=[raw]
  if (q.multiSelect === true) { try { const v=JSON.parse(raw); if (Array.isArray(v) && v.every(x=>typeof x==='string')) values=v } catch {} }
  const known=new Set((q.options??[]).map(o=>o.label)); const selected=values.filter(v=>known.has(v)); const custom=values.filter(v=>!known.has(v)).join('\n')
  if (custom && q.allowCustom !== true) throw new Error('E_DSH_INVALID_OPTION')
  if (selected.length>1 && q.multiSelect !== true) throw new Error('E_DSH_INVALID_OPTION')
  return { selected, ...(custom?{custom}:{}) }
}
