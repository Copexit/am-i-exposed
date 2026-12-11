export interface SealedEnvelope {
  format: "am-i-exposed-sealed";
  v: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  salt: string;
  iv: string;
  gzip: boolean;
  ct: string;
}

export class WrongPasswordError extends Error {
  constructor() {
    super("Wrong password");
    this.name = "WrongPasswordError";
  }
}

export const DEFAULT_ITERATIONS = 600000;
export const MIN_ITERATIONS = 100000;
export const MAX_ITERATIONS = 10000000;

export function isSealedEnvelope(x: unknown): x is SealedEnvelope {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Record<string, unknown>;
  return (
    e.format === "am-i-exposed-sealed" &&
    e.v === 1 &&
    e.kdf === "PBKDF2-SHA256" &&
    typeof e.iterations === "number" &&
    Number.isInteger(e.iterations) &&
    typeof e.salt === "string" &&
    typeof e.iv === "string" &&
    typeof e.gzip === "boolean" &&
    typeof e.ct === "string"
  );
}

function toB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function fromB64(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function pipe(
  data: Uint8Array<ArrayBuffer>,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Response(data).body!.pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

async function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const subtle = globalThis.crypto.subtle;
  // NFC: the same password typed on another OS (which may compose accents differently) opens the file
  const base = await subtle.importKey("raw", new TextEncoder().encode(password.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** A derived, non-extractable AES-GCM key and the salt/params it came from: re-seals without the password. */
export interface SealKey {
  key: CryptoKey;
  salt: string;
  iterations: number;
}

/** A fresh key (new random salt) for a password. */
export async function newSealKey(password: string, opts?: { iterations?: number }): Promise<SealKey> {
  const iterations = opts?.iterations ?? DEFAULT_ITERATIONS;
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return { key: await deriveKey(password, salt, iterations), salt: toB64(salt), iterations };
}

/** Seal with an existing key: same salt and params, fresh random IV (fine for the few seals one key does). */
export async function sealJsonWithKey(value: unknown, k: SealKey): Promise<SealedEnvelope> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  let data: Uint8Array<ArrayBuffer> = new TextEncoder().encode(JSON.stringify(value));
  const gzip = typeof CompressionStream !== "undefined";
  if (gzip) data = await pipe(data, new CompressionStream("gzip"));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, k.key, data));
  return {
    format: "am-i-exposed-sealed",
    v: 1,
    kdf: "PBKDF2-SHA256",
    iterations: k.iterations,
    salt: k.salt,
    iv: toB64(iv),
    gzip,
    ct: toB64(ct),
  };
}

export async function sealJson(
  value: unknown,
  password: string,
  opts?: { iterations?: number },
): Promise<SealedEnvelope> {
  return sealJsonWithKey(value, await newSealKey(password, opts));
}

function checkEnvelope(env: SealedEnvelope): void {
  if (!isSealedEnvelope(env)) throw new Error("Invalid sealed file");
  if (env.iterations < MIN_ITERATIONS || env.iterations > MAX_ITERATIONS) {
    throw new Error("Invalid sealed file: iteration count out of range");
  }
}

function decodeB64(b64: string, len?: number): Uint8Array<ArrayBuffer> {
  let out: Uint8Array<ArrayBuffer>;
  try {
    out = fromB64(b64);
  } catch {
    throw new Error("Invalid sealed file: bad encoding");
  }
  if (len !== undefined && out.length !== len) throw new Error("Invalid sealed file: bad salt or iv");
  return out;
}

async function decryptWith<T>(env: SealedEnvelope, key: CryptoKey): Promise<T> {
  const iv = decodeB64(env.iv, 12);
  const ct = decodeB64(env.ct);
  let plain: Uint8Array<ArrayBuffer>;
  try {
    plain = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct));
  } catch {
    throw new WrongPasswordError();
  }
  try {
    if (env.gzip) plain = await pipe(plain, new DecompressionStream("gzip"));
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  } catch {
    throw new Error("Sealed file content is malformed");
  }
}

/** Open and also return the derived key, so the caller can re-seal without keeping the password. */
export async function openJsonKeyed<T = unknown>(env: SealedEnvelope, password: string): Promise<{ value: T; sealKey: SealKey }> {
  checkEnvelope(env);
  const salt = decodeB64(env.salt, 16);
  decodeB64(env.iv, 12);
  const key = await deriveKey(password, salt, env.iterations);
  return { value: await decryptWith<T>(env, key), sealKey: { key, salt: env.salt, iterations: env.iterations } };
}

/** Open with a key from openJsonKeyed/newSealKey: only envelopes sealed under the same salt and params (else WrongPasswordError). */
export async function openJsonWithKey<T = unknown>(env: SealedEnvelope, k: SealKey): Promise<T> {
  checkEnvelope(env);
  if (env.salt !== k.salt || env.iterations !== k.iterations) throw new WrongPasswordError();
  return decryptWith<T>(env, k.key);
}

