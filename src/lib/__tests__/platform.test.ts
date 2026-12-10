import { describe, it, expect, vi } from "vitest";
import { detectOs, isExternalHref, nextZoom, normalizeSocksProxy, notifySignatureNeeded, parseBackendChoice, routeFetch } from "../platform";

const plugin = vi.hoisted(() => ({ loaded: false }));
vi.mock("@tauri-apps/plugin-notification", () => { plugin.loaded = true; return {}; });

const TAURI = "tauri://localhost";
const none = new Set<string>();

describe("routeFetch", () => {
  it.each([
    ["/data/entity-filter.bin", "web"],
    ["/wasm/boltzmann/boltzmann_rs_bg.wasm", "web"],
    [`${TAURI}/locales/en/common.json`, "web"],
    ["data:application/json,{}", "web"],
    ["blob:tauri://localhost/1234", "web"],
    ["https://mempool.space/api/blocks/tip/height", "native"],
    ["http://umbrel.local:3006/api/tx/abc", "native"],
    ["http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api/address/x", "native"],
  ] as const)("configured: %s -> %s", (url, expected) => {
    expect(routeFetch(url, TAURI, true, none)).toBe(expected);
  });

  it("blocks every external origin before a backend is chosen", () => {
    expect(routeFetch("https://mempool.space/api/blocks/tip/height", TAURI, false, none)).toBe("block");
    expect(routeFetch("https://whirlpoolstats.xyz/api/summary", TAURI, false, none)).toBe("block");
    // own files still load
    expect(routeFetch("/data/entity-filter.bin", TAURI, false, none)).toBe("web");
  });

  it("allows only the origin under test during setup", () => {
    const allowed = new Set(["http://umbrel.local:3006"]);
    expect(routeFetch("http://umbrel.local:3006/api/block-height/0", TAURI, false, allowed)).toBe("native");
    expect(routeFetch("https://mempool.space/api/blocks/tip/height", TAURI, false, allowed)).toBe("block");
  });

  it("treats the Windows webview origin as same-origin", () => {
    expect(routeFetch("http://tauri.localhost/data/x.bin", "http://tauri.localhost", true, none)).toBe("web");
  });
});

describe("normalizeSocksProxy", () => {
  it.each([
    ["socks5h://127.0.0.1:9050", "socks5h://127.0.0.1:9050"],
    [" SOCKS5H://LocalHost:9150/ ", "socks5h://localhost:9150"],
    ["socks5://[::1]:9050", "socks5h://[::1]:9050"],
    ["builtin-tor", "builtin-tor"],
  ])("accepts %j", (input, expected) => {
    expect(normalizeSocksProxy(input)).toBe(expected);
  });

  it.each(["", "127.0.0.1:9050", "http://127.0.0.1:9050", "socks4://127.0.0.1:9050", "socks5h://127.0.0.1", "socks5h://127.0.0.1:0", "socks5h://127.0.0.1:70000", "socks5h://u:p@127.0.0.1:9050"])(
    "rejects %j",
    (input) => {
      expect(normalizeSocksProxy(input)).toBeNull();
    },
  );
});

describe("parseBackendChoice", () => {
  it("accepts only known choices", () => {
    expect(parseBackendChoice("custom")).toBe("custom");
    expect(parseBackendChoice("tor")).toBe("tor");
    expect(parseBackendChoice("public")).toBe("public");
    expect(parseBackendChoice("")).toBeNull();
    expect(parseBackendChoice("mempool")).toBeNull();
  });
});

describe("detectOs", () => {
  it.each([
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15", "linux"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", "macos"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120", "windows"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36", "android"],
  ] as const)("%s -> %s", (ua, os) => {
    expect(detectOs(ua)).toBe(os);
  });
});

describe("isExternalHref", () => {
  it("is true only for http(s) on another origin", () => {
    expect(isExternalHref("https://github.com/Copexit/am-i-exposed", TAURI)).toBe(true);
    expect(isExternalHref("/guide/", TAURI)).toBe(false);
    expect(isExternalHref("#tx=abc", TAURI)).toBe(false);
    expect(isExternalHref("mailto:x@example.com", TAURI)).toBe(false);
  });
});

describe("nextZoom", () => {
  it("steps through the zoom levels and clamps", () => {
    expect(nextZoom(1, 1)).toBe(1.1);
    expect(nextZoom(1, -1)).toBe(0.9);
    expect(nextZoom(2, 1)).toBe(2);
    expect(nextZoom(0.67, -1)).toBe(0.67);
    expect(nextZoom(1.5, 0)).toBe(1);
  });
});

describe("nativeOverrides", () => {
  it("maps <key>_native variants onto their base keys", async () => {
    const { nativeOverrides } = await import("../i18n/config");
    expect(
      nativeOverrides({ "a.b": "in your browser", "a.b_native": "on this device", "c_other_native": "x", plain: "y" }),
    ).toEqual({ "a.b": "on this device", c_other: "x" });
  });
});

describe("notifySignatureNeeded", () => {
  it("does nothing on the web: the notification plugin is never loaded", async () => {
    await expect(notifySignatureNeeded()).resolves.toBeUndefined();
    expect(plugin.loaded).toBe(false);
  });
});
