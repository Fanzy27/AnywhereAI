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

function matchesHostPatterns(alias, patterns) {
  let matchedPositive = false;
  for (const pat of patterns) {
    if (!pat) continue;
    if (pat.startsWith('!')) {
      const neg = pat.slice(1);
      if (neg && globToRegExp(neg).test(alias)) return false;
    } else if (globToRegExp(pat).test(alias)) {
      matchedPositive = true;
    }
  }
  return matchedPositive;
}

function expandHostNameTokens(rawHostName, alias) {
  return rawHostName.replace(/%%|%h/g, (m) => (m === '%%' ? '%' : alias));
}

function isUnconditionalMatchAll(val) {
  const args = splitArgs(val);
  return args.length === 1 && args[0].toLowerCase() === 'all';
}

/**
 * Scan `~/.ssh/config` (and unconditional `Include`d files) for concrete SSH host entries.
 * Follows OpenSSH first-match-wins inheritance across concrete `Host`, wildcard `Host`
 * (including `!negated` patterns), `Host *`, and `Match all` blocks.
 * Primary `~/.ssh/config` entries appear first in file order, followed by included hosts.
 * Wildcards, conditional `Match` blocks, and git-only hosts (github.com/gitlab.com/user=git) are skipped.
 */
function scanSshHosts(homeDir = os.homedir(), opts = {}) {
  const maxHosts = Math.max(1, Math.min(500, opts.maxHosts ?? 150));
  const sshDir = path.join(homeDir, '.ssh');
  const rootConfig = path.join(sshDir, 'config');
  if (!fs.existsSync(rootConfig)) return [];

  const visited = new Set();
  const discovered = new Map();
  const rules = [];
  let filesRead = 0;

  function registerAlias(alias, source) {
    let meta = discovered.get(alias);
    if (!meta) {
      meta = { alias, source };
      discovered.set(alias, meta);
    } else if (meta.source !== 'config' && source === 'config') {
      meta.source = 'config';
    }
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

    // Start in top-level unconditional scope (applies to all hosts, like `Host *`).
    let currentRule = { patterns: ['*'], directives: {} };
    let unconditionalScope = true;
    rules.push(currentRule);

    for (const rawLine of content.split(/\r?\n/)) {
      const line = stripComment(rawLine);
      if (!line) continue;
      const parsed = parseDirective(line);
      if (!parsed) continue;
      const [key, val] = parsed;

      if (key === 'include') {
        // Follow unconditional includes (top-level, `Host *`, or `Match all`); skip conditional host-scoped includes.
        if (unconditionalScope) {
          for (const pat of splitArgs(val)) {
            for (const target of expandInclude(pat, homeDir, sshDir)) {
              const rel = path.relative(sshDir, target);
              const src = rel && !rel.startsWith('..') ? rel : path.basename(target);
              parseFile(target, src, depth + 1);
            }
          }
          // Any directives after an inline Include continue in the caller's scope as a fresh ordered rule.
          currentRule = { patterns: ['*'], directives: {} };
          rules.push(currentRule);
        }
        continue;
      }

      if (key === 'match') {
        if (isUnconditionalMatchAll(val)) {
          unconditionalScope = true;
          currentRule = { patterns: ['*'], directives: {} };
          rules.push(currentRule);
        } else {
          unconditionalScope = false;
          currentRule = null;
        }
        continue;
      }

      if (key === 'host') {
        const patterns = splitArgs(val);
        unconditionalScope = patterns.length === 1 && patterns[0] === '*';
        for (const pat of patterns) {
          if (isConcreteAlias(pat)) registerAlias(pat, source);
        }
        currentRule = patterns.length > 0 ? { patterns, directives: {} } : null;
        if (currentRule) rules.push(currentRule);
        continue;
      }

      if (!currentRule) continue;

      const d = currentRule.directives;
      if (key === 'hostname' && d.hostName === undefined) {
        const hn = unquote(val);
        if (hn) d.hostName = hn;
      } else if (key === 'user' && d.user === undefined) {
        const u = unquote(val);
        if (u) d.user = u;
      } else if (key === 'port' && d.port === undefined) {
        const p = Number(unquote(val));
        if (Number.isInteger(p) && p >= 1 && p <= 65535) d.port = p;
      } else if (key === 'identityfile' && d.identityFile === undefined) {
        const idFile = toTildePath(val, homeDir);
        if (idFile) d.identityFile = idFile;
      } else if ((key === 'proxyjump' || key === 'proxycommand') && d.proxy === undefined) {
        const pv = unquote(val);
        if (pv) d.proxy = pv;
      }
    }
  }

  parseFile(rootConfig, 'config', 0);

  const primary = [];
  const included = [];
  for (const meta of discovered.values()) {
    const resolved = {};
    for (const rule of rules) {
      if (!matchesHostPatterns(meta.alias, rule.patterns)) continue;
      const d = rule.directives;
      if (resolved.hostName === undefined && d.hostName !== undefined) {
        resolved.hostName = expandHostNameTokens(d.hostName, meta.alias);
      }
      if (resolved.user === undefined && d.user !== undefined) {
        resolved.user = d.user;
      }
      if (resolved.port === undefined && d.port !== undefined) {
        resolved.port = d.port;
      }
      if (resolved.identityFile === undefined && d.identityFile !== undefined) {
        resolved.identityFile = d.identityFile;
      }
      if (resolved.proxy === undefined && d.proxy !== undefined) {
        resolved.proxy = d.proxy;
      }
    }

    const hostName = resolved.hostName || meta.alias;
    if (resolved.user === 'git') continue;
    if (GIT_HOST_RE.test(meta.alias) || GIT_HOST_RE.test(hostName)) continue;
    const hasProxy = Boolean(resolved.proxy && resolved.proxy.toLowerCase() !== 'none');
    const item = {
      alias: meta.alias,
      hostName,
      ...(resolved.user ? { user: resolved.user } : {}),
      ...(resolved.port ? { port: resolved.port } : {}),
      ...(resolved.identityFile ? { identityFile: resolved.identityFile } : {}),
      ...(hasProxy ? { hasProxy: true } : {}),
      source: meta.source,
    };
    if (meta.source === 'config') primary.push(item);
    else included.push(item);
  }

  return [...primary, ...included].slice(0, maxHosts);
}

module.exports = { scanSshHosts };
