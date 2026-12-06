#!/usr/bin/env node
// Updater manifest for the apps (docs/roadmap-native-apps.md 6.10), used by apps.yml.
//
//   node scripts/latest-json.mjs verify <assets-dir>
//     Checks every *.sig in the directory against plugins.updater.pubkey in
//     src-tauri/tauri.conf.json (minisign, Ed25519). Exits 1 on any failure.
//
//   node scripts/latest-json.mjs manifest <assets-dir> <version> <notes-file> <download-base-url>
//     Prints latest.json: desktop platforms from the signed bundles, plus the
//     Android APK with its SHA-256 (top-level "android"; the Tauri updater ignores it).
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const b64 = (s) => Buffer.from(s.trim(), "base64");

/** minisign public key file (base64 of its text, as in tauri.conf.json) -> { keyId, key } */
function parsePubkey(confValue) {
  const lines = b64(confValue).toString("utf8").trim().split("\n");
  const raw = b64(lines[lines.length - 1]);
  if (raw.length !== 42 || raw.subarray(0, 2).toString() !== "Ed") throw new Error("Not a minisign public key");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.subarray(10).toString("base64url") }, format: "jwk" });
  return { keyId: raw.subarray(2, 10), key };
}

/** Verifies one Tauri .sig (base64 of a minisign signature file) for `data`. Throws on failure. */
export function verifySig(sigFileValue, data, pub) {
  const lines = b64(sigFileValue).toString("utf8").trim().split("\n");
  if (lines.length < 4) throw new Error("Malformed signature");
  const sig = b64(lines[1]);
  const alg = sig.subarray(0, 2).toString();
  if (sig.length !== 74 || (alg !== "Ed" && alg !== "ED")) throw new Error("Unknown signature algorithm");
  if (!sig.subarray(2, 10).equals(pub.keyId)) throw new Error("Signed with another key");
  // "ED": the file is prehashed with BLAKE2b-512 (minisign default)
  const msg = alg === "ED" ? createHash("blake2b512").update(data).digest() : data;
  if (!verify(null, msg, pub.key, sig.subarray(10))) throw new Error("Bad signature");
  const trusted = lines[2].replace(/^trusted comment: /, "");
  const global = b64(lines[3]);
  if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(trusted)]), pub.key, global)) throw new Error("Bad trusted comment signature");
}

/** Release asset name -> updater targets (the macOS bundle is universal) */
function targets(name) {
  if (/\.AppImage$/.test(name)) return /aarch64|arm64/.test(name) ? ["linux-aarch64-appimage", "linux-aarch64"] : ["linux-x86_64-appimage", "linux-x86_64"];
  if (/-setup\.exe$/.test(name)) return ["windows-x86_64-nsis", "windows-x86_64"];
  if (/\.msi$/.test(name)) return ["windows-x86_64-msi"];
  if (/\.app\.tar\.gz$/.test(name)) return ["darwin-aarch64-app", "darwin-x86_64-app", "darwin-aarch64", "darwin-x86_64"];
  return [];
}

const [cmd, dir, ...rest] = process.argv.slice(2);
const conf = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
const sigs = dir ? readdirSync(dir).filter((f) => f.endsWith(".sig")) : [];

if (cmd === "verify") {
  if (sigs.length === 0) {
    console.error("No .sig files to verify");
    process.exit(1);
  }
  let pub;
  try {
    pub = parsePubkey(conf.plugins.updater.pubkey);
  } catch {
    console.error("plugins.updater.pubkey in src-tauri/tauri.conf.json is not a minisign public key (still the placeholder?)");
    process.exit(1);
  }
  let failed = false;
  for (const s of sigs) {
    try {
      verifySig(readFileSync(join(dir, s), "utf8"), readFileSync(join(dir, s.slice(0, -4))), pub);
      console.log(`ok   ${s}`);
    } catch (e) {
      failed = true;
      console.error(`FAIL ${s}: ${e.message}`);
    }
  }
  process.exit(failed ? 1 : 0);
} else if (cmd === "manifest") {
  const [version, notesFile, base] = rest;
  const url = (f) => `${base.replace(/\/+$/, "")}/${encodeURIComponent(f)}`;
  const platforms = {};
  for (const s of sigs) {
    const file = s.slice(0, -4);
    for (const t of targets(file)) platforms[t] = { signature: readFileSync(join(dir, s), "utf8").trim(), url: url(file) };
  }
  const apk = readdirSync(dir).find((f) => /_android\.apk$/.test(f));
  const manifest = {
    version,
    notes: readFileSync(notesFile, "utf8").trim(),
    pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms,
    ...(apk ? { android: { url: url(apk), sha256: createHash("sha256").update(readFileSync(join(dir, apk))).digest("hex") } } : {}),
  };
  process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
} else {
  console.error("usage: latest-json.mjs verify <dir> | manifest <dir> <version> <notes-file> <base-url>");
  process.exit(2);
}
