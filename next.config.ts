import type { NextConfig } from "next";
import { readFileSync } from "fs";

const pkg = JSON.parse(readFileSync("./package.json", "utf-8")) as { version: string };

/** Key prefixes of English strings only result views render (never in prerendered HTML) */
const LATE_STRING_PREFIXES = ["finding.", "remediation.", "primaryRec."];

const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  // next dev would otherwise append generated agent rules to CLAUDE.md on every run
  agentRules: false,
  turbopack: {
    rules: {
      // English locale split (src/lib/i18n/config.ts): result-view strings leave the startup bundle
      "*.json": [
        { condition: { query: "?core" }, loaders: [{ loader: "./src/lib/i18n/split-strings-loader.cjs", options: { prefixes: LATE_STRING_PREFIXES, late: false } }], as: "*.json" },
        { condition: { query: "?late" }, loaders: [{ loader: "./src/lib/i18n/split-strings-loader.cjs", options: { prefixes: LATE_STRING_PREFIXES, late: true } }], as: "*.json" },
      ],
    },
  },
  env: {
    NEXT_PUBLIC_APP_VERSION: pkg.version,
    // always defined, so VIDEOS_ENABLED folds to a constant and flag-off bundles drop the video code
    NEXT_PUBLIC_VIDEOS: process.env.NEXT_PUBLIC_VIDEOS ?? "",
    // "1" in Tauri builds (scripts/desktop.mjs); folds to a constant like NEXT_PUBLIC_VIDEOS
    NEXT_PUBLIC_DESKTOP: process.env.NEXT_PUBLIC_DESKTOP ?? "",
    NEXT_PUBLIC_NATIVE_TARGET: process.env.NEXT_PUBLIC_NATIVE_TARGET ?? "",
  },
};

export default nextConfig;
