import { detectOs } from "./platform";

/** Systems on the /install/ page, in tab order. */
export const INSTALL_SYSTEMS = ["linux", "windows", "macos", "android", "umbrel", "startos"] as const;
export type InstallSystem = (typeof INSTALL_SYSTEMS)[number];

const HASH_ALIASES: Record<string, InstallSystem> = { start9: "startos", mac: "macos" };

/** System named by a deep link (#linux, #umbrel, #start9 from the old setup guide), or null. */
export function systemFromHash(hash: string): InstallSystem | null {
  const h = hash.replace(/^#/, "").toLowerCase();
  return (INSTALL_SYSTEMS as readonly string[]).includes(h) ? (h as InstallSystem) : (HASH_ALIASES[h] ?? null);
}

/**
 * Card opened first: a deep link wins, then the visitor's OS from the user agent.
 * iPhone and iPad have no app, so they get Umbrel (a node app reachable from any browser).
 */
export function pickSystem(hash: string, ua: string): InstallSystem {
  const fromHash = systemFromHash(hash);
  if (fromHash) return fromHash;
  const os = detectOs(ua);
  return os === "ios" ? "umbrel" : os;
}

/** The download page, linked where a feature needs the desktop app. */
export const APP_INSTALL_PATH = "/install/";

export const REPO_URL = "https://github.com/Copexit/am-i-exposed";

export interface ReleaseAsset {
  /** Format label shown on the button or link (AppImage, .deb, ...) */
  format: string;
  file: string;
  url: string;
}

/**
 * Release assets of `version`, named the way apps.yml produces them (Tauri bundle
 * names for productName "am-i-exposed", the APK from the android job). Resolved at
 * build time from the deployed version: no GitHub API call from the visitor's browser.
 * The first asset of each system is its primary download.
 */
export function releaseAssets(version: string) {
  const tag = `${REPO_URL}/releases/download/v${version}`;
  const a = (format: string, suffix: string): ReleaseAsset => {
    const file = `am-i-exposed_${version}_${suffix}`;
    return { format, file, url: `${tag}/${file}` };
  };
  return {
    tagUrl: `${REPO_URL}/releases/tag/v${version}`,
    sums: `${tag}/SHA256SUMS`,
    sumsSig: `${tag}/SHA256SUMS.asc`,
    source: `${REPO_URL}/tree/v${version}`,
    linux: [a("AppImage", "amd64.AppImage"), a(".deb", "amd64.deb")],
    windows: [a(".exe", "x64-setup.exe"), a(".msi", "x64_en-US.msi")],
    macos: [a(".dmg", "universal.dmg")],
    android: [a("APK", "android.apk")],
  } as const;
}
