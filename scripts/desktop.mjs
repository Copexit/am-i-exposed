// Cross-platform entry for Tauri's beforeDevCommand / beforeBuildCommand
// (Windows cmd cannot set env vars inline). Usage: node scripts/desktop.mjs dev|build
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const mode = process.argv[2];
if (mode !== "dev" && mode !== "build") {
  console.error("usage: node scripts/desktop.mjs dev|build");
  process.exit(2);
}
// Tauri sets TAURI_ENV_PLATFORM for these commands (linux, windows, darwin, android, ios)
const mobile = /^(android|ios)$/.test(process.env.TAURI_ENV_PLATFORM ?? "");
const env = { ...process.env, NEXT_PUBLIC_DESKTOP: "1", NEXT_PUBLIC_NATIVE_TARGET: mobile ? "mobile" : "desktop", NEXT_PUBLIC_VIDEOS: "" };
const r = spawnSync("pnpm", [mode], { stdio: "inherit", env, shell: process.platform === "win32" });
if (r.status !== 0) process.exit(r.status ?? 1);
// Website-only output never reached in the app: videos (56 MB), landing and
// marketing pages (the About dialog replaces /about/), PWA and SEO files.
const WEB_ONLY = [
  "media", "welcome", "agents", "tutorial", "about", "install", "setup-guide", "opengraph-image", "twitter-image",
  "sw.js", "offline.html", "manifest.json", "sitemap.xml", "robots.txt", "CNAME",
  "29dadd2b-9bd0-4e5e-afb9-8e0c12f88ba9.txt", // IndexNow key
];
if (mode === "build") {
  for (const p of WEB_ONLY) rmSync(join("out", p), { recursive: true, force: true });
  // Per-route Open Graph / Twitter images (e.g. out/guide/opengraph-image)
  for (const dir of readdirSync("out", { recursive: true, withFileTypes: true })) {
    if (/^(opengraph|twitter)-image/.test(dir.name)) rmSync(join(dir.parentPath, dir.name), { recursive: true, force: true });
  }
  // Entity data is never embedded in the binary: Rust memory-maps it (src-tauri/src/entity.rs).
  // The core index ships as a bundle resource (desktop) or in the library (Android);
  // the full data is a download from the website on request (Settings).
  rmSync(join("out", "data"), { recursive: true, force: true });
}
