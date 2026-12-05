"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");

const MAX_LOCAL_VAULT_BACKUPS = 5;
const BOOTSTRAP_DOC_PATHS = new Set([
  "memory",
  "bots/AGENTS.md",
  "bots/org",
  "bots/chief/memory",
]);
const BOT_RUNTIME_DOC_RE = /^bots\/[^/]+\/(memory|profile)$/;
const MEMORY_DOC_RE = /^(?:memory|bots\/[^/]+\/memory|journal\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}|daily\/\d{4}-\d{2}-\d{2})$/;
const SYSTEM_DOC_RE = /^(?:system\/|.*\/AGENTS\.md$|AGENTS\.md$)/i;

function isBootstrapDoc(doc) {
  if (!doc || doc.session !== "system") return false;
  return BOOTSTRAP_DOC_PATHS.has(doc.path) || BOT_RUNTIME_DOC_RE.test(doc.path);
}

/** Deterministic Vault/Hub namespace key matching `node/src/manager.ts#hubNamespaceKey`. */
function hubVaultKey(mode, rawUrl) {
  if (mode === "local") return "local";
  const s = String(rawUrl || "").trim();
  if (!s) return "local";
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (mode !== "remote" && (host === "127.0.0.1" || host === "localhost" || host === "::1")) return "local";
    const proto = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
    const port =
      u.port && !((proto === "http:" && u.port === "80") || (proto === "https:" && u.port === "443"))
        ? ":" + u.port
        : "";
    const basePath = u.pathname.replace(/\/api\/v1\/link\/?$/i, "").replace(/\/+$/, "");
    const canonical = `${proto}//${host}${port}${basePath}`;
    return "remote-" + createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  } catch {
    return "remote-" + createHash("sha256").update(s).digest("hex").slice(0, 16);
  }
}

function copyTreeSafe(srcDir, dstDir, { excludeDotRoot = false } = {}) {
  if (!fs.existsSync(srcDir)) return 0;
  let copied = 0;
  const walk = (curSrc, curDst, depth) => {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (excludeDotRoot && depth === 0 && ent.name.startsWith(".")) continue;
      if (ent.name.startsWith(".aa-")) continue;
      const from = path.join(curSrc, ent.name);
      const to = path.join(curDst, ent.name);
      if (ent.isDirectory()) {
        fs.mkdirSync(to, { recursive: true, mode: 0o700 });
        walk(from, to, depth + 1);
      } else if (ent.isFile()) {
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
        fs.copyFileSync(from, to);
        copied++;
      }
    }
  };
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  walk(srcDir, dstDir, 0);
  return copied;
}

function hasAnyUserVaultFiles(vaultDir) {
  if (!vaultDir || !fs.existsSync(vaultDir)) return false;
  const stack = [vaultDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink() || ent.name.startsWith(".")) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) return true;
    }
  }
  return false;
}

