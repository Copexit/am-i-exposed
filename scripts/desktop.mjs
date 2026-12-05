// Cross-platform entry for Tauri's beforeDevCommand / beforeBuildCommand
// (Windows cmd cannot set env vars inline). Usage: node scripts/desktop.mjs dev|build
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

const mode = process.argv[2];
if (mode !== "dev" && mode !== "build") {
  console.error("usage: node scripts/desktop.mjs dev|build");
  process.exit(2);
}
const env = { ...process.env, NEXT_PUBLIC_DESKTOP: "1", NEXT_PUBLIC_VIDEOS: "" };
const r = spawnSync("pnpm", [mode], { stdio: "inherit", env, shell: process.platform === "win32" });
if (r.status !== 0) process.exit(r.status ?? 1);
// Videos are web-only (the flag above drops the player); keep 56 MB out of installers.
if (mode === "build") rmSync("out/media", { recursive: true, force: true });
