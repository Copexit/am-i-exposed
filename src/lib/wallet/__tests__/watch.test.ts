import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { scanChain } from "../scan";
import { lastUsedIndex, SNAPSHOT_VERSION, type WalletSnapshot } from "../saved-wallets";
import {
  ALERT_KINDS, WATCH_INTERVAL_MS, WATCH_JITTER_MS, WATCH_MIN_GAP_MS, alertText, nextDelay, notificationText, startWatchLoop,
  type AlertKind, type WatchEntry,
} from "../watch-store";
import { FakeChain, parsed, addr, ZPUB } from "./fake-chain";

// The saved scan lives in memory here (saved-wallets is covered by its own tests)
const saved = new Map<string, WalletSnapshot>();
vi.mock("../saved-wallets", async (orig) => {
  const real = await orig<typeof import("../saved-wallets")>();
  return {
    ...real,
    loadSnapshot: vi.fn(async (key: string) => saved.get(key) ?? null),
    saveSnapshot: vi.fn(async (key: string, _x: string, _b: string, s: WalletSnapshot) => { saved.set(key, s); return true; }),
  };
});
const { alertsFor, checkWallet } = await import("../watch");
const { walletKey } = await import("../saved-wallets");

const BACKEND = "https://mempool.space/api";
const EXT = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";

async function fullScan(chain: FakeChain): Promise<WalletAddressInfo[]> {
  const infos: WalletAddressInfo[] = [];
  for (const c of [0, 1] as const) infos.push(...(await scanChain(parsed, c, chain.client(), new AbortController().signal, true, 10, () => {})).infos);
  return infos;
}

async function watched(chain: FakeChain): Promise<WatchEntry> {
  const infos = await fullScan(chain);
  const now = Date.now();
  saved.set(walletKey(parsed, BACKEND), {
    v: SNAPSHOT_VERSION, scannedAt: now, fullScanAt: now, gapLimit: 10, tipHeight: chain.tip,
    scriptType: parsed.scriptType, lastUsed: lastUsedIndex(infos), infos, traces: [], labels: [],
  });
  return {
    id: "a".repeat(64), input: ZPUB, scriptType: parsed.scriptType, network: "mainnet",
    seen: [...new Set(infos.flatMap((i) => i.txs.map((t) => t.txid)))], checkedAt: now, alerts: [],
  };
}

const check = (chain: FakeChain, e: WatchEntry) =>
  checkWallet(e, { api: chain.client(), backend: BACKEND, local: true, getTipHeight: () => chain.getTipHeight() });

beforeEach(() => saved.clear());

describe("checkWallet (new activity since the last check)", () => {
  it("raises nothing when nothing changed, and nothing for old history", async () => {
    const chain = new FakeChain();
    chain.tx([{ address: addr(0, 0), value: 50_000 }]);
    chain.tx([{ address: addr(0, 0), value: 60_000 }]); // old reuse: not new activity
    const e = await watched(chain);
    const r = await check(chain, e);
    expect(r?.fresh).toEqual([]);
    expect(r?.entry.seen.sort()).toEqual([...e.seen].sort());
  });

  it("flags a new payment to a used address, once", async () => {
    const chain = new FakeChain();
    chain.tx([{ address: addr(0, 0), value: 50_000 }]);
    const e = await watched(chain);
    const pay = chain.tx([{ address: addr(0, 0), value: 70_000 }], [], false);
    const r = await check(chain, e);
    expect(r?.fresh.map((a) => [a.kind, a.txid])).toEqual([["reuse", pay.txid]]);
    expect(r?.entry.seen).toContain(pay.txid);
    expect(r?.entry.alerts).toHaveLength(1);
    // The refreshed scan was saved: the next check starts from it and raises nothing
    const again = await check(chain, r!.entry);
    expect(again?.fresh).toEqual([]);
    expect(again?.entry.alerts).toHaveLength(1);
  });

  it("flags dust received from outside, not a small change output", async () => {
    const chain = new FakeChain();
    const f = chain.tx([{ address: addr(0, 0), value: 100_000 }]);
    const e = await watched(chain);
    const dust = chain.tx([{ address: addr(0, 1), value: 600 }]);
    chain.tx([{ address: EXT, value: 99_000 }, { address: addr(1, 0), value: 500 }], [{ txid: f.txid, vout: 0 }]);
    const r = await check(chain, e);
    expect(r?.fresh.filter((a) => a.kind === "dust").map((a) => a.txid)).toEqual([dust.txid]);
  });

  it("flags a spend merging coins from different clusters", async () => {
    const chain = new FakeChain();
    const a = chain.tx([{ address: addr(0, 0), value: 100_000 }]);
    const b = chain.tx([{ address: addr(0, 1), value: 100_000 }]);
    const e = await watched(chain);
    const merge = chain.tx([{ address: EXT, value: 150_000 }, { address: addr(1, 0), value: 49_000 }], [{ txid: a.txid, vout: 0 }, { txid: b.txid, vout: 0 }]);
    const r = await check(chain, e);
    expect(r?.fresh.map((x) => [x.kind, x.txid])).toEqual([["merge", merge.txid]]);
  });

  it("returns null without a saved scan on this backend", async () => {
    const chain = new FakeChain();
    chain.tx([{ address: addr(0, 0), value: 50_000 }]);
    const e = await watched(chain);
    saved.clear();
    expect(await check(chain, e)).toBeNull();
  });
});