function clearDirectoryContents(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    try {
      fs.rmSync(full, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = filePath + ".tmp-" + randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function snapshotLocalVault(vaultDir, homeDir, prefix = "local-vault") {
  if (!hasAnyUserVaultFiles(vaultDir)) return undefined;
  const backupsRoot = path.join(homeDir, "backups");
  fs.mkdirSync(backupsRoot, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(backupsRoot, `${prefix}-${stamp}`);
  const tmp = dest + ".tmp-" + randomBytes(4).toString("hex");
  try {
    const count = copyTreeSafe(vaultDir, tmp, { excludeDotRoot: true });
    if (count === 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      return undefined;
    }
    fs.renameSync(tmp, dest);
    const oldDirs = fs
      .readdirSync(backupsRoot)
      .filter((n) => n.startsWith(prefix + "-") && !n.includes(".tmp-"))
      .sort();
    while (oldDirs.length > MAX_LOCAL_VAULT_BACKUPS) {
      const oldest = oldDirs.shift();
      if (oldest) {
        fs.rmSync(path.join(backupsRoot, oldest), { recursive: true, force: true });
      }
    }
    return dest;
  } catch {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return undefined;
  }
}

/**
 * Safely park/restore `~/AnywhereAI/Vault` when switching between Local Edition and Remote Server
 * (or between two different remote servers), preventing cross-Hub silent uploads, E_CONFLICT freezes,
 * and reverse local-Core contamination when toggling back to Local Mode.
 */
function prepareVaultForHubSwitch({
  vaultDir,
  homeDir,
  prevMode,
  prevHubUrl,
  nextMode,
  nextHubUrl,
  preserveLocalBackup = true,
}) {
  if (!vaultDir || !homeDir) return { switched: false };
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  const ownerFile = path.join(homeDir, "node", "vault-owner.json");
  const cacheRoot = path.join(homeDir, "vault-cache");
  const nextKey = hubVaultKey(nextMode, nextHubUrl);
  const existingOwner = readJsonSafe(ownerFile);
  const prevKey =
    existingOwner && typeof existingOwner.key === "string" && existingOwner.key
      ? existingOwner.key
      : prevMode
        ? hubVaultKey(prevMode, prevHubUrl)
        : hasAnyUserVaultFiles(vaultDir)
          ? "local"
          : nextKey;

  if (prevKey === nextKey) {
    writeJsonAtomic(ownerFile, {
      mode: nextMode,
      key: nextKey,
      hubUrl: nextMode === "local" ? null : nextHubUrl || null,
      updatedAt: Date.now(),
    });
    return { switched: false, fromKey: prevKey, toKey: nextKey };
  }

  let backupDir;
  if (prevKey === "local" && preserveLocalBackup) {
    backupDir = snapshotLocalVault(vaultDir, homeDir, "local-vault");
  }

  // Park current Vault contents under `<home>/vault-cache/<prevKey>/` atomically.
  if (hasAnyUserVaultFiles(vaultDir) || fs.existsSync(path.join(vaultDir, ".anywhereai-vault-state.json"))) {
    fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
    const prevCacheDir = path.join(cacheRoot, prevKey);
    const tmpPark = prevCacheDir + ".tmp-" + randomBytes(4).toString("hex");
    try {
      copyTreeSafe(vaultDir, tmpPark, { excludeDotRoot: false });
      fs.rmSync(prevCacheDir, { recursive: true, force: true });
      fs.renameSync(tmpPark, prevCacheDir);
    } catch {
      try {
        fs.rmSync(tmpPark, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  // Clear active Vault directory and restore target hub's parked cache (if any).
  clearDirectoryContents(vaultDir);
  const nextCacheDir = path.join(cacheRoot, nextKey);
  if (fs.existsSync(nextCacheDir)) {
    try {
      copyTreeSafe(nextCacheDir, vaultDir, { excludeDotRoot: false });
    } catch {
      /* best effort: Hub will re-mirror cleanly */
    }
  }

  writeJsonAtomic(ownerFile, {
    mode: nextMode,
    key: nextKey,
    hubUrl: nextMode === "local" ? null : nextHubUrl || null,
    updatedAt: Date.now(),
  });
  return { switched: true, fromKey: prevKey, toKey: nextKey, ...(backupDir ? { backupDir } : {}) };
}

function emptyHubSummary(hubId = "hub_empty") {
  return {
    version: 1,
    hubId,
    generatedAt: Date.now(),
    hasUserData: false,
    docs: {
      total: 0,
      userDocs: 0,
      memoryDocs: 0,
      folders: 0,
      assets: 0,
      lastUpdatedAt: null,
      samplePaths: [],
    },
    chief: {
      hasSession: false,
      sessionCount: 0,
      turnCount: 0,
      messageCount: 0,
      lastAt: null,
      memoryChars: 0,
      modelConfigured: false,
      modelName: null,
      protocol: null,
      subordinateBotsCount: 0,
      subordinateBotNames: [],
    },
    sessions: {
      total: 0,
      chiefSessions: 0,
      botSessions: 0,
      cliSessions: 0,
      archivedSessions: 0,
      lastAt: null,
    },
    structured: {
      projects: 0,
      tasks: 0,
      sources: 0,
      rules: 0,
      watchers: 0,
      reminders: 0,
      mcpServers: 0,
      builtinBotRules: 0,
      calendarAccounts: 0,
    },
    recentActivityAt: null,
  };
}

async function fetchJson(url, { method = "GET", token, body, timeoutMs = 20_000, fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: {
      accept: "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  const json = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, json };
}

/**
 * Inspect a Hub via `/api/v1/migration/summary`, with graceful fallback to standard REST routes
 * when connecting to an older server that has not yet upgraded to the migration endpoints.
 */
async function inspectHubSummary(baseUrl, token, { fetchImpl = globalThis.fetch } = {}) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const primary = await fetchJson(base + "/api/v1/migration/summary", { token, fetchImpl });
  if (primary.ok && primary.json?.summary) {
    return { summary: primary.json.summary, supportsMigrationApi: true };
  }
  if (primary.status !== 404 && primary.status !== 405 && primary.status !== 501) {
    const code = primary.json?.error?.code || "E_CONNECTION_FAILED";
    const err = new Error(code);
    err.code = code;
    err.detail = primary.json?.error?.message || `HTTP ${primary.status}`;
    throw err;
  }

  // Fallback for older servers: probe docs + sessions + projects + chief-model.
  const [docsRes, sessRes, projRes, modelRes] = await Promise.all([
    fetchJson(base + "/api/v1/docs", { token, fetchImpl }).catch(() => ({ ok: false, json: null })),
    fetchJson(base + "/api/v1/sessions?limit=100", { token, fetchImpl }).catch(() => ({ ok: false, json: null })),
    fetchJson(base + "/api/v1/projects", { token, fetchImpl }).catch(() => ({ ok: false, json: null })),
    fetchJson(base + "/api/v1/server/chief-model", { token, fetchImpl }).catch(() => ({ ok: false, json: null })),
  ]);

  const summary = emptyHubSummary("hub_legacy_" + createHash("sha256").update(base).digest("hex").slice(0, 12));
  const docs = Array.isArray(docsRes.json?.docs)
    ? docsRes.json.docs
    : Array.isArray(docsRes.json?.documents)
      ? docsRes.json.documents
      : [];
  summary.docs.total = docs.length;
  for (const d of docs) {
    if (isBootstrapDoc(d)) continue;
    summary.docs.userDocs++;
    if (MEMORY_DOC_RE.test(d.path || "")) summary.docs.memoryDocs++;
    if (typeof d.updatedAt === "number" && (summary.docs.lastUpdatedAt === null || d.updatedAt > summary.docs.lastUpdatedAt)) {
      summary.docs.lastUpdatedAt = d.updatedAt;
    }
    if (summary.docs.samplePaths.length < 8 && !SYSTEM_DOC_RE.test(d.path || "")) {
      summary.docs.samplePaths.push(d.path);
    }
  }

  const sessions = Array.isArray(sessRes.json?.sessions) ? sessRes.json.sessions : [];
  for (const s of sessions) {
    if (s.worker) continue;
    if (s.state === "archived") summary.sessions.archivedSessions++;
    const aid = String(s.agentId || "").toLowerCase();
    const turns = Number(s.turnCount || 0);
    const lastAt = typeof s.lastAt === "number" ? s.lastAt : 0;
    if (lastAt && (summary.sessions.lastAt === null || lastAt > summary.sessions.lastAt)) summary.sessions.lastAt = lastAt;
    if (aid === "dsh" || aid === "chief") {
      summary.sessions.chiefSessions++;
      summary.chief.sessionCount++;
      summary.chief.turnCount += turns;
      if (lastAt && (summary.chief.lastAt === null || lastAt > summary.chief.lastAt)) summary.chief.lastAt = lastAt;
    } else if (aid.startsWith("bot_") || aid.startsWith("server-bot")) {
      summary.sessions.botSessions++;
    } else {
      summary.sessions.cliSessions++;
    }
  }
  summary.sessions.total = summary.sessions.chiefSessions + summary.sessions.botSessions + summary.sessions.cliSessions;
  summary.chief.hasSession = summary.chief.turnCount > 0;

  const projects = Array.isArray(projRes.json?.projects) ? projRes.json.projects : [];
  summary.structured.projects = projects.filter((p) => p && p.status !== "archived").length;

  if (modelRes.ok && modelRes.json) {
    summary.chief.modelConfigured = Boolean(modelRes.json.configured);
    summary.chief.modelName = modelRes.json.configured ? modelRes.json.primaryModel || null : null;
    summary.chief.protocol = modelRes.json.configured ? modelRes.json.protocol || null : null;
  }

  summary.hasUserData =
    summary.docs.userDocs > 0 ||
    summary.chief.hasSession ||
    summary.sessions.botSessions > 0 ||
    summary.sessions.cliSessions > 0 ||
    summary.structured.projects > 0;
  summary.recentActivityAt =
    Math.max(summary.docs.lastUpdatedAt || 0, summary.sessions.lastAt || 0, summary.chief.lastAt || 0) || null;

  return { summary, supportsMigrationApi: false };
}

/** Build a local preview against an older server that lacks `/api/v1/migration/preview`. */
async function buildLegacyPreview(localBundle, remoteUrl, remoteToken, remoteSummary, { fetchImpl = globalThis.fetch } = {}) {
  const base = String(remoteUrl || "").replace(/\/+$/, "");
  const syncRes = await fetchJson(base + "/api/v1/docs/sync", { token: remoteToken, fetchImpl }).catch(() => ({
    ok: false,
    json: null,
  }));
  const remoteDocs = Array.isArray(syncRes.json?.docs) ? syncRes.json.docs : [];
  const remoteMap = new Map(remoteDocs.map((d) => [d.path, d]));
  const localMap = new Map((localBundle.docs || []).map((d) => [d.path, d]));
  const localOnly = [];
  const remoteOnly = [];
  const identical = [];
  const conflicts = [];

  for (const ld of localBundle.docs || []) {
    if (isBootstrapDoc(ld)) continue;
    const rd = remoteMap.get(ld.path);
    if (!rd) {
      localOnly.push(ld.path);
    } else if (rd.body === ld.body) {
      identical.push(ld.path);
    } else {
      conflicts.push({
        path: ld.path,
        localUpdatedAt: ld.updatedAt || 0,
        remoteUpdatedAt: rd.updatedAt || 0,
        localSize: Buffer.byteLength(ld.body || "", "utf8"),
        remoteSize: Buffer.byteLength(rd.body || "", "utf8"),
        canAutoMerge3: MEMORY_DOC_RE.test(ld.path),
        isMemoryDoc: MEMORY_DOC_RE.test(ld.path),
        isSystemDoc: SYSTEM_DOC_RE.test(ld.path),
      });
    }
  }
  for (const rd of remoteDocs) {
    if (!localMap.has(rd.path)) remoteOnly.push(rd.path);
  }

  let localTurns = 0;
  let localMessages = 0;
  let localLastAt = null;
  for (const cs of localBundle.chiefSessions || []) {
    if (cs.role !== "chief") continue;
    localTurns += cs.turnCount || 0;
    localMessages += (cs.events || []).filter((e) => e.kind === "user_message" || e.kind === "assistant_message").length;
    if (localLastAt === null || cs.lastAt > localLastAt) localLastAt = cs.lastAt;
  }

  const localModelConfigured = Boolean(localBundle.modelMeta?.configured);
  const localModel = localBundle.modelMeta?.primaryModel;
  const remoteModelConfigured = Boolean(remoteSummary?.chief?.modelConfigured);
  const remoteModel = remoteSummary?.chief?.modelName || undefined;

  return {
    docs: { localOnly, remoteOnly, identical, conflicts },
    assets: { localOnly: (localBundle.assets || []).length, conflicts: 0, identical: 0 },
    projects: { localOnly: (localBundle.projects || []).map((p) => p.slug), overlapping: [] },
    tasks: { localOnly: (localBundle.tasks || []).length, overlapping: 0 },
    sources: { localOnly: (localBundle.sources || []).map((s) => s.name), overlapping: [] },
    rules: { localOnly: (localBundle.rules || []).length, overlapping: 0 },
    watchers: { localOnly: (localBundle.watchers || []).length, overlapping: 0 },
    reminders: { localOnly: (localBundle.reminders || []).length, overlapping: 0 },
    mcpServers: { localOnly: (localBundle.mcpServers || []).map((m) => m.slug), overlapping: [] },
    chief: {
      localTurns,
      localMessages,
      localLastAt,
      remoteTurns: remoteSummary?.chief?.turnCount || 0,
      remoteMessages: remoteSummary?.chief?.messageCount || 0,
      remoteLastAt: remoteSummary?.chief?.lastAt || null,
      hasConflict:
        (localTurns > 0 || localMessages > 0) &&
        ((remoteSummary?.chief?.turnCount || 0) > 0 || (remoteSummary?.chief?.messageCount || 0) > 0),
    },
    model: {
      localConfigured: localModelConfigured,
      ...(localModel ? { localModel } : {}),
      remoteConfigured: remoteModelConfigured,
      ...(remoteModel ? { remoteModel } : {}),
      differs: localModelConfigured && remoteModelConfigured && localModel !== remoteModel,
    },
  };
}

/**
 * Fallback docs + Chief archive migration for older remote servers without `/api/v1/migration/apply`.
 */
async function applyMigrationLegacyFallback(localBundle, plan, remoteUrl, remoteToken, { fetchImpl = globalThis.fetch } = {}) {
  const base = String(remoteUrl || "").replace(/\/+$/, "");
  const dateStr = new Date().toISOString().slice(0, 10);
  const report = {
    ok: true,
    strategy: plan.strategy,
    docConflictPolicy: plan.docConflictPolicy || "keep_both",
    chiefPolicy: plan.chiefPolicy || "keep_server_handoff",
    appliedAt: Date.now(),
    docs: {
      imported: 0,
      updated: 0,
      merged: 0,
      conflictCopies: [],
      archivedRemoteOnly: 0,
      skipped: 0,
      failed: [],
      foldersCreated: 0,
      assetsImported: 0,
    },
    chief: {
      archivedSessionIds: [],
      memoryMerged: false,
      wakeEnqueued: false,
    },
    structured: {
      projectsImported: 0,
      projectsSkipped: 0,
      tasksImported: 0,
      tasksSkipped: 0,
      sourcesImported: 0,
      sourcesSkipped: 0,
      rulesImported: 0,
      rulesSkipped: 0,
      watchersImported: 0,
      watchersSkipped: 0,
      remindersImported: 0,
      remindersSkipped: 0,
      mcpImported: 0,
      mcpSkipped: 0,
      settingsUpdated: false,
    },
    warnings: ["legacy_server_docs_only"],
  };
  if (plan.strategy === "server_only") return report;

  const syncRes = await fetchJson(base + "/api/v1/docs/sync", { token: remoteToken, fetchImpl }).catch(() => ({
    ok: false,
    json: null,
  }));
  const remoteMap = new Map((Array.isArray(syncRes.json?.docs) ? syncRes.json.docs : []).map((d) => [d.path, d]));
  const isOverride = plan.strategy === "local_override";
  const policy = plan.docConflictPolicy || "keep_both";

  for (const ld of localBundle.docs || []) {
    if (isBootstrapDoc(ld) || ld.path === "system/AGENTS.md" || ld.path === "AGENTS.md") {
      report.docs.skipped++;
      continue;
    }
    const rd = remoteMap.get(ld.path);
    let targetPath = ld.path;
    let kind = "import";
    if (rd) {
      if (rd.body === ld.body) {
        report.docs.skipped++;
        continue;
      }
      if (!isOverride && policy === "prefer_server") {
        report.docs.skipped++;
        continue;
      }
      if (!isOverride && (policy === "keep_both" || policy === "merge3")) {
        targetPath = /\.html?$/i.test(ld.path)
          ? ld.path.replace(/(\.html?)$/i, `-local-${dateStr}$1`)
          : `${ld.path}-local-${dateStr}`;
        kind = "conflict_copy";
      } else {
        kind = "update";
      }
    }
    const commitRes = await fetchJson(base + "/api/v1/docs/commit", {
      method: "POST",
      token: remoteToken,
      body: {
        session: "migration",
        lang: ld.lang || "zh",
        writes: [{ path: targetPath, body: ld.body }],
        deletes: [],
      },
      fetchImpl,
    }).catch(() => ({ ok: false, json: null }));
    if (commitRes.ok && commitRes.json?.ok) {
      if (kind === "import") report.docs.imported++;
      else if (kind === "update") report.docs.updated++;
      else report.docs.conflictCopies.push({ originalPath: ld.path, copyPath: targetPath });
    } else {
      report.docs.failed.push({ path: targetPath, code: commitRes.json?.code || "E_COMMIT_FAILED" });
    }
  }

  // Write Chief archive Markdown note if any local Chief sessions existed.
  if (plan.chiefPolicy !== "discard_local" && Array.isArray(localBundle.chiefSessions) && localBundle.chiefSessions.length > 0) {
    const lines = [
      "---",
      "type: note",
      `created: ${dateStr}`,
      "summary: 本机版总管历史对话归档",
      "---",
      `# 本机版总管历史归档（${dateStr}）`,
      "",
    ];
    for (const cs of localBundle.chiefSessions) {
      lines.push(`## ${cs.title || "Anywhere 总管"}（${cs.turnCount || 0} 轮）`, "");
      for (const t of (cs.turnDigest || []).slice(-15)) {
        if (t.user) lines.push(`- **用户**：${String(t.user).replace(/\n+/g, " ").slice(0, 300)}`);
        if (t.assistant) lines.push(`- **总管**：${String(t.assistant).replace(/\n+/g, " ").slice(0, 500)}`);
      }
      lines.push("");
    }
    const handoffPath = `archive/local-chief-handoff-${dateStr}`;
    const hRes = await fetchJson(base + "/api/v1/docs/commit", {
      method: "POST",
      token: remoteToken,
      body: {
        session: "migration",
        lang: "zh",
        writes: [{ path: handoffPath, body: lines.join("\n") }],
        deletes: [],
      },
      fetchImpl,
    }).catch(() => ({ ok: false, json: null }));
    if (hRes.ok && hRes.json?.ok) report.chief.handoffDocPath = handoffPath;
  }

  return report;
}

/** Stream any large binary Vault assets that were omitted from inline base64 in the JSON bundle. */
async function syncOmittedAssets(assets, { localTarget, localToken, remoteUrl, remoteToken, fetchImpl = globalThis.fetch }) {
  if (!Array.isArray(assets) || !localTarget || !localToken || !remoteUrl || !remoteToken) return 0;
  const omitted = assets.filter((a) => a && !a.dataBase64 && a.path);
  if (omitted.length === 0) return 0;
  let uploaded = 0;
  const lBase = String(localTarget).replace(/\/+$/, "");
  const rBase = String(remoteUrl).replace(/\/+$/, "");
  for (const a of omitted) {
    try {
      const encoded = a.path.split("/").map((s) => encodeURIComponent(s)).join("/");
      const dl = await fetchImpl(`${lBase}/api/v1/docs/assets/${encoded}`, {
        headers: { authorization: "Bearer " + localToken },
        signal: AbortSignal.timeout(30_000),
      });
      if (!dl.ok) continue;
      const buf = Buffer.from(await dl.arrayBuffer());
      const up = await fetchImpl(`${rBase}/api/v1/docs/assets`, {
        method: "POST",
        headers: {
          authorization: "Bearer " + remoteToken,
          "content-type": a.mediaType || "application/octet-stream",
          "x-asset-path": encodeURIComponent(a.path),
        },
        body: buf,
        signal: AbortSignal.timeout(60_000),
      });
      if (up.ok) uploaded++;
    } catch {
      /* non-fatal per-asset failure */
    }
  }
  return uploaded;
}

module.exports = {
  hubVaultKey,
  snapshotLocalVault,
  prepareVaultForHubSwitch,
  hasAnyUserVaultFiles,
  emptyHubSummary,
  inspectHubSummary,
  buildLegacyPreview,
  applyMigrationLegacyFallback,
  syncOmittedAssets,
};
