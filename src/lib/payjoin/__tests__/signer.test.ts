// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { getSigner, primeSigner, setSigner, storeSignerMemory } from "../signer";
import { VAULT_KEY } from "@/lib/backup/wallet-vault";
import v1Fixture from "@/lib/backup/__tests__/v1-vault.json";

beforeEach(() => localStorage.clear());

describe("signer answers", () => {
  it("lock off: stored under ami-signer-<walletId>", () => {
    setSigner("w1", "jade");
    expect(localStorage.getItem("ami-signer-w1")).toBe("jade");
    expect(getSigner("w1")).toBe("jade");
  });

  it("with the lock on setSigner writes nothing to storage", () => {
    localStorage.setItem(VAULT_KEY, JSON.stringify(v1Fixture));
    setSigner("w2", "coldcard");
    expect(localStorage.getItem("ami-signer-w2")).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain("coldcard");
    expect(getSigner("w2")).toBe("coldcard");
  });

  it("primeSigner is memory only and read first", () => {
    localStorage.setItem("ami-signer-w3", "ledger");
    primeSigner("w3", "passport");
    expect(getSigner("w3")).toBe("passport");
    expect(localStorage.getItem("ami-signer-w3")).toBe("ledger");
  });

  it("storeSignerMemory (lock turned off) stores primed answers but never session-only ones", () => {
    primeSigner("w4", "jade");
    primeSigner("w5", "trezor", { session: true });
    storeSignerMemory();
    expect(localStorage.getItem("ami-signer-w4")).toBe("jade");
    expect(localStorage.getItem("ami-signer-w5")).toBeNull();
    expect(getSigner("w5")).toBe("trezor");
  });
});
