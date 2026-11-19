/**
 * Path helpers for data-location validation (own work; the symlink-aware `real()` / `within()` idea comes from
 * DS-Bot app/src/copy-tree.mjs, Apache-2.0, re-written in TypeScript).
 */
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from 'node:path'

/** `inner` equals or lies inside `outer` (lexical, both resolved). Case-insensitive drive letters on Windows paths. */
export function within(inner: string, outer: string): boolean {
  const rel = relative(resolve(outer), resolve(inner))
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !isAbsolute(rel) && !/^[a-z]:/i.test(rel))
}

/** The path as the file system has it: follows links from the deepest part that exists, so a link cannot hide nesting. */
export function real(path: string): string {
  const rest: string[] = []
  let at = resolve(path)
  while (!existsSync(at)) {
    const up = dirname(at)
    if (up === at) return resolve(path)
    rest.unshift(basename(at))
    at = up
  }
  return join(realpathSync.native(at), ...rest)
}

/** Expand a leading `~` / `~/` using `home`; other input is returned unchanged. */
export function expandTilde(p: string, home: string): string {
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2))
  return p
}

/** a path under `home` becomes `~/<rest>`; used to print denied locations without personal paths. */
export function tildify(p: string, home: string): string {
  const rel = relative(home, p)
  if (rel === '') return '~'
  return !rel.startsWith('..') && !isAbsolute(rel) ? `~/${rel.split(sep).join('/')}` : p
}
