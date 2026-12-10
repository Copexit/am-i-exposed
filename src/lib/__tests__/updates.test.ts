import { describe, it, expect, vi, afterEach } from "vitest";
import { CHECK_INTERVAL_MS, RESUME_ATTEMPT_MS, RESUME_CHECK_MS, RETRY_BACKOFF_MS, startUpdateChecks, hashFromSums, isNewer, isStoreInstaller, parseLatestJson, scanActivity, updateRoute, type LatestRelease } from "../updates";

const DL = "https://github.com/Copexit/am-i-exposed/releases/download/v0.44.0";
const HASH = "a".repeat(64);

const manifest = {
  version: "0.44.0",
  notes: "Fixes",
  pub_date: "2026-12-06T10:00:00Z",
  platforms: {
    "linux-x86_64": { url: `${DL}/am-i-exposed_0.44.0_amd64.AppImage`, signature: "c2ln" },
    "windows-x86_64-nsis": { url: `${DL}/am-i-exposed_0.44.0_x64-setup.exe`, signature: "c2ln" },
    "darwin-aarch64": { url: `${DL}/am-i-exposed_universal.app.tar.gz`, signature: "c2ln" },
  },
  android: { url: `${DL}/am-i-exposed_0.44.0_android.apk`, sha256: HASH.toUpperCase() },
};

describe("isNewer", () => {
  it.each([
    ["0.44.0", "0.43.3", true],
    ["0.43.10", "0.43.9", true],
    ["1.0.0", "0.99.99", true],
    ["v0.44.0", "0.43.3", true],
    ["0.43.3", "0.43.3", false],
    ["0.43.2", "0.43.3", false],
    ["0.42.9", "0.43.0", false],
  ])("%s over %s: %s", (a, b, want) => {
    expect(isNewer(a, b)).toBe(want);
  });

  it("never offers a release candidate", () => {
    expect(isNewer("0.44.0-rc.1", "0.43.3")).toBe(false);
  });

  it("offers the final to a release candidate install", () => {
    expect(isNewer("0.44.0", "0.44.0-rc.2")).toBe(true);
    expect(isNewer("0.43.9", "0.44.0-rc.2")).toBe(false);
  });

  it("rejects malformed versions", () => {
    expect(isNewer("latest", "0.43.3")).toBe(false);
    expect(isNewer("0.44", "0.43.3")).toBe(false);
    expect(isNewer("0.44.0", "")).toBe(false);
  });
});

describe("parseLatestJson", () => {
  it("parses the manifest apps.yml publishes", () => {
    const r = parseLatestJson(manifest);
    expect(r?.version).toBe("0.44.0");
    expect(r?.notes).toBe("Fixes");
    expect(Object.keys(r?.platforms ?? {})).toHaveLength(3);
    expect(r?.android).toEqual({ url: manifest.android.url, sha256: HASH });
  });

  it("rejects prereleases and malformed input", () => {
    expect(parseLatestJson({ ...manifest, version: "0.44.0-rc.1" })).toBeNull();
    expect(parseLatestJson({ ...manifest, version: 44 })).toBeNull();
    expect(parseLatestJson(null)).toBeNull();
    expect(parseLatestJson([])).toBeNull();
    expect(parseLatestJson("0.44.0")).toBeNull();
  });

  it("drops entries pointing outside the repository's releases or without a signature", () => {
    const r = parseLatestJson({
      ...manifest,
      platforms: {
        "linux-x86_64": { url: "https://evil.example/app.AppImage", signature: "c2ln" },
        "windows-x86_64": { url: `${DL}/x.msi`, signature: "" },
        "darwin-aarch64": "nope",
      },
      android: { url: "http://github.com/Copexit/am-i-exposed/releases/download/v0.44.0/a.apk", sha256: HASH },
    });
    expect(r?.platforms).toEqual({});
    expect(r?.android).toBeNull();
  });

  it("drops an Android entry with a malformed hash", () => {
    expect(parseLatestJson({ ...manifest, android: { url: manifest.android.url, sha256: "abc" } })?.android).toBeNull();
  });
});

describe("hashFromSums", () => {
  const sums = `${"b".repeat(64)}  am-i-exposed_0.44.0_amd64.deb\n${HASH}  am-i-exposed_0.44.0_android.apk\n${"C".repeat(64)} *other.bin\n`;
  it("finds the file's hash", () => {
    expect(hashFromSums(sums, "am-i-exposed_0.44.0_android.apk")).toBe(HASH);
    expect(hashFromSums(sums, "other.bin")).toBe("c".repeat(64));
  });
  it("null when absent", () => {
    expect(hashFromSums(sums, "missing.apk")).toBeNull();
    expect(hashFromSums("", "x")).toBeNull();
  });
});

