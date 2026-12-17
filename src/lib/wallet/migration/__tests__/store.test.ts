// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { SECURE_LOCAL_KEYS } from "@/lib/platform";
import { lockedOutpoints } from "@/lib/payjoin/plans";
import { MIGRATION_KEY, migrationLockedOutpoints, commitMigration, endMigration, loadMigration, rebase, saveMigration, subscribeMigration } from "../store";
import { assignWave } from "../wave";
import { DEST, plan } from "./fixtures";

afterEach(() => localStorage.clear());

const txid = (n: number) => n.toString(16).padStart(64, "0");
const rows = [1, 2].map(n => ({ id: `${txid(n)}:0`, coins: [{ txid: txid(n), vout: 0, value: 50_000, address: `tb1q${n}`, chain: 0 as const, index: n, confirmed: true }], height: 1500 + n, status: "planned" as const }));

describe("migration store", () => {
  it("is an encrypted key in the apps", () => {
    expect(SECURE_LOCAL_KEYS).toContain(MIGRATION_KEY);
  });

  it("save, load, end", () => {
    const p = plan(rows);
    let calls = 0;
    const off = subscribeMigration(() => calls++);
    saveMigration(p);
    expect(loadMigration("src")).toEqual({ ...p, rev: 1 });
    expect(loadMigration("other")).toBeNull();
    endMigration("src");
    expect(loadMigration("src")).toBeNull();
    expect(localStorage.getItem(MIGRATION_KEY)).toBeNull();
    expect(calls).toBe(2);
    off();
  });

  it("a reloaded plan continues after its highest assigned index", () => {
    saveMigration(plan(rows, { nextIndex: 8 }));
    const back = loadMigration("src")!;
    const fresh = 3;
    const out = assignWave(back, 1000, Math.max(fresh, back.nextIndex), { lo: 2, hi: 3 }, DEST);
    expect(out.rows.map(r => r.destIndex)).toEqual([8, 9]);
  });

  it("the same object until storage changes (useSyncExternalStore)", () => {
    saveMigration(plan(rows));
    expect(loadMigration("src")).toBe(loadMigration("src"));
  });

  it("malformed JSON or another version loads as null", () => {
    localStorage.setItem(MIGRATION_KEY, "{not json");
    expect(loadMigration("src")).toBeNull();
    localStorage.setItem(MIGRATION_KEY, JSON.stringify({ src: { ...plan(rows), v: 2 } }));
    expect(loadMigration("src")).toBeNull();
  });
});

describe("revisions (stale tabs)", () => {
  it("a plan derived from an older revision is refused, so nextIndex never goes back", () => {
    const first = saveMigration(plan(rows))!;
    const tabA = saveMigration({ ...first, nextIndex: 5 })!;
    expect(tabA.rev).toBe(2);
    // Tab B still holds revision 1
    expect(saveMigration({ ...first, rows: [] })).toBeNull();
    expect(loadMigration("src")!.nextIndex).toBe(5);
  });

  it("commitMigration rebases a stale result onto the stored plan", () => {
    const start = saveMigration(plan(rows))!;
    // Meanwhile another tab signs row 2 and hands out indexes
    const other = saveMigration({ ...start, nextIndex: 7, rows: [start.rows[0]!, { ...start.rows[1]!, status: "signed", signedHex: "aa" }] })!;
    // This tab's tick, from the old revision, sends row 1 and touches row 2's old copy
    const out = { ...start, rows: [{ ...start.rows[0]!, status: "sent" as const }, { ...start.rows[1]!, height: 9999 }] };
    const saved = commitMigration(start, out)!;
    expect(saved.rows.map(r => r.status)).toEqual(["sent", "signed"]);
    expect(saved.rows[1]!.height).toBe(other.rows[1]!.height);
    expect(saved.nextIndex).toBe(7);
  });

  it("a plan ended meanwhile stays ended", () => {
    const start = plan(rows);
    expect(rebase(start, start, null)).toBeNull();
  });

  it("another tab's write reaches subscribers (storage event)", () => {
    let calls = 0;
    const off = subscribeMigration(() => calls++);
    window.dispatchEvent(new StorageEvent("storage", { key: MIGRATION_KEY }));
    window.dispatchEvent(new StorageEvent("storage", { key: "other" }));
    expect(calls).toBe(1);
    off();
  });
});

describe("rebase and free indexes", () => {
  it("an index taken by a merged row is never left in the free list", () => {
    const start = { ...plan(rows), rev: 3, freeIndexes: [4] };
    const out = { ...start, freeIndexes: [], rows: [{ ...start.rows[0]!, destIndex: 4, destAddress: "a", fee: 200 }, start.rows[1]!] };
    // Meanwhile row 2 was changed elsewhere (rev 4), the stored list still has 4
    const latest = { ...start, rev: 4, rows: [start.rows[0]!, { ...start.rows[1]!, status: "signed" as const }] };
    const merged = rebase(start, out, latest)!;
    expect(merged.rows[0]!.destIndex).toBe(4);
    expect(merged.freeIndexes).toEqual([]);
  });
});

describe("migration locks", () => {
  it("coins of signed and sent rows are locked for Send and Payjoin, planned ones are not", () => {
    saveMigration(plan([{ ...rows[0]!, status: "signed" }, rows[1]!]));
    saveMigration({ ...plan([{ ...rows[1]!, status: "sent" }]), sourceId: "other" });
    expect([...migrationLockedOutpoints()]).toEqual([`${txid(1)}:0`, `${txid(2)}:0`]);
    expect(lockedOutpoints([], []).has(`${txid(1)}:0`)).toBe(true);
    expect(lockedOutpoints([], [], []).size).toBe(0);
  });
});
