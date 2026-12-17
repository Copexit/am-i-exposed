import { describe, it, expect, vi } from "vitest";
import type { BroadcastOutcome } from "@/lib/api/broadcast";
import type { MigrationRow } from "@/lib/wallet/migration/plan";
import { plan } from "@/lib/wallet/migration/__tests__/fixtures";
import { seeded } from "@/lib/wallet/migration/__tests__/seeded";
import { rebase, tick } from "../useMigrationBroadcaster";

const txid = (n: number) => n.toString(16).padStart(64, "0");
const row = (n: number, height: number, extra: Partial<MigrationRow> = {}): MigrationRow => ({
  id: `${txid(n)}:0`, coins: [{ txid: txid(n), vout: 0, value: 50_000, address: `tb1qaddr${n}`, chain: 0, index: n, confirmed: true }],
  height, status: "signed", signedHex: `hex${n}`, txid: `tx${n}`, fee: 200, destIndex: n, destAddress: `tb1qdest${n}`, ...extra,
});

/** Every source coin still unspent unless listed in `gone` */
function deps(tip: number, o: { gone?: number[]; status?: Record<string, "confirmed" | "mempool" | "not-found" | "error">; outcome?: BroadcastOutcome } = {}) {
  return {
    tip: vi.fn(async () => tip),
    utxos: vi.fn(async (address: string) => {
      const n = parseInt(address.replace("tb1qaddr", ""), 10);
      return o.gone?.includes(n) ? [] : [{ txid: txid(n), vout: 0 }];
    }),
    txStatus: vi.fn(async (id: string) => o.status?.[id] ?? "not-found"),
    broadcast: vi.fn(async (_hex: string, id: string): Promise<BroadcastOutcome> => o.outcome ?? { kind: "sent", txid: id, mismatch: false }),
  };
}

describe("tick", () => {
  it("the tip jumped past two due rows: one broadcast, the earlier", async () => {
    const d = deps(1503);
    const out = await tick(plan([row(1, 1502), row(2, 1500)]), d, seeded());
    expect(d.broadcast).toHaveBeenCalledTimes(1);
    expect(d.broadcast).toHaveBeenCalledWith("hex2", "tx2");
    expect(out.rows.map(r => r.status)).toEqual(["signed", "sent"]);
  });

  it("past height + 6: not broadcast, planned again at a later height", async () => {
    const d = deps(1507);
    const out = await tick(plan([row(1, 1500)]), d, seeded());
    expect(d.broadcast).not.toHaveBeenCalled();
    expect(out.rows[0]).toMatchObject({ status: "planned" });
    expect(out.rows[0]!.signedHex).toBeUndefined();
    expect(out.rows[0]!.height).toBeGreaterThan(1507);
  });

  it("source coin spent elsewhere: dead, signature dropped, never broadcast", async () => {
    const d = deps(1500, { gone: [1] });
    const out = await tick(plan([row(1, 1500)]), d, seeded());
    expect(d.broadcast).not.toHaveBeenCalled();
    expect(out.rows[0]!.status).toBe("dead");
    expect(out.rows[0]!.signedHex).toBeUndefined();
  });

  it("source coin spent by this row's own transaction (sent by hand): sent, not dead", async () => {
    const out = await tick(plan([row(1, 1600)]), deps(1500, { gone: [1], status: { tx1: "mempool" } }), seeded());
    expect(out.rows[0]!.status).toBe("sent");
  });

  it("pool mode never broadcasts", async () => {
    const d = deps(1500);
    await tick(plan([row(1, 1500)], { mode: "pool" }), d, seeded());
    expect(d.broadcast).not.toHaveBeenCalled();
  });

  it("rejected for missing inputs: dead", async () => {
    const out = await tick(plan([row(1, 1500)]), deps(1500, { outcome: { kind: "rejected", code: -25, message: "x", reason: "inputs-missing-or-spent" } }), seeded());
    expect(out.rows[0]).toMatchObject({ status: "dead", signedHex: undefined });
  });

  it("other failures: unchanged, retried next tick", async () => {
    const p = plan([row(1, 1500)]);
    expect(await tick(p, deps(1500, { outcome: { kind: "unknown" } }), seeded())).toBe(p);
  });

  it("sent rows become confirmed", async () => {
    const out = await tick(plan([row(1, 1400, { status: "sent" })]), deps(1500, { status: { tx1: "confirmed" } }), seeded());
    expect(out.rows[0]!.status).toBe("confirmed");
  });

  it("no tip: unchanged", async () => {
    const p = plan([row(1, 1500)]);
    const d = { ...deps(1500), tip: async () => null };
    expect(await tick(p, d, seeded())).toBe(p);
  });
});

describe("rebase", () => {
  it("keeps rows changed meanwhile (a row signed while the tick ran)", () => {
    const start = plan([row(1, 1500), row(2, 1600, { status: "planned", signedHex: undefined })]);
    const out = { ...start, rows: [{ ...start.rows[0]!, status: "sent" as const }, start.rows[1]!] };
    const latest = { ...start, rows: [start.rows[0]!, { ...start.rows[1]!, status: "signed" as const, signedHex: "new" }] };
    expect(rebase(start, out, latest)!.rows.map(r => r.status)).toEqual(["sent", "signed"]);
  });

  it("a plan ended meanwhile stays ended", () => {
    const start = plan([row(1, 1500)]);
    expect(rebase(start, start, null)).toBeNull();
  });
});
