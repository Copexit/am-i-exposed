// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_k: string, o: Record<string, unknown> = {}) =>
      String(o.defaultValue ?? _k).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw)),
  }),
}));
const native = vi.hoisted(() => ({
  downloadAndroidUpdate: vi.fn(async () => {}),
  installAndroidUpdate: vi.fn(async () => "started" as const),
  openExternal: vi.fn(async () => {}),
}));
vi.mock("@/lib/platform", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform")>()),
  androidInstaller: async () => "com.google.android.packageinstaller",
  nativeBundleType: async () => null,
  detectOs: () => "android",
  ...native,
}));

const DL = "https://github.com/Copexit/am-i-exposed/releases/download/v0.46.0";
const APK = "am-i-exposed_0.46.0_android.apk";
const SHA = "b".repeat(64);
const latest = (version: string) => ({ version, notes: "", platforms: {}, android: { url: `${DL}/${APK}`, sha256: SHA } });
let release = latest("0.46.0");

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
  vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "0.45.0");
  localStorage.clear();
  localStorage.setItem("ami-update-check", "on");
  release = latest("0.46.0");
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    url.endsWith("SHA256SUMS") ? new Response(`${SHA}  ${APK}\n`) : new Response(JSON.stringify(release))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function mount() {
  const m = await import("../Updates");
  function Shell() {
    m.useUpdateChecker();
    return <m.UpdateBanner />;
  }
  return render(<Shell />);
}

describe("UpdateBanner", () => {
  it("shows the offered version, and its button installs the APK as the Settings entry does", async () => {
    await mount();
    expect(await screen.findByText("Version 0.46.0 is available")).toBeTruthy();
    // Before the first install, as in Settings
    expect(screen.getByText(/The first time, Android asks to allow installs from am-i.exposed/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("update-banner-apply"));
    await waitFor(() => expect(native.installAndroidUpdate).toHaveBeenCalledTimes(1));
    expect(native.downloadAndroidUpdate).toHaveBeenCalledWith(`${DL}/${APK}`, SHA, expect.any(Function));
  });

  it("dismissed, stays hidden for that version and comes back for the next one", async () => {
    const first = await mount();
    fireEvent.click(await screen.findByTestId("update-banner-dismiss"));
    expect(screen.queryByTestId("update-banner")).toBeNull();
    first.unmount();

    vi.resetModules();
    await mount();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("update-banner")).toBeNull();
    cleanup();

    release = latest("0.47.0");
    vi.resetModules();
    await mount();
    expect(await screen.findByText("Version 0.47.0 is available")).toBeTruthy();
  });

  it("shows nothing when the update check is off", async () => {
    localStorage.setItem("ami-update-check", "off");
    await mount();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("update-banner")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