describe("updateRoute", () => {
  const latest = parseLatestJson(manifest) as LatestRelease;

  it("one click from the bundles the updater can replace", () => {
    expect(updateRoute("linux", "appimage", null, latest)).toBe("updater");
    expect(updateRoute("windows", "nsis", null, latest)).toBe("updater");
    expect(updateRoute("windows", "msi", null, latest)).toBe("updater");
    expect(updateRoute("macos", "app", null, latest)).toBe("updater");
  });

  it("the release page for apt/rpm packages and dev builds", () => {
    expect(updateRoute("linux", "deb", null, latest)).toBe("download");
    expect(updateRoute("linux", "rpm", null, latest)).toBe("download");
    expect(updateRoute("linux", null, null, latest)).toBe("download");
  });

  it("the release page when the release has no signed file for this system", () => {
    expect(updateRoute("linux", "appimage", null, { ...latest, platforms: {} })).toBe("download");
  });

  it("Android: the APK route, unless a store installed the app", () => {
    expect(updateRoute("android", null, "com.google.android.packageinstaller", latest)).toBe("android");
    expect(updateRoute("android", null, null, latest)).toBe("android");
    expect(updateRoute("android", null, "org.fdroid.fdroid", latest)).toBe("none");
    expect(updateRoute("android", null, null, { ...latest, android: null })).toBe("none");
    expect(updateRoute("ios", null, null, latest)).toBe("none");
  });

  it("store installers", () => {
    expect(isStoreInstaller("com.android.vending")).toBe(true);
    expect(isStoreInstaller("dev.imranr.obtainium")).toBe(true);
    expect(isStoreInstaller("exposed.ami.app")).toBe(false);
    expect(isStoreInstaller(null)).toBe(false);
  });
});

describe("scanActivity", () => {
  it("remembers a completed scan and notifies only on change", () => {
    const fn = vi.fn();
    const off = scanActivity.subscribe(fn);
    scanActivity.report(true, false);
    expect(scanActivity.get()).toEqual({ busy: true, scanned: false });
    scanActivity.report(false, true);
    scanActivity.report(false, false);
    expect(scanActivity.get()).toEqual({ busy: false, scanned: true });
    expect(fn).toHaveBeenCalledTimes(2);
    off();
  });
});

describe("startUpdateChecks", () => {
  afterEach(() => { vi.useRealTimers(); });
  const HOUR = 60 * 60 * 1000;
  /** A document stand-in: visibility state plus visibilitychange events */
  function fakeDoc() {
    const target = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
    target.visibilityState = "visible";
    const set = (v: DocumentVisibilityState) => { target.visibilityState = v; target.dispatchEvent(new Event("visibilitychange")); };
    return { doc: target, hide: () => set("hidden"), show: () => set("visible") };
  }
  const flush = () => vi.advanceTimersByTimeAsync(0);

  it("checks at start, then on resume only once the last answer is 6 h old", async () => {
    vi.useFakeTimers();
    const { doc, hide, show } = fakeDoc();
    const check = vi.fn(async () => true);
    const stop = startUpdateChecks(check, doc);
    await flush();
    expect(check).toHaveBeenCalledTimes(1);
    hide(); await vi.advanceTimersByTimeAsync(2 * HOUR); show(); await flush();
    expect(check).toHaveBeenCalledTimes(1);
    hide(); await vi.advanceTimersByTimeAsync(RESUME_CHECK_MS - 2 * HOUR); show(); await flush();
    expect(check).toHaveBeenCalledTimes(2);
    // Hidden again: going hidden never checks
    hide(); await flush();
    expect(check).toHaveBeenCalledTimes(2);
    stop();
    show(); await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS + RESUME_CHECK_MS); show();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("retries a check without an answer after 1, 5 and 15 min while visible, then leaves it to a resume", async () => {
    vi.useFakeTimers();
    const { doc, hide, show } = fakeDoc();
    const check = vi.fn(async () => false);
    startUpdateChecks(check, doc);
    await flush();
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS[0] - 1);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS[1]);
    expect(check).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS[2]);
    expect(check).toHaveBeenCalledTimes(4);
    // Backoff used up: nothing more until a resume
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(check).toHaveBeenCalledTimes(4);
    hide(); show(); await flush();
    expect(check).toHaveBeenCalledTimes(5);
    // An answer ends the retries and starts the 6 h window
    check.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS[0]);
    expect(check).toHaveBeenCalledTimes(6);
    hide(); await vi.advanceTimersByTimeAsync(RESUME_ATTEMPT_MS); show(); await flush();
    expect(check).toHaveBeenCalledTimes(6);
  });

  it("a resume within 5 min of the last attempt does not check, even without an answer", async () => {
    vi.useFakeTimers();
    const { doc, hide, show } = fakeDoc();
    const check = vi.fn(async () => false);
    startUpdateChecks(check, doc);
    await flush();
    hide(); await vi.advanceTimersByTimeAsync(RESUME_ATTEMPT_MS - 1000); show(); await flush();
    expect(check).toHaveBeenCalledTimes(1);
    hide(); await vi.advanceTimersByTimeAsync(1000); show(); await flush();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("going hidden or stopping cancels a pending retry", async () => {
    vi.useFakeTimers();
    const { doc, hide } = fakeDoc();
    const check = vi.fn(async () => false);
    const stop = startUpdateChecks(check, doc);
    await flush();
    hide();
    await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS[0] * 2);
    expect(check).toHaveBeenCalledTimes(1);

    const { doc: doc2 } = fakeDoc();
    const check2 = vi.fn(async () => false);
    const stop2 = startUpdateChecks(check2, doc2);
    await flush();
    stop2();
    await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS[0] * 2);
    expect(check2).toHaveBeenCalledTimes(1);
    stop();
  });

  it("checks every 24 h while the app stays open, and never twice at once", async () => {
    vi.useFakeTimers();
    const { doc, hide, show } = fakeDoc();
    let release = () => {};
    const check = vi.fn(() => new Promise<boolean>(r => { release = () => r(true); }));
    startUpdateChecks(check, doc);
    // Still running: a resume does not start a second one
    hide(); show(); await flush();
    expect(check).toHaveBeenCalledTimes(1);
    release(); await flush();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });
});
