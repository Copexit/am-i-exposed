import { describe, it, expect } from "vitest";
import { changeAddress } from "@/lib/wallet/psbt-builder";
import type { MigrationCoin, MigrationRow } from "../plan";
import { assignWave, dueRow, markDead, markMissed, migrationLabels, setStatus, totals, waveRows } from "../wave";
import { DEST, plan } from "./fixtures";
import { seeded } from "./seeded";

const txid = (n: number) => n.toString(16).padStart(64, "0");
const coin = (n: number, value = 100_000): MigrationCoin => ({ txid: txid(n), vout: 0, value, address: `tb1qsource${n}`, chain: 0, index: n, confirmed: true });
const row = (n: number, height: number, extra: Partial<MigrationRow> = {}): MigrationRow => ({ id: `${txid(n)}:0`, coins: [coin(n)], height, status: "planned", ...extra });

describe("waveRows", () => {
  it("planned rows due within the wave, by height", () => {
    const p = plan([row(1, 3017), row(2, 2000), row(3, 1500), row(4, 3016), row(5, 1200, { status: "signed" })]);
    expect(waveRows(p, 1000).map(r => r.height)).toEqual([1500, 2000, 3016]);
  });
});

describe("assignWave", () => {
  it("indexes from firstIndex in height order, distinct non-integer rates, nextIndex past the last", () => {
    const p = plan([row(1, 2000), row(2, 1500), row(3, 1800), row(4, 5000)]);
    const out = assignWave(p, 1000, 5, { lo: 2, hi: 4 }, DEST, seeded());
    const byHeight = [...out.rows].sort((x, y) => x.height - y.height);
    expect(byHeight.map(r => r.destIndex)).toEqual([5, 6, 7, undefined]);
    for (const r of byHeight.slice(0, 3)) {
      expect(r.destAddress).toBe(changeAddress(DEST, r.destIndex!));
      const rate = r.fee! / 110;
      expect(Number.isInteger(rate)).toBe(false);
    }
    expect(new Set(byHeight.slice(0, 3).map(r => r.fee)).size).toBe(3);
    expect(out.nextIndex).toBe(8);
    expect(byHeight[3]!.fee).toBeUndefined();
  });

  it("rows already assigned keep their index and fee (a reload mid-wave)", () => {
    const p = plan([row(1, 1500, { destIndex: 8, destAddress: changeAddress(DEST, 8), fee: 333 }), row(2, 1600)], { nextIndex: 9 });
    const out = assignWave(p, 1000, 9, { lo: 2, hi: 4 }, DEST, seeded());
    expect(out.rows[0]).toMatchObject({ destIndex: 8, fee: 333 });
    expect(out.rows[1]!.destIndex).toBe(9);
    expect(out.nextIndex).toBe(10);
  });
});

describe("dueRow", () => {
  const p = plan([row(1, 1500, { status: "signed", signedHex: "00" })]);
  it("from the row's height to six blocks after", () => {
    expect(dueRow(p, 1499)).toBeNull();
    expect(dueRow(p, 1500)?.height).toBe(1500);
    expect(dueRow(p, 1506)?.height).toBe(1500);
    expect(dueRow(p, 1507)).toBeNull();
  });
});

describe("markMissed", () => {
  it("a row past its grace goes back to planned at a later height, without fee or signature, keeping its index", () => {
    const p = plan([
      row(1, 1500, { status: "signed", signedHex: "00", txid: "ab", fee: 300, destIndex: 3, destAddress: "x" }),
      row(2, 1400, { status: "sent", signedHex: "11", txid: "cd" }),
    ]);
    const out = markMissed(p, 1507, seeded());
    const r = out.rows[0]!;
    expect(r.status).toBe("planned");
    expect(r.signedHex).toBeUndefined();
    expect(r.fee).toBeUndefined();
    expect(r.destIndex).toBe(3);
    expect(r.destAddress).toBe("x");
    expect(r.height).toBeGreaterThan(1507);
    expect(r.height).toBeLessThanOrEqual(out.endHeight);
    expect(out.rows[1]).toEqual(p.rows[1]);
  });

  it("past the window's end: the end moves out by a wave", () => {
    const out = markMissed(plan([row(1, 5300)], { endHeight: 5320 }), 5310, seeded());
    expect(out.endHeight).toBe(5310 + 2016);
    expect(out.rows[0]!.height).toBeGreaterThan(5310);
  });

  it("nothing missed: the same plan", () => {
    const p = plan([row(1, 1500)]);
    expect(markMissed(p, 1500)).toBe(p);
  });
});

describe("totals, setStatus and labels", () => {
  it("counts live rows", () => {
    const p = plan([row(1, 1500, { fee: 300 }), row(2, 1600, { status: "dead" }), row(3, 1700)]);
    expect(totals(p)).toEqual({ count: 2, sats: 200_000, fees: 300, endHeight: 1700 });
  });

  it("patches one row", () => {
    const p = setStatus(plan([row(1, 1500), row(2, 1600)]), `${txid(2)}:0`, { status: "signed", signedHex: "aa" });
    expect(p.rows[1]).toMatchObject({ status: "signed", signedHex: "aa" });
    expect(p.rows[0]!.status).toBe("planned");
  });

  it("labels only what was sent or confirmed", () => {
    const p = plan([
      row(1, 1500, { status: "sent", txid: "t1" }),
      { ...row(2, 1600, { status: "confirmed", txid: "t2" }), coins: [coin(2), { ...coin(9), vout: 3 }] },
      row(3, 1700, { status: "signed", txid: "t3" }),
    ]);
    expect(migrationLabels(p)).toEqual([
      { type: "output", ref: "t1:0", label: `migrated from ${txid(1)}:0` },
      { type: "output", ref: "t2:0", label: `migrated from ${txid(2)}:0, ${txid(9)}:3` },
    ]);
  });
});

describe("abandoned indexes (gap limit)", () => {
  it("a dead row frees its index; the next wave hands free indexes out first", () => {
    let p = plan([row(1, 1500, { status: "signed", signedHex: "00", destIndex: 4, destAddress: "x", fee: 300 }), row(2, 1600), row(3, 1700)], { nextIndex: 5 });
    p = markDead(p, `${txid(1)}:0`);
    expect(p.rows[0]).toMatchObject({ status: "dead" });
    expect(p.rows[0]!.signedHex).toBeUndefined();
    expect(p.rows[0]!.destIndex).toBeUndefined();
    expect(p.freeIndexes).toEqual([4]);
    const out = assignWave(p, 1000, 5, { lo: 2, hi: 3 }, DEST, seeded(), p.freeIndexes);
    expect(out.rows.slice(1).map(r => r.destIndex)).toEqual([4, 5]);
    expect(out.freeIndexes).toEqual([]);
    expect(out.nextIndex).toBe(6);
  });

  it("a rescheduled row gets a new fee on its kept index", () => {
    const p = plan([row(1, 1500, { destIndex: 2, destAddress: changeAddress(DEST, 2) })], { nextIndex: 3 });
    const out = assignWave(p, 1000, 3, { lo: 2, hi: 3 }, DEST, seeded());
    expect(out.rows[0]).toMatchObject({ destIndex: 2 });
    expect(out.rows[0]!.fee).toBeGreaterThan(0);
    expect(out.nextIndex).toBe(3);
  });
});
