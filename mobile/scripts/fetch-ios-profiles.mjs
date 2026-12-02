#!/usr/bin/env node
/**
 * Fetches (or creates) Apple App Store Distribution Provisioning Profiles via the official
 * App Store Connect REST API v1 using an Admin API Key (.p8), installs them into
 * `~/Library/MobileDevice/Provisioning Profiles/` (or `--out-dir`), and prints a JSON map
 * of `{ bundleId -> { uuid, name, path, appGroups } }` for Manual Release archive & TestFlight export.
 *
 * Zero external dependencies — uses built-in `node:crypto` ES256 JWT + `fetch`.
 */
import { createPrivateKey, createHash, sign as cryptoSign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const getArg = (flag, fallback = "") => {
  const i = argv.indexOf(flag);
  if (i >= 0 && argv[i + 1]) return argv[i + 1].trim();
  const p = argv.find((a) => a.startsWith(`${flag}=`));
  return p ? p.slice(flag.length + 1).trim() : fallback;
};

const keyId = getArg("--key-id", process.env.APPLE_API_KEY_ID || "");
const issuerId = getArg("--issuer-id", process.env.APPLE_API_ISSUER_ID || "");
const keyPath = getArg("--key-path", process.env.APPLE_API_KEY || "");
const bundleIdsRaw = getArg("--bundle-ids", "app.anywhereai.mobile,app.anywhereai.mobile.widgets");
const requireAppGroup = getArg("--require-app-group", "");
const certSha1 = getArg("--cert-sha1", "").replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
const outJson = getArg("--out-json", "");
const outDir = getArg(
  "--out-dir",
  join(homedir(), "Library", "MobileDevice", "Provisioning Profiles"),
);

if (!keyId || !issuerId || !keyPath) {
  console.error("Missing required --key-id, --issuer-id, or --key-path");
  process.exit(2);
}

const bundleIds = bundleIdsRaw
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function makeJwt() {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: issuerId,
      iat: now - 30,
      exp: now + 15 * 60,
      aud: "appstoreconnect-v1",
    }),
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const key = createPrivateKey(readFileSync(keyPath, "utf8"));
  const sig = cryptoSign("sha256", Buffer.from(signingInput), {
    key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${signingInput}.${sig}`;
}

function extractAppGroups(profileBytes) {
  const text = profileBytes.toString("latin1");
  const m = text.match(/<key>com\.apple\.security\.application-groups<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!m) return [];
  return [...m[1].matchAll(/<string>([^<]+)<\/string>/g)].map((x) => x[1].trim());
}

const token = makeJwt();
const API_BASE = "https://api.appstoreconnect.apple.com/v1";

async function asc(method, path, body = undefined) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`App Store Connect ${method} ${path} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

// 1. Find matching Apple Distribution certificate
const certsResp = await asc("GET", "/certificates?limit=200");
const distCerts = (certsResp.data || [])
  .filter((c) => ["DISTRIBUTION", "IOS_DISTRIBUTION"].includes(c.attributes?.certificateType))
  .map((c) => {
    const der = Buffer.from(c.attributes?.certificateContent || "", "base64");
    const sha1 = createHash("sha1").update(der).digest("hex").toUpperCase();
    return { id: c.id, sha1, name: c.attributes?.name, type: c.attributes?.certificateType, exp: c.attributes?.expirationDate };
  });

let chosenCert = certSha1 ? distCerts.find((c) => c.sha1 === certSha1) : null;
if (!chosenCert && distCerts.length > 0) {
  distCerts.sort((a, b) => String(b.exp || "").localeCompare(String(a.exp || "")));
  chosenCert = distCerts[0];
}
if (!chosenCert) {
  throw new Error(`No Apple Distribution certificate found in App Store Connect (wanted SHA1=${certSha1 || "any"})`);
}

// 2. Look up Bundle IDs
const bundleResp = await asc("GET", "/bundleIds?limit=200");
const bundleByIdentifier = new Map();
for (const b of bundleResp.data || []) {
  if (b.attributes?.identifier) bundleByIdentifier.set(b.attributes.identifier, b);
}

for (const bid of bundleIds) {
  if (!bundleByIdentifier.has(bid)) {
    throw new Error(`Bundle ID "${bid}" not found in App Store Connect. Register it at developer.apple.com first.`);
  }
}

// 3. Fetch existing profiles
const existingResp = await asc("GET", "/profiles?filter[profileType]=IOS_APP_STORE&include=bundleId,certificates&limit=200");
const existingProfiles = existingResp.data || [];

mkdirSync(outDir, { recursive: true });

const results = {};
for (const bid of bundleIds) {
  const bundleObj = bundleByIdentifier.get(bid);
  const profileName = `AnywhereAI CI AppStore ${bid}`;

  // Look for an ACTIVE profile bound to this exact bundleId + chosenCert (+ required App Group if requested)
  let matched = existingProfiles.find((p) => {
    if (p.attributes?.profileState !== "ACTIVE") return false;
    const pBundleId = p.relationships?.bundleId?.data?.id;
    const pCertIds = (p.relationships?.certificates?.data || []).map((c) => c.id);
    if (pBundleId !== bundleObj.id || !pCertIds.includes(chosenCert.id)) return false;
    if (requireAppGroup) {
      const groups = extractAppGroups(Buffer.from(p.attributes.profileContent || "", "base64"));
      if (!groups.includes(requireAppGroup)) return false;
    }
    return true;
  });

  if (!matched) {
    // Delete any stale CI profile with this name before recreating fresh (picks up newly bound App Groups)
    for (const stale of existingProfiles.filter((p) => p.attributes?.name === profileName)) {
      await asc("DELETE", `/profiles/${stale.id}`).catch(() => {});
    }
    const created = await asc("POST", "/profiles", {
      data: {
        type: "profiles",
        attributes: {
          name: profileName,
          profileType: "IOS_APP_STORE",
        },
        relationships: {
          bundleId: { data: { type: "bundleIds", id: bundleObj.id } },
          certificates: { data: [{ type: "certificates", id: chosenCert.id }] },
        },
      },
    });
    matched = created.data;
  }

  const uuid = matched.attributes.uuid;
  const name = matched.attributes.name;
  const content = Buffer.from(matched.attributes.profileContent, "base64");
  const appGroups = extractAppGroups(content);

  if (requireAppGroup && !appGroups.includes(requireAppGroup)) {
    throw new Error(
      `Provisioning profile for "${bid}" (${bundleObj.id}) is missing App Group "${requireAppGroup}" (found: [${appGroups.join(", ")}]). ` +
        `Open https://developer.apple.com/account/resources/identifiers/bundleId/edit/${bundleObj.id} -> App Groups -> Configure -> select "${requireAppGroup}" -> Save.`,
    );
  }

  const filePath = join(outDir, `${uuid}.mobileprovision`);
  writeFileSync(filePath, content);
  results[bid] = { uuid, name, path: filePath, state: matched.attributes.profileState, appGroups };
}

const output = {
  ok: true,
  certificate: { id: chosenCert.id, sha1: chosenCert.sha1, name: chosenCert.name },
  outDir,
  profiles: results,
};

if (outJson) {
  writeFileSync(outJson, JSON.stringify(output, null, 2) + "\n");
}
console.log(JSON.stringify(output, null, 2));
