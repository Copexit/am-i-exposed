import { describe, expect, it, vi } from "vitest";
import type { MempoolClient } from "@/lib/api/mempool";
import type { AddressFilter } from "../types";

const invoke = vi.fn(async (cmd: string, args?: { addresses?: string[] }) => {
  if (cmd === "entity_full_open") return { addressCount: 30, fpr: 0.001, buildDate: "2026-12-01" };
  if (cmd === "entity_lookup") {
    return (args?.addresses ?? [])
      .filter((a) => a.toLowerCase().startsWith("bc1qnamed") || a === "1Bloom")
      .map((a) => ({ address: a, name: a === "1Bloom" ? null : "Kraken", category: a === "1Bloom" ? null : "exchange" }));
  }
  throw new Error(cmd);
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { openNativeFull, prefetchEntities, withEntityPrefetch, collectAddresses } = await import("../native-entity");
const { lookupEntityName, lookupEntityCategory } = await import("../entity-index");

const core: AddressFilter = { has: (a) => a === "1CoreOnly", meta: { version: 1, addressCount: 1, fpr: 0, buildDate: "" } };

describe("native entity lookups", () => {
  it("collects addresses from nested API data", () => {
    const tx = { vin: [{ prevout: { scriptpubkey_address: "a" } }], vout: [{ scriptpubkey_address: "b" }, { value: 1 }] };
    expect([...collectAddresses([tx, { address: "c" }])]).toEqual(["a", "b", "c"]);
  });

  it("answers from prefetched Rust results, the core index on a miss", async () => {
    const filter = await openNativeFull(core);
    expect(filter?.meta.addressCount).toBe(30);
    const client = { getTransaction: async () => ({ vout: [{ scriptpubkey_address: "bc1qnamed1" }, { scriptpubkey_address: "1Bloom" }, { scriptpubkey_address: "1Nothing" }] }) } as unknown as MempoolClient;
    await withEntityPrefetch(client).getTransaction("00");
    expect(filter?.has("bc1qnamed1")).toBe(true);
    expect(lookupEntityName("bc1qnamed1")).toBe("Kraken");
    expect(lookupEntityCategory("bc1qnamed1")).toBe("exchange");
    expect(filter?.has("1Bloom")).toBe(true);
    expect(lookupEntityName("1Bloom")).toBeNull();
    expect(filter?.has("1Nothing")).toBe(false);
    // Never prefetched: the core index decides
    expect(filter?.has("1CoreOnly")).toBe(true);
    // Known addresses are not looked up again
    invoke.mockClear();
    await prefetchEntities({ address: "bc1qnamed1" });
    expect(invoke).not.toHaveBeenCalled();
  });
});
