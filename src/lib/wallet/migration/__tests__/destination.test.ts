import { describe, it, expect } from "vitest";
import { HDKey } from "@scure/bip32";
import { changeAddress } from "@/lib/wallet/psbt-builder";
import { destinationKey, nextUnusedChange, sameKey, type UsageReader } from "../destination";

const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(5));
const account = (path: string, versions: { public: number; private: number }) => {
  const a = MASTER.derive(path);
  return new HDKey({ versions, publicKey: a.publicKey!, chainCode: a.chainCode!, depth: 3, index: a.index, parentFingerprint: a.parentFingerprint }).publicExtendedKey;
};
const TPUB = account("m/84'/1'/0'", { public: 0x043587cf, private: 0x04358394 });
const XPUB = account("m/84'/0'/0'", { public: 0x0488b21e, private: 0x0488ade4 });

describe("destinationKey", () => {
  it("single-sig keys on the right network", () => {
    expect(destinationKey(TPUB, "signet", "p2wpkh")).toMatchObject({ scriptType: "p2wpkh" });
    expect(destinationKey(`wpkh(${XPUB}/<0;1>/*)`, "mainnet")).toMatchObject({ scriptType: "p2wpkh", network: "mainnet" });
  });

  it("a testnet key on mainnet is refused", () => {
    expect(destinationKey(TPUB, "mainnet", "p2wpkh")).toBe("network");
    expect(destinationKey(XPUB, "testnet4", "p2wpkh")).toBe("network");
  });

  it("a bare xpub/tpub needs its address type; never P2PKH by default", () => {
    expect(destinationKey(TPUB, "signet")).toBe("type");
    expect(destinationKey(TPUB, "signet", "p2tr")).toMatchObject({ scriptType: "p2tr" });
    // A descriptor carries its type: the hint is ignored
    expect(destinationKey(`tr(${TPUB}/<0;1>/*)`, "signet", "p2wpkh")).toMatchObject({ scriptType: "p2tr" });
  });

  it("sameKey ignores the script type", () => {
    const a = destinationKey(`wpkh(${XPUB}/<0;1>/*)`, "mainnet");
    const b = destinationKey(`tr(${XPUB}/<0;1>/*)`, "mainnet");
    const c = destinationKey(account("m/84'/0'/1'", { public: 0x0488b21e, private: 0x0488ade4 }), "mainnet", "p2wpkh");
    if (typeof a === "string" || typeof b === "string" || typeof c === "string") throw new Error("fixture");
    expect(sameKey(a, b)).toBe(true);
    expect(sameKey(a, c)).toBe(false);
  });

  it("multisig and garbage are refused", () => {
    expect(destinationKey(`wsh(sortedmulti(2,${XPUB}/0/*,${XPUB}/1/*))`, "mainnet")).toBe("multisig");
    expect(destinationKey("hello", "mainnet")).toBe("invalid");
    expect(destinationKey("", "mainnet")).toBe("invalid");
  });
});

describe("nextUnusedChange", () => {
  const key = destinationKey(XPUB, "mainnet", "p2wpkh");
  if (typeof key === "string") throw new Error("fixture");
  const reader = (used: number[]): UsageReader & { calls: number } => {
    const usedAddr = new Set(used.map(i => changeAddress(key, i)));
    const r = {
      calls: 0,
      async getAddress(a: string) { r.calls++; return { chain_stats: { tx_count: usedAddr.has(a) ? 1 : 0 }, mempool_stats: { tx_count: 0 } }; },
    };
    return r;
  };

  it("one past the highest used", async () => {
    expect(await nextUnusedChange(reader([0, 1, 2, 3, 4]), key, 0)).toBe(5);
  });

  it("never below the floor", async () => {
    expect(await nextUnusedChange(reader([]), key, 12)).toBe(12);
  });

  it("looks past a gap, stops after CHANGE_GAP unused in a row", async () => {
    const r = reader([7]);
    expect(await nextUnusedChange(r, key, 0)).toBe(8);
    expect(r.calls).toBe(8 + 20);
  });
});
