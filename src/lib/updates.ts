/**
 * Update check of the native apps (roadmap 6.10): the pure parts. Opt-in only;
 * with the check off the app never requests anything below.
 */

const REPO = "https://github.com/Copexit/am-i-exposed";
/** Static file attached to each final release by apps.yml; /latest never points to a prerelease. */
export const LATEST_JSON_URL = `${REPO}/releases/latest/download/latest.json`;
/** Only files of this repository's releases are ever downloaded. */
const DOWNLOAD_PREFIX = `${REPO}/releases/download/`;
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Back in the foreground: a new check once the last answer is this old. */
export const RESUME_CHECK_MS = 6 * 60 * 60 * 1000;
/** And once the last attempt (answered or not) is this old. */
export const RESUME_ATTEMPT_MS = 5 * 60 * 1000;
/** A check without an answer is retried after these delays while visible, then left to the next resume. */
export const RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/**
 * When the update check runs: now, every 24 h while open, and on each return to the
 * foreground once the last answer is 6 h old and the last attempt 5 min old. Android
 * pauses a backgrounded webview's timers and keeps the process alive for days, so the
 * interval alone rarely fires there. A check without an answer (offline, proxy or Tor
 * still starting) is retried after 1, 5 and 15 min while visible. `check` resolves true
 * when the backend answered. Returns the stop.
 */
export function startUpdateChecks(
  check: () => Promise<boolean>,
  doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> = document,
): () => void {
  let lastAnswer = -Infinity;
  let lastAttempt = -Infinity;
  let running = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const cancelRetry = () => { clearTimeout(retry); retry = undefined; };
  const scheduleRetry = () => {
    const delay = RETRY_BACKOFF_MS[failures - 1];
    if (delay !== undefined && doc.visibilityState === "visible") retry = setTimeout(run, delay);
  };
  function run() {
    if (running) return;
    running = true;
    cancelRetry();
    lastAttempt = Date.now();
    void check().catch(() => false).then((ok) => {
      running = false;
      if (ok) { lastAnswer = Date.now(); failures = 0; return; }
      failures++;
      scheduleRetry();
    });
  }
  const onVisible = () => {
    if (doc.visibilityState !== "visible") return cancelRetry();
    const now = Date.now();
    if (now - lastAnswer >= RESUME_CHECK_MS && now - lastAttempt >= RESUME_ATTEMPT_MS) { failures = 0; run(); }
  };
  run();
  const id = setInterval(run, CHECK_INTERVAL_MS);
  doc.addEventListener("visibilitychange", onVisible);
  return () => { clearInterval(id); cancelRetry(); doc.removeEventListener("visibilitychange", onVisible); };
}

/** Release page of a version (the .deb route opens it instead of installing). */
export function releasePage(version: string): string {
  return `${REPO}/releases/tag/v${version}`;
}

interface Version {
  core: [number, number, number];
  pre: boolean;
}

function parseVersion(v: string): Version | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] !== undefined };
}

/**
 * True when `candidate` is a final release newer than `current`. A release
 * candidate is never offered; a release candidate install is offered its final.
 */
export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b || a.pre) return false;
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i]! > b.core[i]!;
  }
  return b.pre;
}

export interface LatestRelease {
  version: string;
  notes: string;
  /** Desktop updater targets (`linux-x86_64`, `windows-x86_64-nsis`, `darwin-aarch64`...) */
  platforms: Record<string, { url: string; signature: string }>;
  android: { url: string; sha256: string } | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isDownloadUrl = (v: unknown): v is string => typeof v === "string" && v.startsWith(DOWNLOAD_PREFIX);

/** latest.json as published by apps.yml; null when malformed or a prerelease. */
export function parseLatestJson(data: unknown): LatestRelease | null {
  if (!isRecord(data) || typeof data.version !== "string") return null;
  const v = parseVersion(data.version);
  if (!v || v.pre) return null;
  const platforms: LatestRelease["platforms"] = {};
  if (isRecord(data.platforms)) {
    for (const [key, p] of Object.entries(data.platforms)) {
      if (isRecord(p) && isDownloadUrl(p.url) && typeof p.signature === "string" && p.signature) {
        platforms[key] = { url: p.url, signature: p.signature };
      }
    }
  }
  const a = data.android;
  const android =
    isRecord(a) && isDownloadUrl(a.url) && typeof a.sha256 === "string" && /^[0-9a-f]{64}$/i.test(a.sha256)
      ? { url: a.url, sha256: a.sha256.toLowerCase() }
      : null;
  return {
    version: data.version.replace(/^v/, ""),
    notes: typeof data.notes === "string" ? data.notes : "",
    platforms,
    android,
  };
}

/** SHA-256 of `filename` in a SHA256SUMS file (`sha256sum` output), lowercase; null when absent. */
export function hashFromSums(sums: string, filename: string): string | null {
  for (const line of sums.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/i.exec(line.trim());
    if (m && m[2] === filename) return m[1]!.toLowerCase();
  }
  return null;
}

/** Android installers that are stores: they update the app, so the in-app check is hidden. */
const STORES = new Set([
  "com.android.vending", // Google Play
  "org.fdroid.fdroid",
  "org.fdroid.basic",
  "com.looker.droidify",
  "com.machiav3lli.fdroid", // Neo Store
  "com.aurora.store",
  "dev.imranr.obtainium",
  "dev.imranr.obtainium.fdroid",
  "dev.zapstore.app",
]);

export function isStoreInstaller(installer: string | null): boolean {
  return installer !== null && STORES.has(installer);
}

/**
 * How an offered update is applied:
 * - "updater": one click, downloaded and verified by tauri-plugin-updater (NSIS, MSI, .app, AppImage)
 * - "download": opens the release page (apt and rpm packages cannot replace themselves; dev builds)
 * - "android": APK download, SHA-256 check, system package installer
 * - "none": nothing to offer (store install, or no file for this system in the release)
 */
export type UpdateRoute = "updater" | "download" | "android" | "none";

const UPDATER_BUNDLES: Record<string, string> = { appimage: "linux", nsis: "windows", msi: "windows", app: "darwin" };

/**
 * `bundleType` is the Tauri bundle the desktop app runs from (null in a dev
 * build); `installer` the Android installer package name.
 */
export function updateRoute(
  os: "macos" | "windows" | "linux" | "android" | "ios",
  bundleType: string | null,
  installer: string | null,
  latest: LatestRelease,
): UpdateRoute {
  if (os === "ios") return "none";
  if (os === "android") return !isStoreInstaller(installer) && latest.android ? "android" : "none";
  const target = bundleType ? UPDATER_BUNDLES[bundleType] : undefined;
  if (target && Object.keys(latest.platforms).some((k) => k.startsWith(`${target}-`))) return "updater";
  return "download";
}

/**
 * Scan activity, reported by the Scan page: the opt-in question waits for the
 * first successful scan, and no update notice shows while a scan or wallet audit runs.
 */
export interface ScanActivity {
  busy: boolean;
  scanned: boolean;
}

let activity: ScanActivity = { busy: false, scanned: false };
const activityListeners = new Set<() => void>();

export const scanActivity = {
  get: (): ScanActivity => activity,
  subscribe(fn: () => void): () => void {
    activityListeners.add(fn);
    return () => activityListeners.delete(fn);
  },
  report(busy: boolean, completed: boolean): void {
    const next = { busy, scanned: activity.scanned || completed };
    if (next.busy === activity.busy && next.scanned === activity.scanned) return;
    activity = next;
    activityListeners.forEach((fn) => fn());
  },
};
