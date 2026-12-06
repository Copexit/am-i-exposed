import { describe, it, expect, vi } from "vitest";
import { hashFromSums, isNewer, isStoreInstaller, parseLatestJson, scanActivity, updateRoute, type LatestRelease } from "../updates";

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
