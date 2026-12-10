import { describe, it, expect } from "vitest";
import { HDKey } from "@scure/bip32";
import { UREncoder } from "@ngraveio/bc-ur";
import { CryptoHDKey, CryptoKeypath, PathComponent, CryptoCoinInfo, CryptoAccount, CryptoOutput, ScriptExpressions } from "@keystonehq/bc-ur-registry";
import { toWalletPayload } from "../payload";
import { buildPsbt, coldcardJson } from "@/lib/input/__tests__/fixtures";
import { descriptorChecksum } from "@/lib/bitcoin/descriptor";

const ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const { json, master, xfp, accounts } = coldcardJson();
const xpubA = accounts.bip84!.publicExtendedKey;
const xpubB = accounts.bip86!.publicExtendedKey;

describe("toWalletPayload", () => {
  it("zpub -> wallet, p2wpkh, payload unchanged", () => {
    const r = toWalletPayload(` ${ZPUB}\n`);
    expect(r).toMatchObject({ kind: "wallet", payload: ZPUB });
    expect(r.kind === "wallet" && r.parsed.scriptType).toBe("p2wpkh");
  });

  it("descriptor with origin -> wallet with fingerprint", () => {
    const body = `tr([${xfp.toLowerCase()}/86h/0h/0h]${xpubB}/<0;1>/*)`;
    const r = toWalletPayload(`${body}#${descriptorChecksum(body)}`);
    expect(r.kind === "wallet" && r.parsed.fingerprint).toBe(xfp.toLowerCase());
  });

  it("Coldcard JSON -> wpkh descriptor with the lowercase xfp", () => {
    const r = toWalletPayload(JSON.stringify(json));
    expect(r.kind).toBe("wallet");
    expect(r.kind === "wallet" && r.payload.startsWith(`wpkh([${xfp.toLowerCase()}`)).toBe(true);
  });

  it("Sparrow-shaped JSON -> its bip84 desc", () => {
    const c = coldcardJson({ desc: true });
    const r = toWalletPayload(JSON.stringify(c.json));
    expect(r.kind === "wallet" && r.payload).toBe((c.json.bip84 as { desc: string }).desc);
  });

  it("ur:crypto-account -> wpkh descriptor", () => {
    const m = HDKey.fromMasterSeed(new Uint8Array(32).fill(1));
    const acct = m.derive("m/84'/0'/0'");
    const fp = Buffer.alloc(4); fp.writeUInt32BE(m.fingerprint);
    const pfp = Buffer.alloc(4); pfp.writeUInt32BE(acct.parentFingerprint);
    const hd = new CryptoHDKey({
      isMaster: false, key: Buffer.from(acct.publicKey!), chainCode: Buffer.from(acct.chainCode!),
      origin: new CryptoKeypath([84, 0, 0].map((index) => new PathComponent({ index, hardened: true })), fp, 3),
      parentFingerprint: pfp, useInfo: new CryptoCoinInfo(0, 0),
    });
    const ur = new CryptoAccount(fp, [new CryptoOutput([ScriptExpressions.WITNESS_PUBLIC_KEY_HASH], hd)]).toUR();
    const r = toWalletPayload(new UREncoder(ur, 10_000).nextPart());
    expect(r).toMatchObject({ kind: "wallet", payload: `wpkh([${fp.toString("hex")}/84h/0h/0h]${acct.publicExtendedKey})` });
  });

  it("multisig-only Coldcard JSON -> multisig", () => {
    const c = coldcardJson({ withMultisig: true }).json;
    for (const k of Object.keys(c)) if (/^bip(44|49|84|86)$/.test(k)) delete c[k];
    expect(toWalletPayload(JSON.stringify(c)).kind).toBe("multisig");
  });

  it("sortedmulti descriptor -> multisig", () => {
    expect(toWalletPayload(`wsh(sortedmulti(2,${xpubA}/0/*,${xpubB}/0/*))`).kind).toBe("multisig");
  });

  it("PSBT and txid -> transaction", () => {
    expect(toWalletPayload(Buffer.from(buildPsbt({ sign: false }).toPSBT()).toString("base64")).kind).toBe("transaction");
    expect(toWalletPayload("ab".repeat(32)).kind).toBe("transaction");
  });

  it("xprv, seed phrase, junk, empty -> invalid", () => {
    expect(toWalletPayload(master.privateExtendedKey).kind).toBe("invalid");
    expect(toWalletPayload("abandon ".repeat(11) + "about").kind).toBe("invalid");
    expect(toWalletPayload("hello").kind).toBe("invalid");
    expect(toWalletPayload("").kind).toBe("invalid");
  });

  it("private keys in any wrapper are refused and never echoed", () => {
    const xprv = master.privateExtendedKey;
    const tprv = HDKey.fromMasterSeed(new Uint8Array(32).fill(3), { private: 0x04358394, public: 0x043587cf }).privateExtendedKey;
    const zprv = "zprvAWgYBBk7JR8Gjrh4UJQ2uJdG1r3WNRRfURiABBE3RvMXYSrRJL62XuezvGdPvG6GFBZduosCc1YP5wixPox7zhZLfiUm8aunE96BBa4Kei5";
    const inputs = [tprv, zprv, `wpkh(${xprv}/0/*)`, JSON.stringify({ xfp, bip84: { xpub: xprv } }), JSON.stringify({ ExtPubKey: xprv })];
    for (const t of inputs) expect(toWalletPayload(t)).toEqual({ kind: "invalid" });
  });

  it("tr(..., multi_a(...)) -> multisig", () => {
    expect(toWalletPayload(`tr(${xpubA}/0/*,multi_a(2,${xpubA}/1/*,${xpubB}/1/*))`).kind).toBe("multisig");
  });
});
