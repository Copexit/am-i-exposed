import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

/** `pnpm parity:electrum`: real-server Electrum parity (network), never in `pnpm test` or CI. */
export default defineConfig({
  plugins: [tsconfigPaths()],
  test: { environment: "node", include: ["scripts/electrum-parity.parity.ts"] },
});
