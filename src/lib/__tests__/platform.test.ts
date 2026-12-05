import { describe, it, expect } from "vitest";
import { normalizeSocksProxy, parseBackendChoice, routeFetch } from "../platform";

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
    ["socks5://[::1]:9050", "socks5://[::1]:9050"],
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
