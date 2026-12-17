import { describe, it, expect } from "vitest";
import { seeded } from "./seeded";
import { drawHeights, feeFor, feeRates, groupCoins, planMigration, spaceSiblings, BLOCKS_PER_DAY, type MigrationCoin, type MigrationRow } from "../plan";


const txid = (n: number) => n.toString(16).padStart(64, "0");
const coin = (t: number, vout: number, address: string, value = 100_000, confirmed = true): MigrationCoin =>
  ({ txid: txid(t), vout, value, address, chain: 0, index: vout, confirmed });
const DEST = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

describe("groupCoins", () => {
  it("keeps coins on one address together, nothing else", () => {
    const a1 = coin(1, 0, "A"), a2 = coin(2, 1, "A"), b1 = coin(3, 0, "B");
    expect(groupCoins([a1, b1, a2])).toEqual([[a1, a2], [b1]]);
  });
});

describe("drawHeights", () => {
  it("n distinct sorted heights inside (from, to]", () => {
    const h = drawHeights(50, 1000, 1000 + 30 * BLOCKS_PER_DAY, seeded());
    expect(h).toHaveLength(50);
    expect([...h].sort((a, b) => a - b)).toEqual(h);
    expect(new Set(h).size).toBe(50);
    for (const x of h) { expect(x).toBeGreaterThan(1000); expect(x).toBeLessThanOrEqual(1000 + 30 * BLOCKS_PER_DAY); }
  });

  it("stays distinct and inside a window barely larger than n", () => {
    const h = drawHeights(10, 0, 10, () => 9);
    expect(h).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

describe("planMigration", () => {
  it("skips unconfirmed and dust coins; rows are planned, in the window, without an index", () => {
    const coins = [coin(1, 0, "tb1qa"), coin(2, 0, "tb1qb", 50_000, false), coin(3, 0, "tb1qc", 400), coin(4, 0, "tb1qd")];
    const { rows, skipped } = planMigration({ coins, tip: 1000, windowDays: 30, topRate: 5, sampleDest: DEST, random: seeded() });
    expect(skipped).toEqual([{ coin: coins[1], reason: "unconfirmed" }, { coin: coins[2], reason: "dust" }]);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.status).toBe("planned");
      expect(r.height).toBeGreaterThan(1000);
      expect(r.height).toBeLessThanOrEqual(1000 + 30 * 144);
      expect(r.destIndex).toBeUndefined();
      expect(r.id).toBe(`${r.coins[0]!.txid}:${r.coins[0]!.vout}`);
    }
  });
});

describe("planMigration exclusions", () => {
  it("coins in a Payjoin payment and frozen coins are left out with their reason", () => {
    const locked = { ...coin(1, 0, "tb1qa"), locked: true }, frozen = { ...coin(2, 0, "tb1qb"), frozen: true }, ok = coin(3, 0, "tb1qc");
    const { rows, skipped } = planMigration({ coins: [locked, frozen, ok], tip: 1000, windowDays: 7, topRate: 2, sampleDest: DEST, random: seeded() });
    expect(skipped).toEqual([{ coin: locked, reason: "locked" }, { coin: frozen, reason: "frozen" }]);
    expect(rows.map(r => r.id)).toEqual([`${txid(3)}:0`]);
  });
});

describe("spaceSiblings", () => {
  const rowsOf = (txids: number[], heights: number[]): MigrationRow[] =>
    txids.map((t, i) => ({ id: `${i}`, coins: [coin(t, i, `addr${i}`)], height: heights[i]!, status: "planned" }));

  it("no two siblings adjacent or within 144 blocks", () => {
    // Rows 0, 1 and 2 share a txid and sit next to each other
    const heights = [1010, 1020, 1030, 1500, 2000, 2600, 3100, 3700, 4300, 5000];
    const out = spaceSiblings(rowsOf([7, 7, 7, 1, 2, 3, 4, 5, 6, 8], heights));
    expect(out.map(r => r.height).sort((a, b) => a - b)).toEqual(heights);
    const ordered = [...out].sort((a, b) => a.height - b.height);
    const sib = ordered.map(r => r.coins[0]!.txid === txid(7));
    for (let i = 0; i + 1 < ordered.length; i++) expect(sib[i] && sib[i + 1]).toBe(false);
    const sibHeights = ordered.filter((_, i) => sib[i]).map(r => r.height);
    for (let i = 0; i + 1 < sibHeights.length; i++) expect(sibHeights[i + 1]! - sibHeights[i]!).toBeGreaterThanOrEqual(144);
  });

  it("only siblings: returns every row inside the window, no throw", () => {
    const out = spaceSiblings(rowsOf([7, 7, 7], [1100, 1500, 2000]));
    expect(out).toHaveLength(3);
    for (const r of out) { expect(r.height).toBeGreaterThan(1000); expect(r.height).toBeLessThanOrEqual(1000 + 7 * 144); }
  });
});

describe("feeRates", () => {
  it("widens a flat band, all distinct, none an integer", () => {
    const r = feeRates(20, { lo: 2, hi: 2 }, seeded());
    expect(r).toHaveLength(20);
    expect(new Set(r).size).toBe(20);
    for (const x of r) {
      expect(Number.isInteger(x)).toBe(false);
      expect(x).toBeGreaterThanOrEqual(1.5);
      expect(x).toBeLessThanOrEqual(2.5);
      expect(Math.round(x * 100)).toBeCloseTo(x * 100, 6);
    }
  });

  it("never below 1 sat/vB", () => {
    for (const x of feeRates(30, { lo: 1, hi: 1 }, seeded(3))) expect(x).toBeGreaterThan(1);
  });

  it("more rows than two-decimal rates fit: the band grows", () => {
    const r = feeRates(150, { lo: 3, hi: 3.5 }, seeded());
    expect(new Set(r).size).toBe(150);
  });
});

describe("feeFor", () => {
  it("rounds up, and never pays an integer rate", () => {
    expect(feeFor(2.37, 110)).toBe(261);
    expect(feeFor(2, 110)).toBe(221);
    expect(feeFor(1.1, 100)).toBe(110);
  });
});

describe("planMigration at scale", () => {
  it("500 coins (50 transactions of 10 outputs) in well under a second, siblings spaced", () => {
    const coins = Array.from({ length: 500 }, (_, i) => coin(Math.floor(i / 10) + 1, i % 10, `tb1qaddr${i}`));
    const t0 = performance.now();
    const { rows } = planMigration({ coins, tip: 1000, windowDays: 30, topRate: 2, sampleDest: DEST, random: seeded(7) });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(rows).toHaveLength(500);
    const ordered = [...rows].sort((a, b) => a.height - b.height);
    const last = new Map<string, { at: number; height: number }>();
    ordered.forEach((r, at) => {
      const t = r.coins[0]!.txid;
      const prev = last.get(t);
      if (prev) { expect(at - prev.at).toBeGreaterThan(1); expect(r.height - prev.height).toBeGreaterThanOrEqual(144); }
      last.set(t, { at, height: r.height });
    });
  });
});
