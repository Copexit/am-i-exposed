// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PayjoinLock, PayjoinProgress } from "../store";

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

type StoreModule = typeof import("../store");
type Platform = typeof import("@/lib/platform");

/** The behaviour both backends share. */
function shared(get: () => StoreModule) {
  const store = () => get().payjoinStore();

  it("round trips create and open", async () => {
    const s = session();
    await store().create(s);
    expect(await store().open()).toEqual([s]);
    expect(await store().isMailboxUsed(s.lock.mailboxHash)).toBe(true);
    expect(await store().isMailboxUsed("ff".repeat(32))).toBe(false);
  });

  it("opens empty as [] when nothing is stored", async () => {
    expect(await store().open()).toEqual([]);
  });

  it("refuses a used mailbox atomically: nothing of the second session is written", async () => {
    await store().create(session("s1"));
    await expect(store().create(session("s2"))).rejects.toThrow("mailbox-used");
    expect((await store().open()).map((r) => r.lock.id)).toEqual(["s1"]);
  });

  it("transition: compare-and-set on updatedAt, lock and progress in one write", async () => {
    const s = session();
    await store().create(s);
    expect(await store().transition("s1", T0, { state: "proposal", updatedAt: T0 + 5 }, { proposal: "cHNidP8", events: ["start-1", "start-2", "p"] })).toBe("ok");
    const r = (await store().open())[0]!;
    expect(r.lock.state).toBe("proposal");
    expect(r.lock.updatedAt).toBe(T0 + 5);
    expect(r.progress?.proposal).toBe("cHNidP8");
    expect(r.progress?.events).toHaveLength(3);
  });

  it("transition with a stale updatedAt returns conflict and changes nothing", async () => {
    await store().create(session());
    expect(await store().transition("s1", T0, { state: "proposal", updatedAt: T0 + 5 })).toBe("ok");
    const before = await store().open();
    expect(await store().transition("s1", T0, { state: "stopped" }, { events: ["x"] })).toBe("conflict");
    expect(await store().open()).toEqual(before);
  });

  it("transition picks a newer updatedAt when the patch has none, and never an older one", async () => {
    await store().create(session());
    expect(await store().transition("s1", T0, { state: "signed" })).toBe("ok");
    const r = (await store().open())[0]!;
    expect(r.lock.updatedAt).toBeGreaterThan(T0);
    await expect(store().transition("s1", r.lock.updatedAt, { updatedAt: r.lock.updatedAt })).rejects.toThrow();
    expect(await store().transition("missing", T0, { state: "signed" })).toBe("conflict");
  });

  it("two concurrent transitions from the same updatedAt: exactly one wins", async () => {
    await store().create(session());
    const results = await Promise.all([
      store().transition("s1", T0, { state: "proposal", updatedAt: T0 + 1 }),
      store().transition("s1", T0, { state: "stopped", updatedAt: T0 + 2 }),
    ]);
    expect(results.sort()).toEqual(["conflict", "ok"]);
  });

  it("remove is refused until the outcome was seen; the mailbox mark survives it", async () => {
    const s = session();
    await store().create(s);
    await expect(store().remove("s1")).rejects.toThrow("not-seen");
    expect(await store().open()).toHaveLength(1);
    expect(await store().transition("s1", T0, { state: "paid-payjoin", seenAt: T0 + 9, updatedAt: T0 + 9 })).toBe("ok");
    await store().remove("s1");
    expect(await store().open()).toEqual([]);
    expect(await store().isMailboxUsed(s.lock.mailboxHash)).toBe(true);
  });

  it("refuses a record carrying an xpub or a derivation path, and a stored record has neither", async () => {
    const s = session();
    await expect(store().create({ ...s, lock: { ...s.lock, recipient: { ...s.lock.recipient, label: XPUB } } })).rejects.toThrow();
    await expect(store().create({ ...s, progress: { ...s.progress, events: ["m/84'/1'/0'/0/3"] } })).rejects.toThrow();
    await expect(store().transition("s1", T0, { originalTx: XPUB })).resolves.toBe("conflict");
    await store().create(s);
    await expect(store().transition("s1", T0, { originalTx: XPUB })).rejects.toThrow();
    const json = JSON.stringify(await store().open());
    expect(json).not.toContain(XPUB);
    expect(json).not.toMatch(/m\/\d/);
    expect(json).not.toMatch(/[xyztuv]pub/i);
  });

  it("records survive the cache clear", async () => {
    await store().create(session());
    const { idbClear } = await import("@/lib/api/idb-cache");
    const { clearSavedWallets } = await import("@/lib/wallet/saved-wallets");
    await Promise.all([idbClear(), clearSavedWallets()]);
    expect(await store().open()).toHaveLength(1);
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

  shared(() => m);

  it("create is all-or-nothing: a failing put inside the transaction leaves no lock, progress or mailbox mark", async () => {
    const s = session();
    // A function cannot be cloned into IndexedDB: the progress put throws inside the transaction
    const bad = { ...s, progress: { ...s.progress, relay: (() => 1) as unknown as string } };
    await expect(m.payjoinStore().create(bad)).rejects.toThrow();
    expect(await m.payjoinStore().open()).toEqual([]);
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
    const r = (await m.payjoinStore().open())[0]!;
    expect(r.lock.id).toBe("s1");
    expect(r.progress).toBeNull();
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

  shared(() => m);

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
    expect(await m.payjoinStore().open()).toEqual([]);
  });

  it("each transition is one store_write call", async () => {
    await m.payjoinStore().create(session());
    invoke.mockClear();
    await m.payjoinStore().transition("s1", T0, { state: "proposal", updatedAt: T0 + 1 }, { proposal: "x" });
    expect(invoke.mock.calls.filter(([c]) => c === "store_write")).toHaveLength(1);
  });

  it("the compare-and-set runs in the write queue: a queued write is seen before the compare", async () => {
    await m.payjoinStore().create(session());
    const s = session();
    // Another writer's change queued just before the transition
    void p.nativeStore.write("payjoin-sessions", [["lock:s1", JSON.stringify({ ...s.lock, updatedAt: T0 + 7 })]]);
    expect(await m.payjoinStore().transition("s1", T0, { state: "stopped" })).toBe("conflict");
  });

  it("returns a lock without progress as such", async () => {
    await m.payjoinStore().create(session());
    ns("payjoin-sessions").delete("progress:s1");
    const r = (await m.payjoinStore().open())[0]!;
    expect(r.lock.id).toBe("s1");
    expect(r.progress).toBeNull();
  });

  it("open throws StoreUnavailable while the store is locked, and on a store error", async () => {
    p._resetStoreForTest();
    await expect(m.payjoinStore().open()).rejects.toBeInstanceOf(m.StoreUnavailable);
    await expect(m.payjoinStore().isMailboxUsed("ab".repeat(32))).rejects.toBeInstanceOf(m.StoreUnavailable);
    p._resetStoreForTest([]);
    invoke.mockImplementationOnce(async () => { throw "locked"; });
    await expect(m.payjoinStore().open()).rejects.toBeInstanceOf(m.StoreUnavailable);
  });

  it("open throws StoreUnavailable on an unreadable record instead of dropping it", async () => {
    ns("payjoin-sessions").set("lock:s1", "{not json");
    await expect(m.payjoinStore().open()).rejects.toBeInstanceOf(m.StoreUnavailable);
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
