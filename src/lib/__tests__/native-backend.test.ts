import { describe, it, expect } from "vitest";
import { effectiveRoute, hostKind, readSetup, writeSetup, type Setup } from "../native-backend";

const ONION = "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api";
const SOCKS = "socks5h://127.0.0.1:9050";

describe("readSetup: every stored form, old ones included", () => {
  it.each<[string, Parameters<typeof readSetup>, Setup]>([
    ["first run", [null, null, null], { server: "public", url: "", route: "builtin", proxy: null }],
    ["public", ["public", null, null], { server: "public", url: "", route: "direct", proxy: null }],
    ["mempool.space onion, built-in Tor", ["tor", null, "builtin-tor"], { server: "public", url: "", route: "builtin", proxy: null }],
    ["mempool.space onion, Orbot", ["tor", null, SOCKS], { server: "public", url: "", route: "external", proxy: SOCKS }],
    ["old: own node onion under the Tor option", ["tor", "http://abc.onion/api", "builtin-tor"], { server: "mempool", url: "http://abc.onion/api", route: "builtin", proxy: null }],
    ["own node", ["custom", "http://umbrel.local:3006/api", null], { server: "mempool", url: "http://umbrel.local:3006/api", route: "direct", proxy: null }],
    ["Electrum onion, external Tor", ["custom", "tcp://abc.onion:50001", SOCKS], { server: "electrum", url: "tcp://abc.onion:50001", route: "external", proxy: SOCKS }],
    ["public with a stale URL", ["public", "http://umbrel.local:3006/api", null], { server: "public", url: "", route: "direct", proxy: null }],
  ])("%s", (_, args, expected) => {
    expect(readSetup(...args)).toEqual(expected);
  });

  it("round-trips through writeSetup", () => {
    for (const s of [
      { server: "public", url: "", route: "direct", proxy: null },
      { server: "public", url: "", route: "builtin", proxy: null },
      { server: "mempool", url: "http://abc.onion/api", route: "external", proxy: SOCKS },
      { server: "electrum", url: "ssl://umbrel.local:50002", route: "direct", proxy: null },
    ] as Setup[]) {
      const w = writeSetup(s);
      expect(readSetup(w.choice, w.api, w.proxy)).toEqual(s);
    }
    // mempool.space through Tor stays on the "tor" choice (its onion address)
    expect(writeSetup({ server: "public", url: "", route: "builtin", proxy: null })).toEqual({ choice: "tor", api: null, proxy: "builtin-tor" });
  });
});

describe("hostKind and effectiveRoute", () => {
  it.each([
    [ONION, "onion"],
    ["tcp://abc.onion:50001", "onion"],
    ["http://umbrel.local:3006/api", "local"],
    ["http://192.168.1.20:3006/api", "local"],
    ["http://100.101.5.7:3006/api", "local"],
    ["ssl://node.tail1234.ts.net:50002", "local"],
    ["http://localhost:8080/api", "local"],
    ["http://[::1]:8080/api", "local"],
    ["https://mempool.example.com/api", "public"],
    ["ssl://electrum.blockstream.info:50002", "public"],
    ["http://[2001:db8::1]:3006/api", "public"],
    ["", "public"],
  ] as const)("%s -> %s", (url, kind) => {
    expect(hostKind(url)).toBe(kind);
  });

  it("an .onion needs Tor, a home address cannot use it, a public one keeps the choice", () => {
    expect(effectiveRoute("direct", ONION)).toBe("builtin");
    expect(effectiveRoute("external", ONION)).toBe("external");
    expect(effectiveRoute("builtin", "http://umbrel.local:3006/api")).toBe("direct");
    expect(effectiveRoute("builtin", "https://mempool.example.com/api")).toBe("builtin");
    expect(effectiveRoute("direct", "")).toBe("direct");
  });
});
