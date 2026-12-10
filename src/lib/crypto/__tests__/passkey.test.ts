import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PasskeyError, createPasskeyWrap, passkeyPossible, unwrapWithPasskey } from "../passkey";
import { isStoredVault, type VaultV2 } from "@/lib/backup/wallet-vault";

const subtle = globalThis.crypto.subtle;
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const bytes = (s: BufferSource) => new Uint8Array(s instanceof ArrayBuffer ? s : s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength));

/** Fake authenticator: PRF = HMAC-SHA256(per-credential key, salt). */
function fakeAuthenticator(prfAt: "create" | "get" | "none") {
  const keys = new Map<string, CryptoKey>();
  let pick: string | undefined;
  const prf = async (id: string, salt: BufferSource) => subtle.sign("HMAC", keys.get(id)!, salt);
  const cred = (id: string, ext: AuthenticationExtensionsClientOutputs) => ({
    id, rawId: Buffer.from(id, "base64url"), type: "public-key", getClientExtensionResults: () => ext,
  });
  const create = vi.fn(async ({ publicKey }: CredentialCreationOptions) => {
    const id = b64u(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    keys.set(id, await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]));
    const first = publicKey!.extensions!.prf!.eval!.first;
    if (prfAt === "create") return cred(id, { prf: { enabled: true, results: { first: await prf(id, first) } } });
    return cred(id, { prf: { enabled: prfAt === "get" } });
  });
  const get = vi.fn(async ({ publicKey }: CredentialRequestOptions) => {
    const allowed = publicKey!.allowCredentials!.map((c) => b64u(bytes(c.id)));
    const id = pick && allowed.includes(pick) ? pick : allowed[0]!;
    const p = publicKey!.extensions!.prf!;
    const salt = p.evalByCredential?.[id]?.first ?? p.eval?.first;
    if (prfAt === "none" || !salt) return cred(id, { prf: {} });
    return cred(id, { prf: { results: { first: await prf(id, salt) } } });
  });
  return { create, get, choose: (id: string) => { pick = id; } };
}

const signal = vi.fn(async () => {});

function install(auth: ReturnType<typeof fakeAuthenticator>, secure = true) {
  vi.stubGlobal("isSecureContext", secure);
  vi.stubGlobal("location", { hostname: "am-i.exposed" });
  vi.stubGlobal("navigator", { credentials: { create: auth.create, get: auth.get } });
  vi.stubGlobal("PublicKeyCredential", {
    getClientCapabilities: async () => ({ "extension:prf": true }),
    signalUnknownCredential: signal,
  });
}

const raw = () => globalThis.crypto.getRandomValues(new Uint8Array(32));

/** The unwrapped key decrypts what the raw key encrypted. */
async function sameKey(key: CryptoKey, r: Uint8Array) {
  const rawKey = await subtle.importKey("raw", new Uint8Array(r), "AES-GCM", false, ["encrypt"]);
  const iv = new Uint8Array(12);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv }, rawKey, new TextEncoder().encode("hi"));
  return new TextDecoder().decode(await subtle.decrypt({ name: "AES-GCM", iv }, key, ct)) === "hi";
}

beforeEach(() => signal.mockClear());
afterEach(() => vi.unstubAllGlobals());

