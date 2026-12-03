/**
 * Chinese word segmentation hook for FTS (dev-standards §5: "nodejieba application-layer tokenisation + tsvector, no pg_jieba"). Own work.
 * `nodejieba` 3.5.8 (MIT, native addon via node-pre-gyp; prebuilt or built from source with a C++ toolchain) is an OPTIONAL dependency: when it
 * cannot be loaded the hook is simply absent and search falls back to the 'simple' tsvector + substring match (documented in README).
 * The same function tokenises documents (-> documents.fts_tokens) and queries, so a query word matches the words of the body.
 */
import { createRequire } from 'node:module'
import type { Log } from '../util/logger.ts'

export type Tokenizer = (text: string) => string
export type TokenizerEngine = 'nodejieba' | 'custom' | 'none'
interface Jieba { cutForSearch(s: string): string[]; load?(): void }

const HAS_WORDCHAR = /[\p{L}\p{N}]/u
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const ASCII_WORD_RE = /[a-z0-9_]+/g
/** Non-CJK Unicode word runs (Latin, digits, underscore, accented scripts) preserved intact without passing through CJK HMM segmentation. */
const NON_CJK_WORD_RE = /[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\s\p{P}\p{S}]+(?:_[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\s\p{P}\p{S}]+)*/gu
const engines = new WeakMap<Tokenizer, 'nodejieba' | 'custom'>()

/** Report which tokenization engine a Tokenizer hook uses (`'nodejieba'`, `'custom'`, or `'none'`). */
export function getTokenizerStatus(tok?: Tokenizer): { engine: TokenizerEngine } {
  if (!tok) return { engine: 'none' }
  return { engine: engines.get(tok) ?? 'custom' }
}

/** Pure part (testable without the native module): segment with `cut`, keep tokens with a letter/digit, de-duplicate, join by space. */
export function joinTokens(cut: (s: string) => string[], text: string, maxChars = 200_000): string {
  const seen = new Set<string>()
  for (const t of cut(text.slice(0, maxChars))) { const w = t.trim().toLowerCase(); if (w !== '' && HAS_WORDCHAR.test(w)) seen.add(w) }
  return [...seen].join(' ')
}

/** Pure-TS opt-in CJK bigram + ASCII word tokenizer for deployments without native `nodejieba`. */
export function createCjkBigramTokenizer(): Tokenizer {
  const tok: Tokenizer = (text) => joinTokens((s) => {
    const out: string[] = []
    const lower = s.toLowerCase()
    for (const m of lower.matchAll(ASCII_WORD_RE)) out.push(m[0])
    for (const m of lower.matchAll(CJK_RUN_RE)) {
      const run = m[0]
      if (run.length === 1) { out.push(run); continue }
      for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2))
    }
    return out
  }, text)
  engines.set(tok, 'custom')
  return tok
}

/** undefined when nodejieba is not installed / not built for this platform. */
export function loadJiebaTokenizer(log?: Log, opts?: { requireFn?: (id: string) => unknown }): Tokenizer | undefined {
  try {
    const req = opts?.requireFn ?? createRequire(import.meta.url)
    const j = req('nodejieba') as Jieba | undefined
    if (!j || typeof j.cutForSearch !== 'function') {
      throw new Error('nodejieba module missing cutForSearch()')
    }
    j.cutForSearch('预热')                                  // forces the dictionaries to load now (a broken install throws here, not at the first write)
    log?.info('nodejieba tokenizer enabled')
    // Only pass CJK runs to nodejieba's cutForSearch(): nodejieba 3.5.x shatters ASCII/Latin words
    // (e.g. "PostgreSQL" -> ['P','o','s','t',...]) into single letters, turning English FTS queries into letter-soup matches.
    const tok: Tokenizer = (text) => joinTokens((s) => {
      const out: string[] = []
      for (const m of s.matchAll(NON_CJK_WORD_RE)) out.push(m[0])
      for (const m of s.matchAll(CJK_RUN_RE)) {
        for (const seg of j.cutForSearch(m[0])) out.push(seg)
      }
      return out
    }, text)
    engines.set(tok, 'nodejieba')
    return tok
  } catch (e) {
    log?.warn({ err: (e as Error).message.split('\n')[0] }, 'nodejieba unavailable: Chinese search falls back to substring match')
    return undefined
  }
}
