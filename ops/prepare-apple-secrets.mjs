#!/usr/bin/env node
/**
 * Local helper for generating Apple signing CSRs and converting Apple .cer files into
 * GitHub Actions Secrets (.p12 base64) without wrestling with Keychain Access GUI.
 *
 * All private keys and output files live strictly outside the repository under
 * `~/.anywhereai-signing` (chmod 700 / 600).
 *
 * Commands:
 *   node ops/prepare-apple-secrets.mjs csr [--email you@example.com] [--cn "AnywhereAI Signing"]
 *     -> Generates RSA-2048 private keys + two CSR files:
 *        - ~/.anywhereai-signing/mac-developer-id.csr  (upload to Apple Developer -> Developer ID Application)
 *        - ~/.anywhereai-signing/ios-distribution.csr  (upload to Apple Developer -> Apple Distribution)
 *
 *   node ops/prepare-apple-secrets.mjs pack [--mac-cer <path>] [--ios-cer <path>] [--password <p12pass>]
 *     -> Converts downloaded Apple .cer files + matching local keys into password-protected .p12 files
 *        and writes base64 text files ready to copy into GitHub Actions Secrets.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const signingDir = join(homedir(), ".anywhereai-signing");
const [cmd, ...rest] = process.argv.slice(2);

function ensureDir() {
  mkdirSync(signingDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(signingDir, 0o700);
  } catch {}
}

function getArg(flag, fallback = "") {
  const idx = rest.indexOf(flag);
  if (idx >= 0 && rest[idx + 1]) return rest[idx + 1].trim();
  const prefixed = rest.find((a) => a.startsWith(`${flag}=`));
  if (prefixed) return prefixed.slice(flag.length + 1).trim();
  return fallback;
}

if (cmd === "csr") {
  ensureDir();
  const email = getArg("--email", "developer@anywhereai.app");
  const cn = getArg("--cn", "AnywhereAI Signing");

  const specs = [
    { prefix: "mac-developer-id", label: "macOS Developer ID Application" },
    { prefix: "ios-distribution", label: "iOS Apple Distribution" },
  ];

  const out = [];
  for (const s of specs) {
    const keyPath = join(signingDir, `${s.prefix}.key`);
    const csrPath = join(signingDir, `${s.prefix}.csr`);
    if (!existsSync(keyPath)) {
      execFileSync("openssl", ["genrsa", "-out", keyPath, "2048"], { stdio: "pipe" });
      chmodSync(keyPath, 0o600);
    }
    execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-key",
        keyPath,
        "-out",
        csrPath,
        "-subj",
        `/emailAddress=${email}/CN=${cn} (${s.prefix})/C=US`,
      ],
      { stdio: "pipe" },
    );
    out.push({ label: s.label, keyPath, csrPath });
  }
  console.log(JSON.stringify({ ok: true, signingDir, files: out }, null, 2));
  process.exit(0);
}

if (cmd === "pack") {
  ensureDir();
  const macCer = getArg("--mac-cer");
  const iosCer = getArg("--ios-cer");
  const password = getArg("--password") || randomBytes(18).toString("base64url");

  if (!macCer && !iosCer) {
    console.error("Provide at least one of --mac-cer <path.cer> or --ios-cer <path.cer>");
    process.exit(2);
  }

  const convertOne = (cerPathRaw, prefix, secretName) => {
    const cerPath = resolve(cerPathRaw);
    const keyPath = join(signingDir, `${prefix}.key`);
    if (!existsSync(cerPath)) throw new Error(`Certificate file not found: ${cerPath}`);
    if (!existsSync(keyPath)) throw new Error(`Matching private key not found: ${keyPath} (run \`csr\` first)`);

    const pemPath = join(signingDir, `${prefix}.pem`);
    const p12Path = join(signingDir, `${prefix}.p12`);
    const b64Path = join(signingDir, `${secretName}.base64.txt`);

    // Apple downloads DER-encoded .cer; convert DER -> PEM (or accept PEM directly)
    const raw = readFileSync(cerPath);
    if (raw.toString("utf8").includes("BEGIN CERTIFICATE")) {
      writeFileSync(pemPath, raw);
    } else {
      execFileSync("openssl", ["x509", "-inform", "DER", "-in", cerPath, "-out", pemPath], {
        stdio: "pipe",
      });
    }

    // Use -legacy if supported (OpenSSL 3 / LibreSSL compatibility with macOS security import)
    const baseArgs = [
      "pkcs12",
      "-export",
      "-out",
      p12Path,
      "-inkey",
      keyPath,
      "-in",
      pemPath,
      "-passout",
      `pass:${password}`,
    ];
    try {
      execFileSync("openssl", [...baseArgs, "-legacy"], { stdio: "pipe" });
    } catch {
      execFileSync("openssl", baseArgs, { stdio: "pipe" });
    }
    chmodSync(p12Path, 0o600);

    const b64 = readFileSync(p12Path).toString("base64");
    writeFileSync(b64Path, b64 + "\n", { mode: 0o600 });
    return { p12Path, b64Path, secretName, base64Length: b64.length };
  };

  const results = [];
  if (macCer) results.push(convertOne(macCer, "mac-developer-id", "MAC_CSC_LINK"));
  if (iosCer) results.push(convertOne(iosCer, "ios-distribution", "IOS_DISTRIBUTION_P12_BASE64"));

  const pwPath = join(signingDir, "p12-password.txt");
  writeFileSync(pwPath, password + "\n", { mode: 0o600 });

  console.log(
    JSON.stringify(
      {
        ok: true,
        signingDir,
        passwordFile: pwPath,
        outputs: results,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

console.log(`Usage:
  node ops/prepare-apple-secrets.mjs csr [--email you@example.com]
  node ops/prepare-apple-secrets.mjs pack [--mac-cer developerID_application.cer] [--ios-cer distribution.cer]`);
process.exit(cmd ? 2 : 0);
