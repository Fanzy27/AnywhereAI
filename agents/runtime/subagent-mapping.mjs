/**
 * Pure subagent channel mappings (list rows + prompt request/error codes), shared by the DSH adapter and the host's
 * channel dispatch. Kept dependency-free on purpose: the standalone chief runtime forks `host.mjs` with only the pinned
 * DSH packages installed, so `host.mjs` must not import `adapter.mjs` (which pulls the protocol package).
 */

// ── subagent channel mappings (pure: unit-tested without a live DSH) ───────────────────────────────────────────────
// DSH 0.2.2-rc.1 `SubagentListEntry` modes; `unknown` is the platform's fallback for a mode this build does not know.
const SUBAGENT_MODES=new Set(['one-shot','continuable','external','unknown'])
/** One DSH descendant row -> protocol `SubagentEntry`; non-child rows (diagnostics) map to undefined. */
export function mapSubagentDescendant(row){
  if(!row||row.kind!=='child'||typeof row.id!=='string'||row.id==='')return undefined
  const mode=SUBAGENT_MODES.has(row.mode)?row.mode:'unknown'
  return {
    id:row.id,
    ...(typeof row.name==='string'&&row.name!==''?{name:row.name}:{}),
    ...(typeof row.label==='string'&&row.label!==''?{label:row.label}:{}),
    mode,
    ...(row.activity==='running'||row.activity==='inactive'?{activity:row.activity}:{}),
    ...(typeof row.parentId==='string'&&row.parentId!==''?{parentId:row.parentId}:{}),
    ...(Number.isInteger(row.depth)&&row.depth>=1?{depth:row.depth}:{}),
    ...(typeof row.hasChildren==='boolean'?{hasChildren:row.hasChildren}:{}),
  }
}
/** `kind:'child'` rows only (diagnostics carry no readable catalog); unknown shape is never invented. */
export function mapSubagentDescendants(rows){
  const out=[]
  for(const row of Array.isArray(rows)?rows:[]){const entry=mapSubagentDescendant(row);if(entry!==undefined)out.push(entry)}
  return out
}
/**
 * DSH `RemoteError` code -> platform error code (contract §1): only `subagent/not-resumable` and
 * `subagent/delivery-unavailable` have a stable platform meaning; everything else is an internal runtime fault.
 */
export function subagentErrorCode(code){
  if(code==='subagent/not-resumable')return'E_SUBAGENT_NOT_RESUMABLE'
  if(code==='subagent/delivery-unavailable')return'E_SUBAGENT_UNAVAILABLE'
  return'E_INTERNAL'
}
const SUBAGENT_FAILURE_TEXT={
  E_SUBAGENT_NOT_RESUMABLE:'the subagent is one-shot or unknown and cannot take a continuation',
  E_SUBAGENT_UNAVAILABLE:'the runtime cannot deliver the subagent message now',
  E_INTERNAL:'subagent operation failed',
}
/** Host-side throwable carrying a platform-known code (the channel relays `error.code` verbatim). */
export function subagentHostError(error){
  const code=subagentErrorCode(typeof error?.code==='string'?error.code:'')
  // Never relay a child id / message body: the platform only needs the stable code.
  return Object.assign(new Error(SUBAGENT_FAILURE_TEXT[code]),{code,...(error!==undefined?{cause:error}:{})})
}
/**
 * The pinned DSH `SubagentRuntime.prompt` request. DSH 0.2.2-rc.1 REQUIRES `parentSessionId` and
 * `mode:'continuable'` in the request (the contract snippet shows the address only): the host resolves the live direct
 * parent from `parentSessionId` and rejects an unknown child. `requestId` is the client-minted UUID message identity.
 */
export function buildSubagentPromptRequest({parentSessionId,childSessionId,text,delivery,requestId}){
  return {requestId,parentSessionId,childSessionId,mode:'continuable',delivery:delivery==='steer'?'steer':'queue',content:[{type:'text',text}]}
}

