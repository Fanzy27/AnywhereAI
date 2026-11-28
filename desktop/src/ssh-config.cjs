// Local OpenSSH ~/.ssh/config scanner (read-only; never reads key contents). Own work.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const GIT_HOST_RE = /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|gitee\.com|codeberg\.org|ssh\.github\.com|e\.coding\.net|git\.woa\.com)$/i;
const MAX_DEPTH = 3;
const MAX_FILES = 64;
const MAX_FILE_BYTES = 1024 * 1024;

/** Strip `#` comments outside double quotes and trim. */
function stripComment(line) {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === '#' && !inQuotes) return line.slice(0, i).trim();
  }
  return line.trim();
}

/** Split an ssh_config directive into [keyword, rest]. Handles whitespace and `=`. */
function parseDirective(line) {
  const m = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.*)$/.exec(line);
  if (!m) return null;
  return [m[1].toLowerCase(), m[2].trim()];
}

/** Split arguments respecting double quotes (used for Host / Include). */
function splitArgs(raw) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (!inQuotes && /\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function unquote(v) {
  const s = v.trim();
  return s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
}

/** Convert a simple glob segment (supporting `*` and `?`) to RegExp. */
function globToRegExp(segment) {
  const esc = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + esc + '$');
}

/** Expand an Include pattern relative to `~/.ssh` (per ssh_config(5)). */
function expandInclude(pattern, homeDir, sshDir) {
  const cleaned = unquote(pattern);
  if (!cleaned) return [];
  const full = cleaned.startsWith('~/')
    ? path.join(homeDir, cleaned.slice(2))
    : path.isAbsolute(cleaned)
      ? cleaned
      : path.join(sshDir, cleaned);
  if (!/[*?]/.test(full)) {
    try { return fs.statSync(full).isFile() ? [full] : []; } catch { return []; }
  }
  const dir = path.dirname(full);
  const base = path.basename(full);
  if (/[*?]/.test(dir)) return []; // keep globbing safe & shallow
  try {
    const re = globToRegExp(base);
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && re.test(e.name))
      .map((e) => path.join(dir, e.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** Normalize a local path under homeDir back to `~/...` for display & portability. */
function toTildePath(p, homeDir) {
  const clean = unquote(p);
  if (!clean) return undefined;
  const prefix = homeDir.endsWith(path.sep) ? homeDir : homeDir + path.sep;
  if (clean.startsWith(prefix)) return '~/' + clean.slice(prefix.length);
  return clean;
}

function isConcreteAlias(pat) {
  if (!pat || pat.startsWith('!') || /[*?]/.test(pat)) return false;
  return /^[A-Za-z0-9._-]+$/.test(pat);
}

/**
 * Scan `~/.ssh/config` (and top-level `Include`d files) for concrete SSH host entries.
 * Primary `~/.ssh/config` entries appear first in file order, followed by included hosts.
 * Wildcards, `Match` blocks, and git-only hosts (github.com/gitlab.com/user=git) are skipped.
 */
function scanSshHosts(homeDir = os.homedir(), opts = {}) {
  const maxHosts = Math.max(1, Math.min(500, opts.maxHosts ?? 150));
  const sshDir = path.join(homeDir, '.ssh');
  const rootConfig = path.join(sshDir, 'config');
  if (!fs.existsSync(rootConfig)) return [];

  const visited = new Set();
  const byAlias = new Map();
  let filesRead = 0;

  function ensureEntry(alias, source) {
    let entry = byAlias.get(alias);
    if (!entry) {
      entry = { alias, source };
      byAlias.set(alias, entry);
    } else if (entry.source !== 'config' && source === 'config') {
      entry.source = 'config';
    }
    return entry;
  }

  function parseFile(filePath, source, depth) {
    if (depth > MAX_DEPTH || filesRead >= MAX_FILES) return;
    let real;
    try { real = fs.realpathSync(filePath); } catch { return; }
    if (visited.has(real)) return;
    visited.add(real);
    let stat;
    try { stat = fs.statSync(real); } catch { return; }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return;
    let content;
    try { content = fs.readFileSync(real, 'utf8'); } catch { return; }
    filesRead++;

    // activeAliases === null => top-level (before any Host/Match); [] => Match or wildcard-only block
    let activeAliases = null;
    let inWildcardStar = false;

    for (const rawLine of content.split(/\r?\n/)) {
      const line = stripComment(rawLine);
      if (!line) continue;
      const parsed = parseDirective(line);
      if (!parsed) continue;
      const [key, val] = parsed;

      if (key === 'include') {
        // Only follow unconditional top-level or `Host *` includes; skip conditional host-scoped includes.
        if (activeAliases === null || inWildcardStar) {
          for (const pat of splitArgs(val)) {
            for (const target of expandInclude(pat, homeDir, sshDir)) {
              const rel = path.relative(sshDir, target);
              const src = rel && !rel.startsWith('..') ? rel : path.basename(target);
              parseFile(target, src, depth + 1);
            }
          }
        }
        continue;
      }

      if (key === 'match') {
        activeAliases = [];
        inWildcardStar = false;
        continue;
      }

      if (key === 'host') {
        const patterns = splitArgs(val);
        inWildcardStar = patterns.length === 1 && patterns[0] === '*';
        activeAliases = patterns.filter(isConcreteAlias);
        for (const alias of activeAliases) ensureEntry(alias, source);
        continue;
      }

      if (!activeAliases || activeAliases.length === 0) continue;

      for (const alias of activeAliases) {
        const entry = ensureEntry(alias, source);
        if (key === 'hostname' && !entry.hostName) {
          entry.hostName = unquote(val);
        } else if (key === 'user' && !entry.user) {
          entry.user = unquote(val);
        } else if (key === 'port' && entry.port === undefined) {
          const p = Number(unquote(val));
          if (Number.isInteger(p) && p >= 1 && p <= 65535) entry.port = p;
        } else if (key === 'identityfile' && !entry.identityFile) {
          const idFile = toTildePath(val, homeDir);
          if (idFile) entry.identityFile = idFile;
        } else if (key === 'proxyjump' || key === 'proxycommand') {
          if (unquote(val).toLowerCase() !== 'none') entry.hasProxy = true;
        }
      }
    }
  }

  parseFile(rootConfig, 'config', 0);

  const primary = [];
  const included = [];
  for (const entry of byAlias.values()) {
    const hostName = entry.hostName || entry.alias;
    if (entry.user === 'git') continue;
    if (GIT_HOST_RE.test(entry.alias) || GIT_HOST_RE.test(hostName)) continue;
    const item = {
      alias: entry.alias,
      hostName,
      ...(entry.user ? { user: entry.user } : {}),
      ...(entry.port ? { port: entry.port } : {}),
      ...(entry.identityFile ? { identityFile: entry.identityFile } : {}),
      ...(entry.hasProxy ? { hasProxy: true } : {}),
      source: entry.source,
    };
    if (entry.source === 'config') primary.push(item);
    else included.push(item);
  }

  return [...primary, ...included].slice(0, maxHosts);
}

module.exports = { scanSshHosts };
