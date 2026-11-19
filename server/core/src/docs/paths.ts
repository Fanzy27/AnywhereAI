/** Core (built-in, locked) document paths. custom-modules.md §1.3. */
export const CORE_ROOTS: readonly string[] = ['inbox', 'journal', 'calendar', 'projects', 'people', 'system']
export const ROOT_GUIDE = 'AGENTS.md'

export const coreRootOf = (path: string): string | undefined => {
  if (path === ROOT_GUIDE) return ROOT_GUIDE
  const first = path.split('/')[0] ?? ''
  return CORE_ROOTS.includes(first) ? first : undefined
}
export const isCorePath = (path: string): boolean => coreRootOf(path) !== undefined

/** `scope` entries are path prefixes ("projects/alpha" or "projects/alpha/"); a path is inside when it equals the prefix or sits below it. */
export function inScope(path: string, scope: readonly string[]): boolean {
  return scope.some((s) => { const p = s.replace(/^\/+|\/+$/g, ''); return p !== '' && (path === p || path.startsWith(p + '/')) })
}