export async function openJson<T = unknown>(env: SealedEnvelope, password: string): Promise<T> {
  return (await openJsonKeyed<T>(env, password)).value;
}

// Data keys: a random AES-GCM key encrypts the saved wallets; password or passkey KEKs wrap its raw bytes.

/** A non-extractable AES-GCM-256 data key and the vault id it belongs to. */
export interface DataKey {
  key: CryptoKey;
  kid: string;
}

export interface DekSealed {
  format: "am-i-exposed-dek";
  v: 1;
  kid: string;
  iv: string;
  gzip: boolean;
  ct: string;
}

/** AAD of a wrap: binds it to its vault and to the kind of KEK. */
export const wrapAad = (kid: string, kind: "password" | "passkey") => `ami-vault-v2|${kid}|${kind}`;

function importDataKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** 32 random bytes and their non-extractable key. The caller zero-fills raw once it is wrapped. */
export async function newDataKey(): Promise<{ raw: Uint8Array; key: CryptoKey }> {
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(32));
  try {
    return { raw, key: await importDataKey(raw) };
  } catch (e) {
    raw.fill(0);
    throw e;
  }
}

export async function derivePasswordKey(password: string, saltB64: string, iterations: number): Promise<CryptoKey> {
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error("Invalid iteration count");
  }
  return deriveKey(password, decodeB64(saltB64, 16), iterations);
}

/** AES-GCM over the 32 raw bytes with the AAD: 48 bytes out (key + tag). */
export async function wrapDataKey(raw: Uint8Array, kek: CryptoKey, aad: string): Promise<{ iv: string; wrapped: string }> {
  if (raw.length !== 32) throw new Error("Data key must be 32 bytes");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const copy = new Uint8Array(raw); // ArrayBuffer-backed for WebCrypto typing; zero-filled below
  try {
    const wrapped = await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
      kek,
      copy,
    );
    return { iv: toB64(iv), wrapped: toB64(new Uint8Array(wrapped)) };
  } finally {
    copy.fill(0);
  }
}

/** The 32 raw bytes of a wrap (caller zero-fills). WrongPasswordError on a bad tag; a malformed iv or wrap throws a plain Error. */
export async function unwrapRawDataKey(w: { iv: string; wrapped: string }, kek: CryptoKey, aad: string): Promise<Uint8Array<ArrayBuffer>> {
  const iv = decodeB64(w.iv, 12);
  const ct = decodeB64(w.wrapped, 48);
  try {
    return new Uint8Array(
      await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) }, kek, ct),
    );
  } catch {
    throw new WrongPasswordError();
  }
}

export async function unwrapDataKey(w: { iv: string; wrapped: string }, kek: CryptoKey, aad: string): Promise<CryptoKey> {
  const raw = await unwrapRawDataKey(w, kek, aad);
  try {
    return await importDataKey(raw);
  } finally {
    raw.fill(0);
  }
}

export function isDekSealed(x: unknown): x is DekSealed {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Record<string, unknown>;
  return (
    e.format === "am-i-exposed-dek" &&
    e.v === 1 &&
    typeof e.kid === "string" &&
    typeof e.iv === "string" &&
    typeof e.gzip === "boolean" &&
    typeof e.ct === "string"
  );
}

/** AAD of a sealed record: authenticates its kid and gzip flag. */
const dekAad = (kid: string, gzip: boolean) => new TextEncoder().encode(`ami-dek-v1|${kid}|${gzip ? 1 : 0}`);

export async function sealWithDek(text: string, dek: DataKey): Promise<DekSealed> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  let data: Uint8Array<ArrayBuffer> = new TextEncoder().encode(text);
  const gzip = typeof CompressionStream !== "undefined";
  if (gzip) data = await pipe(data, new CompressionStream("gzip"));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: dekAad(dek.kid, gzip) }, dek.key, data));
  return { format: "am-i-exposed-dek", v: 1, kid: dek.kid, iv: toB64(iv), gzip, ct: toB64(ct) };
}

export async function openWithDek(s: DekSealed, dek: DataKey): Promise<string> {
  if (!isDekSealed(s)) throw new Error("Invalid sealed record");
  if (s.kid !== dek.kid) throw new WrongPasswordError();
  const iv = decodeB64(s.iv, 12);
  const ct = decodeB64(s.ct);
  let plain: Uint8Array<ArrayBuffer>;
  try {
    plain = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: dekAad(s.kid, s.gzip) }, dek.key, ct));
  } catch {
    throw new WrongPasswordError();
  }
  try {
    if (s.gzip) plain = await pipe(plain, new DecompressionStream("gzip"));
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    throw new Error("Sealed record content is malformed");
  }
}
