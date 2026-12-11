import { existsSync } from "fs";
import { defineConfig } from "@playwright/test";

// Native app e2e (e2e/native, mocked Tauri IPC) runs when the desktop build is
// there: `pnpm build:desktop && mv out out-native` (CI job e2e-native).
const native = existsSync("out-native/index.html");
// The native CI job has only out-native
const web = existsSync("out/index.html") || !native;
// Payjoin sending against a local stack (e2e/payjoin-send.spec.ts): the web build with
// NEXT_PUBLIC_PAYJOIN_TEST=1 in out-payjoin/ (`... pnpm build && mv out out-payjoin`), and
// scripts/payjoin-test-stack.sh (directory 3501, relay 3502, receiver control 3510)
const payjoin = process.env.PAYJOIN_E2E === "1";
const webDir = payjoin ? "out-payjoin" : "out";
const webPort = payjoin ? 3334 : 3333;

export default defineConfig({
  testDir: "e2e",
  testIgnore: "site-videos.spec.ts",
  timeout: 30_000,
  retries: 0,
  use: {
    headless: true,
  },
  projects: [
    ...(web ? [{ name: "chromium", testIgnore: ["site-videos.spec.ts", "native/**", "smoke/**"], use: { browserName: "chromium" as const, baseURL: `http://localhost:${webPort}` } }] : []),
    ...(native ? [{ name: "native", testDir: "e2e/native", use: { browserName: "chromium" as const, baseURL: "http://localhost:3335", trace: "retain-on-failure" as const } }] : []),
  ],
  webServer: [
    // No -s: single-page mode rewrites every path (even /graph/) to the root index.html
    ...(web ? [{ command: `npx serve ${webDir} -l ${webPort}`, port: webPort, reuseExistingServer: !process.env.CI }] : []),
    ...(payjoin ? [{ command: "bash scripts/payjoin-test-stack.sh", port: 3511, timeout: 600_000, reuseExistingServer: !process.env.CI }] : []),
    ...(native ? [{ command: "npx serve out-native -l 3335", port: 3335, reuseExistingServer: !process.env.CI }] : []),
  ],
});