describe("alertsFor", () => {
  it("flags a spend of CoinJoin change (toxic change)", async () => {
    const chain = new FakeChain();
    const f = chain.tx([{ address: addr(0, 0), value: 1_000_000 }]);
    // A CoinJoin: the wallet's coin and outside coins in, equal outputs (one back to the wallet) and the wallet's change
    const cj = chain.tx([
      { address: addr(0, 1), value: 200_000 },
      ...[1, 2, 3, 4].map((k) => ({ address: `bc1qpeerout${k}`, value: 200_000 })),
      { address: addr(1, 0), value: 790_000 },
    ], [{ txid: f.txid, vout: 0 }]);
    cj.vin.push(...[1, 2, 3, 4].map((k) => ({ ...cj.vin[0]!, txid: String(k).repeat(64), vout: 0, prevout: { ...cj.vin[0]!.prevout!, scriptpubkey_address: `bc1qpeerin${k}`, value: 210_000 } })));
    const spend = chain.tx([{ address: EXT, value: 780_000 }], [{ txid: cj.txid, vout: 5 }]);
    const infos = await fullScan(chain);
    expect(alertsFor(infos, [spend.txid]).map((a) => a.kind)).toContain("toxic");
    expect(alertsFor(infos, [])).toEqual([]);
  });
});

describe("notification text", () => {
  const t = (_k: string, o: { defaultValue: string }) => o.defaultValue;
  const combos: AlertKind[][] = [[], ...ALERT_KINDS.map((k) => [k]), [...ALERT_KINDS], ["reuse", "reuse"], ["dust", "merge"]];
  const leaks = [/[0-9a-f]{16,}/i, /\b(bc1|tb1|bcrt1)[a-z0-9]{6,}/i, /\b[13mn2][a-km-zA-HJ-NP-Z1-9]{25,}/, /\d/, /sats?\b|btc/i];

  it("never carries an amount, address, txid or number", () => {
    for (const kinds of combos) {
      const { title, body } = notificationText(kinds, t);
      for (const re of leaks) {
        expect(title).not.toMatch(re);
        expect(body).not.toMatch(re);
      }
    }
  });

  it("names the kind when alone, a generic line for several", () => {
    expect(notificationText(["reuse", "reuse"], t).body).toBe(alertText("reuse", t));
    expect(notificationText(["dust", "merge"], t).body).toBe("A saved wallet has new privacy alerts");
  });

  it("has no interpolation in any locale, so nothing can be inserted", () => {
    for (const lang of ["en", "es", "pt", "de", "fr", "pl"]) {
      const d = JSON.parse(readFileSync(join(process.cwd(), "public/locales", lang, "common.json"), "utf8")) as Record<string, string>;
      const keys = ["native.watch.notifyTitle", ...ALERT_KINDS.map((k) => `native.watch.kind.${k}`), "native.watch.kind.several"];
      for (const k of keys) {
        expect(d[k], `${lang} ${k}`).toBeTruthy();
        expect(d[k]).not.toMatch(/\{\{|\d/);
      }
    }
  });
});

describe("scheduling", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits the interval plus or minus the jitter", () => {
    expect(nextDelay(() => 0)).toBe(WATCH_INTERVAL_MS - WATCH_JITTER_MS);
    expect(nextDelay(() => 0.5)).toBe(WATCH_INTERVAL_MS);
    expect(nextDelay(() => 1)).toBe(WATCH_INTERVAL_MS + WATCH_JITTER_MS);
  });

  it("polls on the interval, on poke at most once per minimum gap, never twice at once", async () => {
    let now = 0;
    let running = 0;
    let max = 0;
    const run = vi.fn(async () => {
      max = Math.max(max, ++running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
    });
    const loop = startWatchLoop(run, { now: () => now, rand: () => 0.5 });
    loop.poke();
    loop.poke();
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
    now = WATCH_MIN_GAP_MS - 1;
    loop.poke();
    expect(run).toHaveBeenCalledTimes(1);
    now = WATCH_MIN_GAP_MS;
    loop.poke();
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS + 20);
    expect(run).toHaveBeenCalledTimes(3);
    expect(max).toBe(1);
    loop.stop();
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS * 3);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("keeps polling after a failed run", async () => {
    const run = vi.fn(async () => { throw new Error("down"); });
    const loop = startWatchLoop(run, { rand: () => 0.5 });
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS * 2 + 10);
    expect(run).toHaveBeenCalledTimes(2);
    loop.stop();
  });
});