describe("passkey PRF wraps", () => {
  it("PRF at create", async () => {
    const auth = fakeAuthenticator("create");
    install(auth);
    const r = raw();
    const w = await createPasskeyWrap(r, "kid1", "Laptop");
    expect(auth.get).not.toHaveBeenCalled();
    const opts = auth.create.mock.calls[0]![0].publicKey!;
    expect(opts.rp).toEqual({ name: "am-i.exposed" });
    expect(opts.user.name).toBe("Wallet lock");
    expect(opts.user.displayName).toBe("am-i.exposed wallet lock");
    expect(bytes(opts.user.id).length).toBe(16);
    expect(bytes(opts.challenge).length).toBe(32);
    expect(opts.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -257]);
    expect(opts.authenticatorSelection).toEqual({ userVerification: "required", residentKey: "preferred" });
    expect(w).toMatchObject({ kind: "passkey", label: "Laptop" });
    expect(Buffer.from(w.prfSalt, "base64").length).toBe(32);
    expect(await sameKey(await unwrapWithPasskey([w], "kid1"), r)).toBe(true);
  });

  it("PRF only at get: one extra get", async () => {
    const auth = fakeAuthenticator("get");
    install(auth);
    const r = raw();
    const w = await createPasskeyWrap(r, "kid1", "Phone");
    expect(auth.get).toHaveBeenCalledTimes(1);
    const g = auth.get.mock.calls[0]![0].publicKey!;
    expect(g.userVerification).toBe("required");
    expect(g.allowCredentials!.map((c) => b64u(bytes(c.id)))).toEqual([w.credId]);
    expect(await sameKey(await unwrapWithPasskey([w], "kid1"), r)).toBe(true);
  });

  it("PRF unsupported leaves no wrap and signals the credential", async () => {
    const auth = fakeAuthenticator("none");
    install(auth);
    await expect(createPasskeyWrap(raw(), "kid1", "Key")).rejects.toMatchObject({ code: "no-prf" });
    expect(auth.get).not.toHaveBeenCalled(); // prf.enabled false: no extra get
    expect(signal).toHaveBeenCalledTimes(1);
    expect(signal.mock.calls[0]).toEqual([{ rpId: "am-i.exposed", credentialId: expect.any(String) }]);
  });

  it("unlock picks the wrap by credential id among two", async () => {
    const auth = fakeAuthenticator("create");
    install(auth);
    const r = raw();
    const a = await createPasskeyWrap(r, "kid1", "A");
    const b = await createPasskeyWrap(r, "kid1", "B");
    auth.choose(b.credId);
    const key = await unwrapWithPasskey([a, b], "kid1");
    expect(await sameKey(key, r)).toBe(true);
    const p = auth.get.mock.calls[0]![0].publicKey!;
    expect(Object.keys(p.extensions!.prf!.evalByCredential!).sort()).toEqual([a.credId, b.credId].sort());
    // A wrap under the wrong vault id fails its tag.
    await expect(unwrapWithPasskey([a, b], "kid2")).rejects.toMatchObject({ code: "bad-tag" });
  });

  it("created wraps pass the stored-vault validator", async () => {
    install(fakeAuthenticator("create"));
    const b64 = (n: number) => Buffer.alloc(n).toString("base64");
    const pw = { kind: "password" as const, kdf: "PBKDF2-SHA256" as const, iterations: 600000, salt: b64(16), iv: b64(12), wrapped: b64(48) };
    // 20 random 32-byte salts: base64url would put - or _ in almost all of them.
    for (let i = 0; i < 20; i++) {
      const w = await createPasskeyWrap(raw(), "kid1", "K");
      const v: VaultV2 = { format: "am-i-exposed-vault", v: 2, kid: "kid1", wraps: [pw, w], body: { iv: b64(12), gzip: false, ct: "" } };
      expect(isStoredVault(v)).toBe(true);
    }
  });

  it("cancelled extra get at create signals and returns no wrap", async () => {
    const auth = fakeAuthenticator("get");
    install(auth);
    auth.get.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await expect(createPasskeyWrap(raw(), "kid1", "X")).rejects.toMatchObject({ code: "cancelled" });
    expect(signal).toHaveBeenCalledTimes(1);
  });

  it("cancelled -> PasskeyError(\"cancelled\")", async () => {
    const auth = fakeAuthenticator("create");
    install(auth);
    auth.create.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    const e = await createPasskeyWrap(raw(), "kid1", "X").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PasskeyError);
    expect((e as PasskeyError).code).toBe("cancelled");
    const w = await createPasskeyWrap(raw(), "kid1", "X");
    auth.get.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await expect(unwrapWithPasskey([w], "kid1")).rejects.toMatchObject({ code: "cancelled" });
  });

  it("passkeyPossible false on http: (non-secure context)", async () => {
    install(fakeAuthenticator("create"), false);
    expect(await passkeyPossible()).toBe(false);
    install(fakeAuthenticator("create"), true);
    expect(await passkeyPossible()).toBe(true);
    vi.stubGlobal("PublicKeyCredential", { getClientCapabilities: async () => ({ "extension:prf": false }) });
    expect(await passkeyPossible()).toBe(false);
  });
});
