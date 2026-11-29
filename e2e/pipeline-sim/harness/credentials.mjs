// In-memory credential loader and secret redactor for pipeline simulation harness.
// NEVER logs, prints, or serializes raw API keys or issued tokens.
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1'
const DEFAULT_MODEL = 'deepseek-flash'

/** Parse `refs.DEEPSEEK_API_KEY` from DSH credentials YAML without external deps. */
function readDshDeepseekKey(credPath = join(homedir(), '.dsh', '.credentials.yaml')) {
  if (!existsSync(credPath)) return ''
  const raw = readFileSync(credPath, 'utf8')
  const lines = raw.split(/\r?\n/)
  let inRefs = false
  for (const line of lines) {
    if (/^refs\s*:/.test(line)) {
      inRefs = true
      continue
    }
    if (inRefs && /^\S/.test(line)) {
      inRefs = false
    }
    if (inRefs) {
      const m = line.match(/^\s+DEEPSEEK_API_KEY\s*:\s*(.+?)\s*$/)
      if (m) {
        let val = m[1].trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1)
        }
        return val.trim()
      }
    }
  }
  return ''
}

export function loadLlmCredentials(overrides = {}) {
  const baseUrl = (overrides.baseUrl || process.env.AA_LLM_BASE_URL || process.env.DEEPSEEK_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const model = overrides.model || process.env.AA_LLM_MODEL || DEFAULT_MODEL
  const screenModel = overrides.screenModel || process.env.AA_LLM_SCREEN_MODEL || model
  let apiKey = overrides.apiKey || process.env.AA_LLM_API_KEY || process.env.DEEPSEEK_API_KEY || ''
  let source = apiKey ? 'env' : 'none'
  if (!apiKey) {
    apiKey = readDshDeepseekKey()
    if (apiKey) source = 'dsh-credentials-yaml'
  }
  if (!apiKey) {
    throw new Error('No live LLM API key found (checked AA_LLM_API_KEY, DEEPSEEK_API_KEY, ~/.dsh/.credentials.yaml). Refusing to run mocked LLM.')
  }
  return { baseUrl, apiKey, model, screenModel, source }
}

export class SecretRedactor {
  #secrets = new Set()

  add(secret) {
    if (typeof secret === 'string' && secret.length >= 8) {
      this.#secrets.add(secret)
    }
    return secret
  }

  redactText(text) {
    let out = String(text ?? '')
    for (const s of this.#secrets) {
      if (out.includes(s)) out = out.replaceAll(s, '<REDACTED>')
    }
    // Defensive scrub of Bearer tokens and sk- keys
    out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/g, 'Bearer <REDACTED>')
    out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '<REDACTED_KEY>')
    out = out.replace(/\baat_[A-Za-z0-9_-]{16,}\b/g, '<REDACTED_TOKEN>')
    out = out.replace(/\baa-admin-[A-Za-z0-9_-]{16,}\b/g, '<REDACTED_ADMIN>')
    return out
  }

  redactJson(value) {
    if (value === null || value === undefined) return value
    if (typeof value === 'string') return this.redactText(value)
    if (Array.isArray(value)) return value.map((v) => this.redactJson(v))
    if (typeof value === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        out[k] = this.redactJson(v)
      }
      return out
    }
    return value
  }
}
