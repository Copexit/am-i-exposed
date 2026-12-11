import { describe, it, expect, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { WrongPasswordError, wrapAad, wrapDataKey, newDataKey, derivePasswordKey, sealJson, type SealedEnvelope } from "@/lib/crypto/envelope";
import {
  newVault, openVault, openBody, parseVault, placeholderFor, sealBody, DamagedVaultError,
  type VaultEntries, type VaultV2,
} from "../wallet-vault";
import v1Fixture from "./v1-vault.json";

// PBKDF2 at 600k iterations per seal/open
vi.setConfig({ testTimeout: 30_000 });

const PW = "correct horse battery";
const DESC = `wpkh(${ZPUB}/0/*)`;
const entries: VaultEntries = {
  [placeholderFor(ZPUB)]: { input: ZPUB, label: "Savings", fingerprint: "deadbeef", signer: "coldcard", scriptType: "p2wpkh", network: "mainnet" },
  [placeholderFor(DESC)]: { input: DESC },
};

/**
 * The v1 fixture: a vault in the v1 format (`{ entries: { placeholder: input } }`
 * sealed directly with PW, as the v1 code did up to commit 9dd5c4e1). Regenerate only if it is lost:
 *   REGEN_V1_VAULT=1 pnpm exec vitest run src/lib/backup/__tests__/wallet-vault.test.ts
 */
async function makeV1Fixture(): Promise<SealedEnvelope> {
  return sealJson({ entries: { [placeholderFor(ZPUB)]: ZPUB, [placeholderFor(DESC)]: DESC } }, PW);
}

it.runIf(process.env.REGEN_V1_VAULT)("regenerates the v1 fixture", async () => {
  writeFileSync(new URL("./v1-vault.json", import.meta.url), JSON.stringify(await makeV1Fixture(), null, 2) + "\n");
});

describe("vault v2", () => {
  it("newVault then openVault returns the entries", async () => {
    const { vault, dek } = await newVault(PW, entries);
    expect(vault).toMatchObject({ format: "am-i-exposed-vault", v: 2, kid: dek.kid });
    expect(vault.wraps).toHaveLength(1);
    expect(vault.wraps[0]).toMatchObject({ kind: "password", kdf: "PBKDF2-SHA256", iterations: 600000 });
    expect(vault.wraps[0]).not.toHaveProperty("legacy");
    expect(JSON.stringify(vault)).not.toContain(ZPUB);
    const opened = await openVault(parseVault(JSON.stringify(vault))!, PW);
    expect(opened.entries).toEqual(entries);
    expect(opened.migrated).toBe(false);
    expect(opened.dek.kid).toBe(vault.kid);
    expect(await openBody(vault, opened.dek)).toEqual(entries);
  });

  it("wrong password throws WrongPasswordError", async () => {
    const { vault } = await newVault(PW, entries);
    await expect(openVault(vault, "nope nope nope")).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("sealBody keeps kid and wraps byte-identical and the new body opens", async () => {
    const { vault, dek } = await newVault(PW, {});
    const next = await sealBody(vault, entries, dek);
    expect(next.kid).toBe(vault.kid);
    expect(JSON.stringify(next.wraps)).toBe(JSON.stringify(vault.wraps));
    expect(next.body.ct).not.toBe(vault.body.ct);
    expect(await openBody(next, dek)).toEqual(entries);
  });

  it("a body moved to another vault does not open there", async () => {
    const a = await newVault(PW, entries);
    const b = await newVault(PW, {});
    await expect(openBody({ ...b.vault, body: a.vault.body }, b.dek)).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("right password with a flipped byte in the body is damaged, not a wrong password", async () => {
    const { vault } = await newVault(PW, entries);
    const ct = Uint8Array.from(atob(vault.body.ct), (c) => c.charCodeAt(0));
    ct[0]! ^= 1;
    const broken = { ...vault, body: { ...vault.body, ct: btoa(String.fromCharCode(...ct)) } };
    await expect(openVault(broken, PW)).rejects.toBeInstanceOf(DamagedVaultError);
    await expect(openVault(broken, "nope nope nope")).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("openBody throws DamagedVaultError on a body that is not entries", async () => {
    const { vault, dek } = await newVault(PW, {});
    const { sealWithDek } = await import("@/lib/crypto/envelope");
    const s = await sealWithDek(JSON.stringify({ nope: 1 }), dek);
    await expect(openBody({ ...vault, body: { iv: s.iv, gzip: s.gzip, ct: s.ct } }, dek)).rejects.toBeInstanceOf(DamagedVaultError);
  });

  it("openBody keeps only placeholder keys with a string input, and drops ill-typed fields", async () => {
    const { vault, dek } = await newVault(PW, {});
    const ph = placeholderFor(ZPUB);
    const raw = { [ph]: { input: ZPUB, label: 7, signer: "abacus" }, "not-a-placeholder": { input: ZPUB }, [placeholderFor("x")]: { input: 1 } };
    const v = await sealBody(vault, raw as unknown as VaultEntries, dek);
    expect(await openBody(v, dek)).toEqual({ [ph]: { input: ZPUB } });
  });
});

describe("v1 migration", () => {
  it("the v1 fixture opens migrated: legacy wrap with its salt and iterations, entries { input }", async () => {
    const v1 = parseVault(JSON.stringify(v1Fixture));
    expect(v1).toMatchObject({ format: "am-i-exposed-sealed", v: 1 });
    const { vault, dek, entries: got, migrated } = await openVault(v1!, PW);
    expect(migrated).toBe(true);
    expect(vault.kid).toBe(dek.kid);
    expect(vault.wraps).toEqual([expect.objectContaining({ kind: "password", legacy: true, salt: v1Fixture.salt, iterations: v1Fixture.iterations })]);
    expect(got).toEqual({ [placeholderFor(ZPUB)]: { input: ZPUB }, [placeholderFor(DESC)]: { input: DESC } });
  });

  it("the migrated vault reopens by the same password, not by another", async () => {
    const { vault } = await openVault(v1Fixture as SealedEnvelope, PW);
    const again = await openVault(parseVault(JSON.stringify(vault))!, PW);
    expect(again.migrated).toBe(false);
    expect(again.entries).toEqual({ [placeholderFor(ZPUB)]: { input: ZPUB }, [placeholderFor(DESC)]: { input: DESC } });
    await expect(openVault(vault, "wrong password")).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("a v1 vault whose content is malformed is damaged, not a wrong password", async () => {
    const env = await sealJson({ entries: {} }, PW, { iterations: 100000 });
    // v1 does not authenticate the gzip flag: flipping it decrypts fine, then fails to decode
    await expect(openVault({ ...env, gzip: !env.gzip }, PW)).rejects.toBeInstanceOf(DamagedVaultError);
    await expect(openVault(await sealJson({ entries: [] }, PW, { iterations: 100000 }), PW)).rejects.toBeInstanceOf(DamagedVaultError);
  });

  it("a wrong password on a v1 vault throws WrongPasswordError", async () => {
    await expect(openVault(v1Fixture as SealedEnvelope, "wrong password")).rejects.toBeInstanceOf(WrongPasswordError);
  });
});

describe("parseVault", () => {
  const good = async (): Promise<VaultV2> => (await newVault(PW, {})).vault;

  it("accepts both versions", async () => {
    expect(parseVault(JSON.stringify(v1Fixture))).toEqual(v1Fixture);
    const v2 = await good();
    expect(parseVault(JSON.stringify(v2))).toEqual(v2);
  });

  it("rejects v3, junk and broken JSON", () => {
    expect(parseVault(JSON.stringify({ format: "am-i-exposed-vault", v: 3 }))).toBeNull();
    expect(parseVault("null")).toBeNull();
    expect(parseVault("{")).toBeNull();
  });

  it("rejects zero wraps, no password wrap, two password wraps and out-of-range iterations", async () => {
    const v = await good();
    const pw = v.wraps[0]!;
    const { raw } = await newDataKey();
    const kek = await derivePasswordKey(PW, (pw as { salt: string }).salt, 100000);
    const { iv, wrapped } = await wrapDataKey(raw, kek, wrapAad(v.kid, "passkey"));
    const passkey = { kind: "passkey", credId: "Y3JlZA", prfSalt: btoa("s".repeat(32)), label: "Phone", createdAt: 1, iv, wrapped };
    const bad = (x: object) => parseVault(JSON.stringify({ ...v, ...x }));
    expect(bad({ wraps: [] })).toBeNull();
    expect(bad({ wraps: [passkey] })).toBeNull();
    expect(bad({ wraps: [pw, pw] })).toBeNull();
    expect(bad({ wraps: [pw, passkey] })).not.toBeNull();
    expect(bad({ wraps: [{ ...pw, iterations: 99999 }] })).toBeNull();
    expect(bad({ wraps: [{ ...pw, iterations: 10000001 }] })).toBeNull();
    expect(bad({ wraps: [{ ...pw, legacy: false }] })).toBeNull();
    expect(bad({ kid: "" })).toBeNull();
    expect(bad({ body: { iv: "x", ct: "y" } })).toBeNull();
    expect(bad({ body: { ...v.body, iv: btoa("x".repeat(11)) } })).toBeNull();
    expect(bad({ body: { ...v.body, iv: "!!not base64!!" } })).toBeNull();
  });

  it("rejects wraps whose base64 fields have the wrong length or are not base64", async () => {
    const v = await good();
    const pw = v.wraps[0]!;
    const b = (n: number) => btoa("x".repeat(n));
    for (const f of [{ salt: b(15) }, { salt: b(17) }, { iv: b(11) }, { wrapped: b(32) }, { salt: "!!not base64!!" }]) {
      const broken = { ...v, wraps: [{ ...pw, ...f }] };
      expect(parseVault(JSON.stringify(broken))).toBeNull();
      // and openVault says damaged before any key derivation
      await expect(openVault(broken as VaultV2, PW)).rejects.toBeInstanceOf(DamagedVaultError);
    }
  });

  it("rejects a v1 vault with iterations outside 100k-10M", () => {
    expect(parseVault(JSON.stringify({ ...v1Fixture, iterations: 99999 }))).toBeNull();
    expect(parseVault(JSON.stringify({ ...v1Fixture, iterations: 10000001 }))).toBeNull();
  });
});
