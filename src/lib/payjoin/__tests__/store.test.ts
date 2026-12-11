// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hexToBytes } from "@/lib/bitcoin/hex";
import { toBase64 } from "@/lib/wallet/psbt-builder";
import type { PayjoinLock, PayjoinProgress, ReceiveLock, ReceiveProgress } from "../store";

/** In-memory stand-in for src-tauri/src/store.rs (one write = one transaction). */
const db = new Map<string, Map<string, string>>();
const ns = (n: string) => db.get(n) ?? db.set(n, new Map()).get(n)!;
let failWrite = false;
type Args = { ns: string; k?: string; entries?: [string, string | null][] };
const invoke = vi.fn(async (cmd: string, a: Args = { ns: "" }): Promise<unknown> => {
  switch (cmd) {
    case "store_get":
      return ns(a.ns).get(a.k ?? "") ?? null;
    case "store_get_all":
      return [...ns(a.ns)];
    case "store_write":
      // A little delay: interleaving bugs would show
      await new Promise((r) => setTimeout(r, 2));
      if (failWrite) throw "disk";
      for (const [k, v] of a.entries ?? []) {
        ns(a.ns).delete(k);
        if (v !== null) ns(a.ns).set(k, v);
      }
      return null;
    case "store_clear":
      ns(a.ns).clear();
      return null;
    case "store_wipe":
    case "tor_wipe":
      db.clear();
      return null;
    default:
      throw new Error(`unexpected ${cmd}`);
  }
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const XPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const T0 = 1_700_000_000_000;

function session(id = "s1", hash = "ab".repeat(32)): { lock: PayjoinLock; progress: PayjoinProgress } {
  return {
    lock: {
      id, network: "signet", outpoints: [`${"c".repeat(64)}:0`],
      recipient: { address: "tb1qrecipient", amount: 10_000, label: "shop" },
      mailboxHash: hash, originalTx: "0200", originalTxid: "d".repeat(64),
      state: "waiting", createdAt: T0, expiresAt: T0 + 86_400_000, updatedAt: T0,
    },
    progress: {
      id, uri: "bitcoin:tb1qrecipient?amount=0.0001&pj=https://example.invalid/AB", relay: "https://pj.benalleng.com",
      options: { feeContribution: 100, changeIndex: 1, lockOutput: true, feeRate: 2 },
      inputs: [{ outpoint: `${"c".repeat(64)}:0`, chain: 0, index: 3, value: 50_000 }],
      changeIndex: 1, events: ["start-1", "start-2"], engineVersion: "1",
    },
  };
}

const PUB = hexToBytes("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
/** A proposal-like PSBT; with `der` an input and the output carry a derivation, with `xpub` a global xpub. */
function psbt(opts: { der?: "bip32" | "tap"; xpub?: boolean } = {}): string {
  const tx = new btc.Transaction();
  const der = opts.der === "bip32"
    ? { bip32Derivation: [[PUB, { fingerprint: 0x12345678, path: [0x80000054, 0x80000001, 0x80000000, 0, 3] }]] as [Uint8Array, { fingerprint: number; path: number[] }][] }
    : opts.der === "tap"
      ? { tapBip32Derivation: [[PUB.subarray(1), { hashes: [], der: { fingerprint: 0x12345678, path: [0x80000056, 0, 1] } }]] as [Uint8Array, { hashes: Uint8Array[]; der: { fingerprint: number; path: number[] } }][] }
      : {};
  tx.addInput({ txid: "c".repeat(64), index: 0, witnessUtxo: { script: btc.p2wpkh(PUB).script, amount: 50_000n }, ...der });
  tx.addOutput({ script: btc.p2wpkh(PUB).script, amount: 40_000n });
  if (opts.xpub) {
    (tx as unknown as { global: { xpub?: unknown[] } }).global.xpub = [[{
      version: 0x043587cf, depth: 3, parentFingerprint: 1, childNumber: 0x80000000, chainCode: new Uint8Array(32).fill(1), publicKey: PUB,
    }, { fingerprint: 0x12345678, path: [0x80000054, 0x80000001, 0x80000000] }]];
  }
  return toBase64(tx.toPSBT(0));
}
const RAW_TX_HEX = "02000000000100000000";

/** A clean PSBT whose base64 contains "/m/1/" (an OP_RETURN payload, padded until the base64 lines up). */
function psbtWithPathText(): string {
  const chunk = Uint8Array.from(atob("AA/m/1/A"), (c) => c.charCodeAt(0));
  for (let pad = 0; pad < 3; pad++) {
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: "c".repeat(64), index: 0, witnessUtxo: { script: btc.p2wpkh(PUB).script, amount: 50_000n } });
    tx.addOutput({ script: btc.Script.encode(["RETURN", new Uint8Array([...new Uint8Array(pad), ...chunk])]), amount: 0n });
    const b64 = toBase64(tx.toPSBT(0));
    if (b64.includes("/m/1/")) return b64;
  }
  throw new Error("no alignment");
}

function receive(id = "r1", address = "tb1qgiven"): { lock: ReceiveLock; progress: ReceiveProgress } {
  return {
    lock: {
      role: "receive", id, network: "signet", walletId: "w1", address, amount: 120_000,
      directory: "https://pj.example.invalid", uri: `bitcoin:${address}?pj=https://pj.example.invalid/AB`, mailboxHash: "cd".repeat(32),
      state: "open", createdAt: T0, expiresAt: T0 + 86_400_000, updatedAt: T0, openedAt: T0, keySource: "repo",
    },
    progress: { id, events: ["created"], engineVersion: "1" },
  };
}
const SEEN_A = "5a".repeat(32);
const SEEN_B = "5b".repeat(32);

type StoreModule = typeof import("../store");
type Platform = typeof import("@/lib/platform");

/** The behaviour both backends share. */
function shared(get: () => StoreModule, corruptRow: (kind: "lock" | "progress", id: string) => Promise<void>) {
  const store = () => get().payjoinStore();
  const records = async () => (await store().open()).records;

  it("round trips create and open", async () => {
    const s = session();
    await store().create(s);
    expect(await store().open()).toEqual({ records: [s], corrupt: [] });
    expect(await store().isMailboxUsed(s.lock.mailboxHash)).toBe(true);
    expect(await store().isMailboxUsed("ff".repeat(32))).toBe(false);
  });

  it("opens empty as [] when nothing is stored", async () => {
    expect(await store().open()).toEqual({ records: [], corrupt: [] });
  });

  it("refuses a used mailbox atomically: nothing of the second session is written", async () => {
    await store().create(session("s1"));
    await expect(store().create(session("s2"))).rejects.toThrow("mailbox-used");
    expect((await records()).map((r) => r.lock.id)).toEqual(["s1"]);
    expect(await store().isMailboxUsed("ab".repeat(32))).toBe(true);
  });

  it("refuses an existing session id with session-exists, writing nothing", async () => {
    await store().create(session("s1"));
    await expect(store().create(session("s1", "ee".repeat(32)))).rejects.toThrow("session-exists");
    expect(await store().isMailboxUsed("ee".repeat(32))).toBe(false);
  });

  it("transition: compare-and-set on updatedAt, lock and progress in one write", async () => {
    const s = session();
    await store().create(s);
    expect(await store().transition("s1", T0, { state: "proposal", updatedAt: T0 + 5 }, { proposal: psbt(), events: ["start-1", "start-2", "p"] })).toEqual({ status: "ok", updatedAt: T0 + 5 });
    const r = (await records())[0]!;
    expect(r.lock.state).toBe("proposal");
    expect(r.lock.updatedAt).toBe(T0 + 5);
    expect(r.progress?.proposal).toBe(psbt());
    expect(r.progress?.events).toHaveLength(3);
  });

  it("transition with a stale updatedAt returns conflict and changes nothing", async () => {
    await store().create(session());
    expect((await store().transition("s1", T0, { state: "proposal", updatedAt: T0 + 5 })).status).toBe("ok");
    const before = await store().open();
    expect(await store().transition("s1", T0, { state: "stopped" }, { events: ["x"] })).toEqual({ status: "conflict" });
    expect(await store().open()).toEqual(before);
  });

  it("transition returns the new updatedAt: chained transitions need no re-read", async () => {
    await store().create(session());
    const a = await store().transition("s1", T0, { state: "proposal" });
    if (a.status !== "ok") throw new Error("expected ok");
    expect(a.updatedAt).toBeGreaterThan(T0);
    const b = await store().transition("s1", a.updatedAt, { state: "signed" });
    if (b.status !== "ok") throw new Error("expected ok");
    expect(b.updatedAt).toBeGreaterThan(a.updatedAt);
    expect(await store().transition("s1", a.updatedAt, { state: "stopped" })).toEqual({ status: "conflict" });
    const r = (await records())[0]!;
    expect(r.lock.state).toBe("signed");
    expect(r.lock.updatedAt).toBe(b.updatedAt);
    await expect(store().transition("s1", b.updatedAt, { updatedAt: b.updatedAt })).rejects.toThrow();
    expect(await store().transition("missing", T0, { state: "signed" })).toEqual({ status: "conflict" });
  });

  it("two concurrent transitions from the same updatedAt: exactly one wins", async () => {
    await store().create(session());
    const results = await Promise.all([
      store().transition("s1", T0, { state: "proposal", updatedAt: T0 + 1 }),
      store().transition("s1", T0, { state: "stopped", updatedAt: T0 + 2 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["conflict", "ok"]);
  });

  it("remove needs a terminal state and a seen outcome; the mailbox mark survives it", async () => {
    const s = session();
    await store().create(s);
    await expect(store().remove("s1")).rejects.toThrow("not-terminal");
    expect((await store().transition("s1", T0, { seenAt: T0 + 1, updatedAt: T0 + 1 })).status).toBe("ok");
    await expect(store().remove("s1")).rejects.toThrow("not-terminal");
    expect((await store().transition("s1", T0 + 1, { state: "paid-payjoin", seenAt: undefined, updatedAt: T0 + 2 })).status).toBe("ok");
    await expect(store().remove("s1")).rejects.toThrow("not-seen");
    expect(await records()).toHaveLength(1);
    expect((await store().transition("s1", T0 + 2, { seenAt: T0 + 9, updatedAt: T0 + 9 })).status).toBe("ok");
    await store().remove("s1");
    expect(await store().open()).toEqual({ records: [], corrupt: [] });
    expect(await store().isMailboxUsed(s.lock.mailboxHash)).toBe(true);
  });

  it("removing a not-sent session that never POSTed frees its request (mailbox mark cleared); one that did keeps it", async () => {
    await store().create(session("s1", "a1".repeat(32)));
    expect((await store().transition("s1", T0, { state: "stopped", stopKind: "not-sent", seenAt: T0 + 1, updatedAt: T0 + 1 })).status).toBe("ok");
    await store().remove("s1");
    expect(await store().isMailboxUsed("a1".repeat(32))).toBe(false);

    await store().create(session("s2", "a2".repeat(32)));
    expect((await store().transition("s2", T0, { state: "stopped", stopKind: "not-sent", attemptedAt: T0, seenAt: T0 + 1, updatedAt: T0 + 1 })).status).toBe("ok");
    await store().remove("s2");
    expect(await store().isMailboxUsed("a2".repeat(32))).toBe(true);
  });

  it("refuses a record carrying an xpub or a derivation path, and a stored record has neither", async () => {
    const s = session();
    await expect(store().create({ ...s, lock: { ...s.lock, recipient: { ...s.lock.recipient, label: XPUB } } })).rejects.toThrow();
    await expect(store().create({ ...s, progress: { ...s.progress, events: ["m/84'/1'/0'/0/3"] } })).rejects.toThrow();
    await expect(store().transition("s1", T0, { originalTx: XPUB })).resolves.toEqual({ status: "conflict" });
    await store().create(s);
    await expect(store().transition("s1", T0, { originalTx: XPUB })).rejects.toThrow();
    const json = JSON.stringify(await store().open());
    expect(json).not.toContain(XPUB);
    expect(json).not.toMatch(/m\/\d/);
    expect(json).not.toMatch(/[xyztuv]pub/i);
  });

  it("checks for paths in every field but the uri and the recipient's label", async () => {
    const s = session();
    await expect(store().create({ ...s, lock: { ...s.lock, originalTxid: "84'/1'/0'" } })).rejects.toThrow("record-has-key-data");
    const ok = {
      lock: { ...s.lock, recipient: { ...s.lock.recipient, label: "Invoice m/84'/1'/" } },
      progress: { ...s.progress, uri: `${s.progress.uri}&message=m/84'/1'/0'` },
    };
    await store().create(ok);
    expect(await records()).toEqual([ok]);
  });

  it("refuses a proposal PSBT carrying a global xpub or a bip32 / taproot derivation", async () => {
    const s = session();
    for (const bad of [psbt({ der: "bip32" }), psbt({ der: "tap" }), psbt({ xpub: true })]) {
      await expect(store().create({ ...s, progress: { ...s.progress, proposal: bad } })).rejects.toThrow("record-has-key-data");
    }
    await expect(store().create({ ...s, progress: { ...s.progress, proposal: "not a psbt" } })).rejects.toThrow("proposal-not-psbt");
    await store().create(s);
    await expect(store().transition("s1", T0, {}, { proposal: psbt({ der: "bip32" }) })).rejects.toThrow("record-has-key-data");
    expect((await store().transition("s1", T0, { updatedAt: T0 + 1 }, { proposal: psbt() })).status).toBe("ok");
  });

  it("stores signedPayjoin only as raw transaction hex, never a PSBT", async () => {
    await store().create(session());
    const psbtHex = Array.from(atob(psbt()), (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    await expect(store().transition("s1", T0, {}, { signedPayjoin: psbt() })).rejects.toThrow("signed-payjoin-not-raw-tx");
    await expect(store().transition("s1", T0, {}, { signedPayjoin: psbtHex })).rejects.toThrow("signed-payjoin-not-raw-tx");
    expect((await store().transition("s1", T0, { updatedAt: T0 + 1 }, { signedPayjoin: RAW_TX_HEX })).status).toBe("ok");
    expect((await records())[0]!.progress?.signedPayjoin).toBe(RAW_TX_HEX);
  });

  it("a corrupt lock hides only its own session; discardCorrupt drops it and keeps the mailbox mark", async () => {
    await store().create(session("s1", "01".repeat(32)));
    await store().create(session("s2", "02".repeat(32)));
    await expect(store().discardCorrupt("s1")).rejects.toThrow("not-corrupt");
    await corruptRow("lock", "s1");
    // Not reported by open() yet
    await expect(store().discardCorrupt("s1")).rejects.toThrow("not-corrupt");
    const r = await store().open();
    expect(r.corrupt).toEqual(["s1"]);
    expect(r.records.map((x) => x.lock.id)).toEqual(["s2"]);
    await expect(store().discardCorrupt("s2")).rejects.toThrow("not-corrupt");
    await expect(store().transition("s1", T0, { state: "stopped" })).rejects.toThrow("corrupt");
    await store().discardCorrupt("s1");
    expect(await store().open()).toEqual({ records: [session("s2", "02".repeat(32))], corrupt: [] });
    expect(await store().isMailboxUsed("01".repeat(32))).toBe(true);
  });

  it("a corrupt progress returns the lock with progress null; discardCorrupt drops only the progress", async () => {
    const s = session();
    await store().create(s);
    await corruptRow("progress", "s1");
    expect(await store().open()).toEqual({ records: [{ lock: s.lock, progress: null }], corrupt: ["s1"] });
    await store().discardCorrupt("s1");
    // The lock stays: coins locked and watched until an outcome is known
    expect(await store().open()).toEqual({ records: [{ lock: s.lock, progress: null }], corrupt: [] });
    await expect(store().discardCorrupt("s1")).rejects.toThrow("not-corrupt");
    expect(await store().isMailboxUsed(s.lock.mailboxHash)).toBe(true);
  });

  it("records survive the cache clear", async () => {
    await store().create(session());
    const { idbClear } = await import("@/lib/api/idb-cache");
    const { clearSavedWallets } = await import("@/lib/wallet/saved-wallets");
    await Promise.all([idbClear(), clearSavedWallets()]);
    expect(await records()).toHaveLength(1);
  });

  it("is not part of the encrypted backup", async () => {
    const s = session();
    await store().create(s);
    const { buildBackup } = await import("@/hooks/backup");
    const json = JSON.stringify(await buildBackup({ includeWallets: true, includeSavedWallets: true, includeSettings: true }));
    expect(json).not.toContain(s.lock.originalTxid);
    expect(json).not.toContain(s.lock.mailboxHash);
  });
}

/** Receive records, on both backends. */
function sharedReceive(
  get: () => StoreModule, corruptReceive: (id: string) => Promise<void>, writeReceiveLock: (lock: Record<string, unknown>) => Promise<void>,
) {
  const store = () => get().payjoinStore();

  it("createReceive then openReceive returns it; open() (send records) does not; the address is given out", async () => {
    const r = receive();
    await store().create(session());
    await store().createReceive(r);
    expect(await store().openReceive()).toEqual({ records: [r], corrupt: [] });
    expect((await store().open()).records.map((x) => x.lock.id)).toEqual(["s1"]);
    expect([...await store().givenOut("w1")]).toEqual(["tb1qgiven"]);
    expect(await store().givenOut("w2")).toEqual(new Set());
    await expect(store().createReceive(receive("r1", "tb1qother"))).rejects.toThrow("session-exists");
    expect(await store().givenOut("w1")).toEqual(new Set(["tb1qgiven"]));
  });

  it("createReceive refuses an address already given out by this wallet, writing nothing", async () => {
    await store().createReceive(receive("r1"));
    await expect(store().createReceive(receive("r2"))).rejects.toThrow("address-given");
    expect((await store().openReceive()).records.map((x) => x.lock.id)).toEqual(["r1"]);
    const other = receive("r3");
    await store().createReceive({ ...other, lock: { ...other.lock, walletId: "w2" } });
    expect(await store().givenOut("w2")).toEqual(new Set(["tb1qgiven"]));
  });

  it("transitionReceive refuses a hash another session already marked seen, writing nothing", async () => {
    await store().createReceive(receive("r1", "tb1qa"));
    await store().createReceive(receive("r2", "tb1qb"));
    expect((await store().transitionReceive("r1", T0, { state: "contribute", updatedAt: T0 + 1 }, { seenAnswer: [false] }, [SEEN_A])).status).toBe("ok");
    const before = await store().openReceive();
    expect(await store().transitionReceive("r2", T0, { state: "contribute", updatedAt: T0 + 1 }, { seenAnswer: [false, false] }, [SEEN_B, SEEN_A])).toEqual({ status: "seen" });
    expect(await store().openReceive()).toEqual(before);
    expect(await store().isSeen(SEEN_B)).toBe(false);
  });

  it("a half-written receive lock (missing network, createdAt, expiresAt or directory) is corrupt", async () => {
    await store().createReceive(receive("r1", "tb1qa"));
    for (const drop of ["network", "createdAt", "expiresAt", "directory"] as const) {
      const { [drop]: _gone, ...half } = receive("r2", "tb1qb").lock;
      await writeReceiveLock(half);
      expect(await store().openReceive()).toEqual({ records: [receive("r1", "tb1qa")], corrupt: ["r2"] });
    }
  });

  it("a toSign whose base64 happens to read like a derivation path is stored (it is decoded instead of scanned)", async () => {
    await store().createReceive(receive());
    const toSign = psbtWithPathText();
    expect(toSign).toMatch(/\bm\/\d+['h]?\//);
    expect((await store().transitionReceive("r1", T0, { updatedAt: T0 + 1 }, { toSign })).status).toBe("ok");
    expect((await store().openReceive()).records[0]!.progress?.toSign).toBe(toSign);
  });

  it("transitionReceive: compare-and-set; a stale updatedAt is a conflict and writes nothing, seen marks included", async () => {
    await store().createReceive(receive());
    expect(await store().transitionReceive("r1", T0, { state: "checking", updatedAt: T0 + 1 })).toEqual({ status: "ok", updatedAt: T0 + 1 });
    const before = await store().openReceive();
    expect(await store().transitionReceive("r1", T0, { state: "ended" }, { seenAnswer: [false] }, [SEEN_A])).toEqual({ status: "conflict" });
    expect(await store().openReceive()).toEqual(before);
    expect(await store().isSeen(SEEN_A)).toBe(false);
    expect(await store().transitionReceive("missing", T0, {})).toEqual({ status: "conflict" });
  });

  it("seenHashes are written with the progress patch and are visible to isSeen", async () => {
    await store().createReceive(receive());
    expect(await store().isSeen(SEEN_A)).toBe(false);
    const r = await store().transitionReceive("r1", T0, { state: "contribute", updatedAt: T0 + 1 }, { seenAnswer: [false, false] }, [SEEN_A, SEEN_B]);
    expect(r.status).toBe("ok");
    expect(await store().isSeen(SEEN_A)).toBe(true);
    expect(await store().isSeen(SEEN_B)).toBe(true);
    expect(await store().isSeen("00".repeat(32))).toBe(false);
    expect((await store().openReceive()).records[0]!.progress?.seenAnswer).toEqual([false, false]);
  });

  it("removeReceive needs a terminal state and seenAt; the given-out and seen marks survive it", async () => {
    await store().createReceive(receive());
    expect((await store().transitionReceive("r1", T0, { seenAt: T0 + 1, updatedAt: T0 + 1 }, undefined, [SEEN_A])).status).toBe("ok");
    await expect(store().removeReceive("r1")).rejects.toThrow("not-terminal");
    expect((await store().transitionReceive("r1", T0 + 1, { state: "received-payjoin", seenAt: undefined, updatedAt: T0 + 2 })).status).toBe("ok");
    await expect(store().removeReceive("r1")).rejects.toThrow("not-seen");
    expect((await store().transitionReceive("r1", T0 + 2, { seenAt: T0 + 3, updatedAt: T0 + 3 })).status).toBe("ok");
    await store().removeReceive("r1");
    expect(await store().openReceive()).toEqual({ records: [], corrupt: [] });
    expect(await store().givenOut("w1")).toEqual(new Set(["tb1qgiven"]));
    expect(await store().isSeen(SEEN_A)).toBe(true);
  });

  it("refuses a receive record carrying an xpub, a derivation path or a toSign PSBT with derivations", async () => {
    const r = receive();
    await expect(store().createReceive({ ...r, lock: { ...r.lock, paidBy: XPUB } })).rejects.toThrow("record-has-key-data");
    await expect(store().createReceive({ ...r, progress: { ...r.progress, events: ["m/84'/1'/0'/0/3"] } })).rejects.toThrow("record-has-key-data");
    expect(await store().givenOut("w1")).toEqual(new Set());
    await store().createReceive(r);
    await expect(store().transitionReceive("r1", T0, { originalTx: XPUB })).rejects.toThrow("record-has-key-data");
    await expect(store().transitionReceive("r1", T0, {}, { toSign: psbt({ der: "bip32" }) })).rejects.toThrow("record-has-key-data");
    expect((await store().transitionReceive("r1", T0, { state: "sign", updatedAt: T0 + 1 }, { toSign: psbt() })).status).toBe("ok");
    expect(JSON.stringify(await store().openReceive())).not.toContain(XPUB);
  });

  it("a corrupt receive row is listed in corrupt without hiding the others, and leaves send records alone", async () => {
    await store().create(session());
    await store().createReceive(receive("r1", "tb1qa"));
    await store().createReceive(receive("r2", "tb1qb"));
    await corruptReceive("r1");
    const r = await store().openReceive();
    expect(r.corrupt).toEqual(["r1"]);
    expect(r.records.map((x) => x.lock.id)).toEqual(["r2"]);
    expect(await store().open()).toEqual({ records: [session()], corrupt: [] });
    await expect(store().transitionReceive("r1", T0, { state: "ended" })).rejects.toThrow("corrupt");
  });
}

describe("payjoin store (web, IndexedDB)", () => {
  let m: StoreModule;
  beforeAll(async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "");
    m = await import("../store");
  });
  beforeEach(async () => {
    const { deleteIdb } = await import("@/lib/platform");
    await deleteIdb("aie-payjoin");
  });
  afterEach(() => vi.restoreAllMocks());

  shared(() => m, (kind, id) => new Promise<void>((resolve, reject) => {
    const r = indexedDB.open("aie-payjoin");
    r.onsuccess = () => {
      const store = kind === "lock" ? "locks" : "progress";
      const tx = r.result.transaction(store, "readwrite");
      tx.objectStore(store).put({ id, state: "bogus", events: "nope" });
      tx.oncomplete = () => { r.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }));

  sharedReceive(() => m, (id) => new Promise<void>((resolve, reject) => {
    const r = indexedDB.open("aie-payjoin");
    r.onsuccess = () => {
      const tx = r.result.transaction("locks", "readwrite");
      tx.objectStore("locks").put({ id, role: "receive", state: "bogus" });
      tx.oncomplete = () => { r.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), (lock) => new Promise<void>((resolve, reject) => {
    const r = indexedDB.open("aie-payjoin");
    r.onsuccess = () => {
      const tx = r.result.transaction("locks", "readwrite");
      tx.objectStore("locks").put(lock);
      tx.oncomplete = () => { r.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }));

  it("the seen marks and the transition consuming the Original are one transaction: a failing put writes neither", async () => {
    await m.payjoinStore().createReceive(receive());
    // The second mark is not a valid key: its put throws after the lock, progress and first seen puts
    const badHash = (() => 1) as unknown as string;
    await expect(m.payjoinStore().transitionReceive("r1", T0, { state: "contribute", updatedAt: T0 + 1 }, { seenAnswer: [false, false] }, [SEEN_A, badHash])).rejects.toThrow();
    expect(await m.payjoinStore().isSeen(SEEN_A)).toBe(false);
    expect(await m.payjoinStore().openReceive()).toEqual({ records: [receive()], corrupt: [] });
  });

  it("upgrades a version 1 database, keeping its send records", async () => {
    const s = session();
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open("aie-payjoin", 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore("locks", { keyPath: "id" }).put(s.lock);
        r.result.createObjectStore("progress", { keyPath: "id" }).put(s.progress);
        r.result.createObjectStore("mailboxes", { keyPath: "hash" }).put({ hash: s.lock.mailboxHash });
      };
      r.onsuccess = () => { r.result.close(); resolve(); };
      r.onerror = () => reject(r.error);
    });
    expect(await m.payjoinStore().open()).toEqual({ records: [s], corrupt: [] });
    expect(await m.payjoinStore().isSeen(SEEN_A)).toBe(false);
    expect(await m.payjoinStore().givenOut("w1")).toEqual(new Set());
  });

  it("create is all-or-nothing: a failing put inside the transaction leaves no lock, progress or mailbox mark", async () => {
    const s = session();
    // A function cannot be cloned into IndexedDB: the progress put throws inside the transaction
    const bad = { ...s, progress: { ...s.progress, relay: (() => 1) as unknown as string } };
    await expect(m.payjoinStore().create(bad)).rejects.toThrow();
    expect(await m.payjoinStore().open()).toEqual({ records: [], corrupt: [] });
    expect(await m.payjoinStore().isMailboxUsed(s.lock.mailboxHash)).toBe(false);
  });

  it("returns a lock without progress as such", async () => {
    await m.payjoinStore().create(session());
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("aie-payjoin");
      req.onsuccess = () => {
        const tx = req.result.transaction("progress", "readwrite");
        tx.objectStore("progress").delete("s1");
        tx.oncomplete = () => { req.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
    const r = (await m.payjoinStore().open()).records[0]!;
    expect(r.lock.id).toBe("s1");
    expect(r.progress).toBeNull();
  });

  it("throws StoreUnavailable when opening IndexedDB is blocked", async () => {
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      const req = {} as IDBOpenDBRequest;
      setTimeout(() => (req.onblocked as (() => void) | null)?.());
      return req;
    });
    await expect(m.payjoinStore().open()).rejects.toBeInstanceOf(m.StoreUnavailable);
  });

  it("open, isMailboxUsed and create throw StoreUnavailable when IndexedDB cannot be opened (never [] or false)", async () => {
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      const req = {} as IDBOpenDBRequest;
      setTimeout(() => (req.onerror as (() => void) | null)?.());
      return req;
    });
    await expect(m.payjoinStore().open()).rejects.toBeInstanceOf(m.StoreUnavailable);
    await expect(m.payjoinStore().isMailboxUsed("ab".repeat(32))).rejects.toBeInstanceOf(m.StoreUnavailable);
    await expect(m.payjoinStore().create(session())).rejects.toBeInstanceOf(m.StoreUnavailable);
  });

  it("throws StoreUnavailable without IndexedDB at all", async () => {
    vi.stubGlobal("indexedDB", undefined);
    try {
      await expect(m.payjoinStore().open()).rejects.toBeInstanceOf(m.StoreUnavailable);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("storageIsPersistent", () => {
    afterEach(() => vi.unstubAllGlobals());
    const stubStorage = (storage: unknown) => vi.stubGlobal("navigator", { ...navigator, storage });

    it("true when already persisted", async () => {
      const persist = vi.fn();
      stubStorage({ persisted: async () => true, persist });
      expect(await m.storageIsPersistent()).toBe(true);
      expect(persist).not.toHaveBeenCalled();
    });
    it("true when persist() is granted", async () => {
      stubStorage({ persisted: async () => false, persist: async () => true });
      expect(await m.storageIsPersistent()).toBe(true);
    });
    it("false when persist() is refused", async () => {
      stubStorage({ persisted: async () => false, persist: async () => false });
      expect(await m.storageIsPersistent()).toBe(false);
    });
    it("false when the API is missing or throws", async () => {
      stubStorage(undefined);
      expect(await m.storageIsPersistent()).toBe(false);
      stubStorage({ persisted: async () => { throw new Error("no"); }, persist: async () => true });
      expect(await m.storageIsPersistent()).toBe(false);
    });
  });
});

describe("payjoin store (native, nativeStore)", () => {
  let m: StoreModule;
  let p: Platform;
  beforeAll(async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    p = await import("@/lib/platform");
    m = await import("../store");
  });
  beforeEach(async () => {
    await p.nativeStore.write("flush", []);
    db.clear();
    failWrite = false;
    p._resetStoreForTest([]);
  });

  shared(() => m, async (kind, id) => {
    ns("payjoin-sessions").set(`${kind}:${id}`, "{not json");
  });

  sharedReceive(() => m, async (id) => {
    ns("payjoin-sessions").set(`rlock:${id}`, "{not json");
  }, async (lock) => {
    ns("payjoin-sessions").set(`rlock:${String(lock.id)}`, JSON.stringify(lock));
  });

  it("writes receive keys rlock:<id>, rprogress:<id>, given:<walletId>:<address>, seen:<hash>", async () => {
    await m.payjoinStore().createReceive(receive());
    await m.payjoinStore().transitionReceive("r1", T0, { updatedAt: T0 + 1 }, { seenAnswer: [false] }, [SEEN_A]);
    expect([...ns("payjoin-sessions").keys()].sort()).toEqual(["given:w1:tb1qgiven", "rlock:r1", "rprogress:r1", `seen:${SEEN_A}`]);
  });

  it("the seen marks and the transition consuming the Original are one store_write: a failing write writes neither", async () => {
    await m.payjoinStore().createReceive(receive());
    invoke.mockClear();
    failWrite = true;
    await expect(m.payjoinStore().transitionReceive("r1", T0, { state: "contribute", updatedAt: T0 + 1 }, { seenAnswer: [false] }, [SEEN_A])).rejects.toBeDefined();
    failWrite = false;
    expect(invoke.mock.calls.filter(([c, a]) => c === "store_write" && a?.ns === "payjoin-sessions")).toHaveLength(1);
    expect(await m.payjoinStore().isSeen(SEEN_A)).toBe(false);
    expect(await m.payjoinStore().openReceive()).toEqual({ records: [receive()], corrupt: [] });
  });

  it("writes the keys lock:<id>, progress:<id>, mailbox:<hash> in namespace payjoin-sessions", async () => {
    const s = session();
    await m.payjoinStore().create(s);
    expect([...ns("payjoin-sessions").keys()].sort()).toEqual([`lock:s1`, `mailbox:${s.lock.mailboxHash}`, `progress:s1`]);
  });

  it("create is all-or-nothing: a failing write leaves no lock, progress or mailbox mark", async () => {
    failWrite = true;
    await expect(m.payjoinStore().create(session())).rejects.toBeDefined();
    failWrite = false;
    expect(ns("payjoin-sessions").size).toBe(0);
    expect(await m.payjoinStore().open()).toEqual({ records: [], corrupt: [] });
  });

  it("each transition is one store_write call", async () => {
    await m.payjoinStore().create(session());
    invoke.mockClear();
    await m.payjoinStore().transition("s1", T0, { state: "proposal", updatedAt: T0 + 1 }, { proposal: psbt() });
    expect(invoke.mock.calls.filter(([c, a]) => c === "store_write" && a?.ns === "payjoin-sessions")).toHaveLength(1);
  });

  it("the compare-and-set runs in the write queue: a queued write is seen before the compare", async () => {
    await m.payjoinStore().create(session());
    const s = session();
    // Another writer's change queued just before the transition
    void p.nativeStore.write("payjoin-sessions", [["lock:s1", JSON.stringify({ ...s.lock, updatedAt: T0 + 7 })]]);
    expect(await m.payjoinStore().transition("s1", T0, { state: "stopped" })).toEqual({ status: "conflict" });
  });

  it("returns a lock without progress as such", async () => {
    await m.payjoinStore().create(session());
    ns("payjoin-sessions").delete("progress:s1");
    const r = (await m.payjoinStore().open()).records[0]!;
    expect(r.lock.id).toBe("s1");
    expect(r.progress).toBeNull();
  });

  it("create, transition and remove reject with StoreUnavailable while the store is locked", async () => {
    p._resetStoreForTest();
    await expect(m.payjoinStore().create(session())).rejects.toBeInstanceOf(m.StoreUnavailable);
    await expect(m.payjoinStore().transition("s1", T0, {})).rejects.toBeInstanceOf(m.StoreUnavailable);
    await expect(m.payjoinStore().remove("s1")).rejects.toBeInstanceOf(m.StoreUnavailable);
    p._resetStoreForTest([]);
    invoke.mockImplementationOnce(async () => { throw "locked"; });
    await expect(m.payjoinStore().transition("s1", T0, {})).rejects.toBeInstanceOf(m.StoreUnavailable);
  });

  it("open throws StoreUnavailable while the store is locked, and on a store error", async () => {
    p._resetStoreForTest();
    await expect(m.payjoinStore().open()).rejects.toBeInstanceOf(m.StoreUnavailable);
    await expect(m.payjoinStore().isMailboxUsed("ab".repeat(32))).rejects.toBeInstanceOf(m.StoreUnavailable);
    p._resetStoreForTest([]);
    invoke.mockImplementationOnce(async () => { throw "locked"; });
    await expect(m.payjoinStore().open()).rejects.toBeInstanceOf(m.StoreUnavailable);
  });

  it("create sets the Payjoin-used flag in the encrypted store; wipe removes it", async () => {
    localStorage.clear();
    await m.payjoinStore().create(session());
    expect(p.storage.getItem(p.PAYJOIN_USED_KEY)).toBe("1");
    await p.nativeStore.write("flush", []);
    expect(ns("local").get(p.PAYJOIN_USED_KEY)).toBe("1");
    expect(localStorage.getItem(p.PAYJOIN_USED_KEY)).toBeNull();
    await p.wipeNativeData();
    expect(db.size).toBe(0);
    expect(p.storage.getItem(p.PAYJOIN_USED_KEY)).toBeNull();
  });

  it("storageIsPersistent is true", async () => {
    expect(await m.storageIsPersistent()).toBe(true);
  });

  it("wipeNativeData deletes the aie-payjoin IndexedDB", async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.open("aie-payjoin");
      req.onsuccess = () => { req.result.close(); resolve(); };
    });
    expect((await indexedDB.databases()).map((d) => d.name)).toContain("aie-payjoin");
    await p.wipeNativeData();
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain("aie-payjoin");
  });
});
