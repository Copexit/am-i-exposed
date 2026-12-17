// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { SECURE_LOCAL_KEYS } from "@/lib/platform";
import { MIGRATION_KEY, endMigration, loadMigration, saveMigration, subscribeMigration } from "../store";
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
    expect(loadMigration("src")).toEqual(p);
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
