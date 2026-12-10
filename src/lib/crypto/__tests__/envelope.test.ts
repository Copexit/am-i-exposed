import { describe, it, expect } from "vitest";
import {
  sealJson, openJson, isSealedEnvelope, WrongPasswordError, openJsonKeyed, sealJsonWithKey, openJsonWithKey,
  newDataKey, derivePasswordKey, wrapDataKey, unwrapDataKey, wrapAad, sealWithDek, openWithDek, isDekSealed,
} from "../envelope";

// openJson enforces >= 100000, so tests use that floor.
const OPTS = { iterations: 100000 };

describe("envelope", () => {
  it("round trips", async () => {
    const v = { a: 1, b: ["x", null], c: { d: true } };
    const env = await sealJson(v, "pw", OPTS);
    expect(isSealedEnvelope(env)).toBe(true);
    expect(await openJson(env, "pw")).toEqual(v);
  });

  it("wrong password throws WrongPasswordError", async () => {
    const env = await sealJson({ a: 1 }, "pw", OPTS);
    await expect(openJson(env, "nope")).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("an NFD-typed password opens a file sealed with its NFC form", async () => {
    const nfc = "contrase\u00f1a-caf\u00e9";
    const nfd = nfc.normalize("NFD");
    expect(nfd).not.toBe(nfc);
    const env = await sealJson({ a: 1 }, nfc, OPTS);
    expect(await openJson(env, nfd)).toEqual({ a: 1 });
  });

  it("tampered ct throws", async () => {
    const env = await sealJson({ a: 1 }, "pw", OPTS);
    const bytes = atob(env.ct).split("");
    bytes[0] = String.fromCharCode(bytes[0]!.charCodeAt(0) ^ 1);
    await expect(openJson({ ...env, ct: btoa(bytes.join("")) }, "pw")).rejects.toThrow();
  });

  it("uses fresh salt and iv each seal", async () => {
    const a = await sealJson(1, "pw", OPTS);
    const b = await sealJson(1, "pw", OPTS);
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(atob(a.salt)).toHaveLength(16);
    expect(atob(a.iv)).toHaveLength(12);
  });

  it("round trips a 2 MB payload", async () => {
    const v = { s: Array.from({ length: 2_000_000 / 8 }, (_, i) => (i * 2654435761).toString(16).slice(0, 7)).join(",") };
    const env = await sealJson(v, "pw", OPTS);
    expect(await openJson<typeof v>(env, "pw")).toEqual(v);
  });

  it("isSealedEnvelope guards", async () => {
    const env = await sealJson(1, "pw", OPTS);
    expect(isSealedEnvelope(null)).toBe(false);
    expect(isSealedEnvelope({})).toBe(false);
    expect(isSealedEnvelope({ ...env, v: 2 })).toBe(false);
    expect(isSealedEnvelope({ ...env, kdf: "x" })).toBe(false);
    expect(isSealedEnvelope({ ...env, iterations: "1" })).toBe(false);
    expect(isSealedEnvelope({ ...env, ct: 5 })).toBe(false);
  });

  it("enforces iteration bounds on open", async () => {
    const env = await sealJson(1, "pw", OPTS);
    await expect(openJson({ ...env, iterations: 99999 }, "pw")).rejects.toThrow(/invalid/i);
    await expect(openJson({ ...env, iterations: 10_000_001 }, "pw")).rejects.not.toBeInstanceOf(WrongPasswordError);
  });

  it("keyed: open returns a non-extractable key that re-seals with the same salt and a fresh IV", async () => {
    const env = await sealJson({ a: 1 }, "pw", OPTS);
    const { value, sealKey } = await openJsonKeyed(env, "pw");
    expect(value).toEqual({ a: 1 });
    expect(sealKey.key.extractable).toBe(false);
    const again = await sealJsonWithKey({ a: 2 }, sealKey);
    expect(again.salt).toBe(env.salt);
    expect(again.iv).not.toBe(env.iv);
    expect(await openJson(again, "pw")).toEqual({ a: 2 });
    expect(await openJsonWithKey(again, sealKey)).toEqual({ a: 2 });
    const other = await sealJson({ a: 3 }, "pw", OPTS);
    await expect(openJsonWithKey(other, sealKey)).rejects.toBeInstanceOf(WrongPasswordError);
  });
});

describe("data key", () => {
  const SALT = btoa(String.fromCharCode(...new Uint8Array(16).fill(7)));
  const kek = (pw = "pw") => derivePasswordKey(pw, SALT, 100000);

  async function wrapped(kid = "k1") {
    const { raw, key } = await newDataKey();
    try {
      return { w: await wrapDataKey(raw, await kek(), wrapAad(kid, "password")), key };
    } finally {
      raw.fill(0);
    }
  }

  it("wrap/unwrap round trip opens what sealWithDek sealed", async () => {
    const { w, key } = await wrapped();
    const sealed = await sealWithDek("hello wallet", { key, kid: "k1" });
    expect(isDekSealed(sealed)).toBe(true);
    const back = await unwrapDataKey(w, await kek(), wrapAad("k1", "password"));
    expect(await openWithDek(sealed, { key: back, kid: "k1" })).toBe("hello wallet");
  });

  it("wrapped decodes to 48 bytes", async () => {
    const { w } = await wrapped();
    expect(atob(w.wrapped)).toHaveLength(48);
    expect(atob(w.iv)).toHaveLength(12);
  });

  it("a wrap opened with another kid in the AAD fails", async () => {
    const { w } = await wrapped("k1");
    await expect(unwrapDataKey(w, await kek(), wrapAad("k2", "password"))).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("a wrap opened as passkey instead of password fails", async () => {
    const { w } = await wrapped("k1");
    await expect(unwrapDataKey(w, await kek(), wrapAad("k1", "passkey"))).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("wrong password KEK throws WrongPasswordError", async () => {
    const { w } = await wrapped();
    await expect(unwrapDataKey(w, await kek("nope"), wrapAad("k1", "password"))).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("new and unwrapped keys are not extractable", async () => {
    const { w, key } = await wrapped();
    const back = await unwrapDataKey(w, await kek(), wrapAad("k1", "password"));
    expect(back.extractable).toBe(false);
    await expect(globalThis.crypto.subtle.exportKey("raw", back)).rejects.toThrow();
    await expect(globalThis.crypto.subtle.exportKey("raw", key)).rejects.toThrow();
  });

  it("two seals of the same text use different IVs", async () => {
    const { key } = await newDataKey();
    const a = await sealWithDek("same", { key, kid: "k1" });
    const b = await sealWithDek("same", { key, kid: "k1" });
    expect(a.iv).not.toBe(b.iv);
    expect(a.ct).not.toBe(b.ct);
  });

  it("openWithDek rejects another kid and another key", async () => {
    const { key } = await newDataKey();
    const sealed = await sealWithDek("x", { key, kid: "k1" });
    await expect(openWithDek(sealed, { key, kid: "k2" })).rejects.toBeInstanceOf(WrongPasswordError);
    const other = await newDataKey();
    await expect(openWithDek(sealed, { key: other.key, kid: "k1" })).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("isDekSealed rejects a v1 envelope", async () => {
    const env = await sealJson(1, "pw", OPTS);
    expect(isDekSealed(env)).toBe(false);
    expect(isDekSealed(null)).toBe(false);
  });

  it("derivePasswordKey bounds the iteration count", async () => {
    for (const n of [99999, 10_000_001, 100000.5, NaN]) {
      await expect(derivePasswordKey("pw", SALT, n)).rejects.toThrow(/iteration/i);
    }
  });

  it("a sealed record with a rewritten kid or flipped gzip fails under the right key", async () => {
    const { key } = await newDataKey();
    const sealed = await sealWithDek("x", { key, kid: "k1" });
    await expect(openWithDek({ ...sealed, kid: "k2" }, { key, kid: "k2" })).rejects.toBeInstanceOf(WrongPasswordError);
    await expect(openWithDek({ ...sealed, gzip: !sealed.gzip }, { key, kid: "k1" })).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("malformed lengths throw a plain Error, not WrongPasswordError", async () => {
    const { w, key } = await wrapped();
    const k = await kek();
    const aad = wrapAad("k1", "password");
    const b64 = (n: number) => btoa("a".repeat(n));
    const sealed = await sealWithDek("x", { key, kid: "k1" });
    for (const run of [
      () => unwrapDataKey({ ...w, iv: b64(11) }, k, aad),
      () => unwrapDataKey({ ...w, wrapped: b64(47) }, k, aad),
      () => wrapDataKey(new Uint8Array(31), k, aad),
      () => openWithDek({ ...sealed, iv: b64(11) }, { key, kid: "k1" }),
    ]) {
      const err = await run().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(WrongPasswordError);
    }
  });

  it("wrapDataKey leaves the caller's raw unmodified", async () => {
    const { raw } = await newDataKey();
    try {
      const before = Array.from(raw);
      await wrapDataKey(raw, await kek(), wrapAad("k1", "password"));
      expect(Array.from(raw)).toEqual(before);
      expect(before.some((b) => b !== 0)).toBe(true);
    } finally {
      raw.fill(0);
    }
  });
});
