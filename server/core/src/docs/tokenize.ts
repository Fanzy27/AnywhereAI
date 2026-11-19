/**
 * Chinese word segmentation hook for FTS (dev-standards §5: "nodejieba application-layer tokenisation + tsvector, no pg_jieba"). Own work.
 * `nodejieba` 3.5.8 (MIT, native addon via node-pre-gyp; prebuilt or built from source with a C++ toolchain) is an OPTIONAL dependency: when it
 * cannot be loaded the hook is simply absent and search falls back to the 'simple' tsvector + substring match (documented in README).
 * The same function tokenises documents (-> documents.fts_tokens) and queries, so a query word matches the words of the body.
 */
import { createRequire } from 'node:module'
import type { Log } from '../util/logger.ts'

export type Tokenizer = (text: string) => string
interface Jieba { cutForSearch(s: string): string[]; load?(): void }

const HAS_WORDCHAR = /[\p{L}\p{N}]/u

/** Pure part (testable without the native module): segment with `cut`, keep tokens with a letter/digit, de-duplicate, join by space. */
export function joinTokens(cut: (s: string) => string[], text: string, maxChars = 200_000): string {
  const seen = new Set<string>()
  for (const t of cut(text.slice(0, maxChars))) { const w = t.trim().toLowerCase(); if (w !== '' && HAS_WORDCHAR.test(w)) seen.add(w) }
  return [...seen].join(' ')
}

/** undefined when nodejieba is not installed / not built for this platform. */
export function loadJiebaTokenizer(log?: Log): Tokenizer | undefined {
  try {
    const j = createRequire(import.meta.url)('nodejieba') as Jieba
    j.cutForSearch('预热')                                  // forces the dictionaries to load now (a broken install throws here, not at the first write)
    log?.info('nodejieba tokenizer enabled')
    return (text) => joinTokens((s) => j.cutForSearch(s), text)
  } catch (e) {
    log?.warn({ err: (e as Error).message.split('\n')[0] }, 'nodejieba unavailable: Chinese search falls back to substring match')
    return undefined
  }
}
