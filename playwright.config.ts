import { existsSync } from "fs";
import { defineConfig } from "@playwright/test";

// Native app e2e (e2e/native, mocked Tauri IPC) runs when the desktop build is
// there: `pnpm build:desktop && mv out out-native` (CI job e2e-native).
const native = existsSync("out-native/index.html");
// The native CI job has only out-native
const web = existsSync("out/index.html") || !native;

export default defineConfig({
  testDir: "e2e",
  testIgnore: "site-videos.spec.ts",
  timeout: 30_000,
  retries: 0,
  use: {
    headless: true,
  },
  projects: [
    ...(web ? [{ name: "chromium", testIgnore: ["site-videos.spec.ts", "native/**", "smoke/**"], use: { browserName: "chromium" as const, baseURL: "http://localhost:3333" } }] : []),
    ...(native ? [{ name: "native", testDir: "e2e/native", use: { browserName: "chromium" as const, baseURL: "http://localhost:3335" } }] : []),
  ],
  webServer: [
    // No -s: single-page mode rewrites every path (even /graph/) to the root index.html
    ...(web ? [{ command: "npx serve out -l 3333", port: 3333, reuseExistingServer: !process.env.CI }] : []),
    ...(native ? [{ command: "npx serve out-native -l 3335", port: 3335, reuseExistingServer: !process.env.CI }] : []),
  ],
});
