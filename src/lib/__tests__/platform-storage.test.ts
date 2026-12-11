// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

/** In-memory stand-in for src-tauri/src/store.rs: ns -> (key -> value), insertion order = write order. */
const db = new Map<string, Map<string, string>>();
const ns = (n: string) => db.get(n) ?? db.set(n, new Map()).get(n)!;
let delay = 0;

type Args = { ns: string; k?: string; entries?: [string, string | null][]; max?: number; key?: string; passphrase?: string };
const invoke = vi.fn(async (cmd: string, a: Args = { ns: "" }): Promise<unknown> => {
  // Later calls answer sooner: writes must still land in call order
  if (cmd === "store_write") await new Promise((r) => setTimeout(r, (delay = Math.max(0, 20 - delay))));
  switch (cmd) {
    case "store_open":
      return a.passphrase === "bad" ? Promise.reject("wrong-key") : "keyring";
    case "store_get":
      return ns(a.ns).get(a.k ?? "") ?? null;
    case "store_get_all":
      return [...ns(a.ns)];
    case "store_write":
      for (const [k, v] of a.entries ?? []) {
        ns(a.ns).delete(k);
        if (v !== null) ns(a.ns).set(k, v);
      }
      return null;
    case "store_clear":
      ns(a.ns).clear();
      return null;
    case "store_count":
      return ns(a.ns).size;
    case "store_wipe":
      db.clear();
      return null;
    case "tor_wipe":
      return null;
    default:
      throw new Error(`unexpected ${cmd}`);
  }
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

type Platform = typeof import("../platform");
let p: Platform;

describe("platform storage (native, Tauri invoke mocked)", () => {
  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    p = await import("../platform");
  });

  beforeEach(async () => {
    // Writes left queued by the previous test land first
    await p.nativeStore.write("flush", []);
    db.clear();
    localStorage.clear();
    p._resetStoreForTest();
  });

  it("opens the store and serves user-data keys from it, settings from localStorage", async () => {
    ns("local").set("bookmarks", "[1]");
    localStorage.setItem("bookmarks", "[\"stale\"]");
    expect(await p.openStore()).toBe("keyring");
    expect(p.storage.getItem("bookmarks")).toBe("[1]");
    p.storage.setItem("ami-theme", "light");
    expect(localStorage.getItem("ami-theme")).toBe("light");
    expect(ns("local").has("ami-theme")).toBe(false);
  });

  it("reports store errors as codes", async () => {
    await expect(p.openStore({ passphrase: "bad" })).rejects.toThrow("wrong-key");
  });

  it("refuses user-data writes while locked and never falls back to localStorage", () => {
    expect(() => p.storage.setItem("recent-scans", "[]")).toThrow();
    expect(p.storage.getItem("recent-scans")).toBeNull();
    expect(localStorage.getItem("recent-scans")).toBeNull();
  });

  it("writes through to the store in call order", async () => {
    await p.openStore();
    p.storage.setItem("ami-saved-graphs", "a");
    p.storage.setItem("ami-saved-graphs", "b");
    p.storage.removeItem("bookmarks");
    p.storage.setItem("bookmarks", "c");
    expect(p.storage.getItem("ami-saved-graphs")).toBe("b");
    await p.nativeStore.write("meta", []);
    expect(ns("local").get("ami-saved-graphs")).toBe("b");
    expect(ns("local").get("bookmarks")).toBe("c");
    expect(localStorage.length).toBe(0);
  });

  it("routes the response cache and saved wallets to the store", async () => {
    await p.openStore();
    const cache = await import("../api/idb-cache");
    await cache.idbPut("tx:1", { a: 1 }, 60_000);
    expect(await cache.idbGet("tx:1")).toEqual({ a: 1 });
    expect(await cache.idbCount()).toBe(1);
    await cache.idbPut("tx:old", 1, -1);
    expect(await cache.idbGet("tx:old")).toBeUndefined();
    await cache.idbClear();
    expect(await cache.idbCount()).toBe(0);

    const sw = await import("../wallet/saved-wallets");
    expect(await sw.importSavedWallets([{ meta: { key: "a".repeat(64), scriptType: "p2wpkh", backend: "x", scannedAt: 1, size: 2 }, json: "{}" }])).toEqual({ written: 1, skipped: 0 });
    expect((await sw.listSavedWallets()).map((m) => m.key)).toEqual(["a".repeat(64)]);
    expect(ns("wallet-data").get("a".repeat(64))).toBe("{}");
    await sw.forgetWallet("a".repeat(64));
    expect(await sw.listSavedWallets()).toEqual([]);
  });

  it("migrates localStorage and IndexedDB once, then clears them", async () => {
    localStorage.setItem("bookmarks", "[\"b\"]");
    localStorage.setItem("ami-theme", "dark");
    await new Promise<void>((resolve) => {
      const req = indexedDB.open("aie-wallets", 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("meta", { keyPath: "key" }).put({ key: "w1", scannedAt: 5 });
        req.result.createObjectStore("data", { keyPath: "key" }).put({ key: "w1", json: "{\"v\":1}" });
      };
      req.onsuccess = () => { req.result.close(); resolve(); };
    });
    await p.openStore();
    const { migrateToStore } = await import("../store-migration");
    await migrateToStore();
    expect(p.storage.getItem("bookmarks")).toBe("[\"b\"]");
    expect(ns("local").get("bookmarks")).toBe("[\"b\"]");
    expect(JSON.parse(ns("wallet-meta").get("w1") ?? "")).toEqual({ key: "w1", scannedAt: 5 });
    expect(ns("wallet-data").get("w1")).toBe("{\"v\":1}");
    expect(localStorage.getItem("bookmarks")).toBeNull();
    expect(localStorage.getItem("ami-theme")).toBe("dark");
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain("aie-wallets");
    // Second run: nothing copied again
    localStorage.setItem("bookmarks", "[\"new web\"]");
    await migrateToStore();
    expect(ns("local").get("bookmarks")).toBe("[\"b\"]");
  });

  it("wipe deletes the store and the webview storage", async () => {
    await p.openStore();
    p.storage.setItem("bookmarks", "x");
    localStorage.setItem("ami-theme", "dark");
    await p.wipeNativeData();
    expect(db.size).toBe(0);
    expect(invoke).toHaveBeenCalledWith("tor_wipe", undefined);
    expect(localStorage.length).toBe(0);
    expect(p.storage.getItem("bookmarks")).toBeNull();
  });
});
