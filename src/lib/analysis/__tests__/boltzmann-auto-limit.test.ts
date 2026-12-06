import { describe, it, expect, afterEach, vi } from "vitest";

/** n inputs and n outputs of distinct values (no single interpretation, no CoinJoin turbo). */
function tx(nIn: number, nOut: number) {
  return {
    txid: "f".repeat(64),
    fee: 1000,
    vin: Array.from({ length: nIn }, (_, i) => ({ is_coinbase: false, prevout: { value: 100_000 + i * 7_919 } })),
    vout: Array.from({ length: nOut }, (_, i) => ({ scriptpubkey_type: "v0_p2wpkh", value: 90_000 + i * 6_841 })),
  };
}

/** isAutoComputable as built for a platform. */
async function load(platform: { IS_NATIVE: boolean; IS_MOBILE_APP: boolean }) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_DESKTOP", platform.IS_NATIVE ? "1" : "");
  vi.stubEnv("NEXT_PUBLIC_NATIVE_TARGET", platform.IS_MOBILE_APP ? "mobile" : "desktop");
  return (await import("../boltzmann-detection")).isAutoComputable;
}

describe("Boltzmann auto-compute limit per platform", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("web: up to 19 txos", async () => {
    const auto = await load({ IS_NATIVE: false, IS_MOBILE_APP: false });
    expect(auto(tx(10, 9))).toBe(true);
    expect(auto(tx(10, 10))).toBe(false);
  });

  it("Android: up to 19 txos, like the web", async () => {
    const auto = await load({ IS_NATIVE: true, IS_MOBILE_APP: true });
    expect(auto(tx(10, 9))).toBe(true);
    expect(auto(tx(10, 10))).toBe(false);
  });

  it("desktop apps: up to 20 txos (the Rust engine on all cores)", async () => {
    const auto = await load({ IS_NATIVE: true, IS_MOBILE_APP: false });
    expect(auto(tx(10, 10))).toBe(true);
    expect(auto(tx(10, 11))).toBe(false);
  });
});
