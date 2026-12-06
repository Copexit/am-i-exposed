import { defineConfig } from "@playwright/test";

// Real-binary smoke (e2e/smoke): Playwright is only the runner here, the app is
// driven over WebDriver by tauri-driver. CI: .github/workflows/native-smoke.yml.
export default defineConfig({
  testDir: "e2e/smoke",
  timeout: 240_000,
  retries: 0,
});
