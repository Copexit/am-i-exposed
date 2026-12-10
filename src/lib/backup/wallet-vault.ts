/**
 * Wallet key lock: the raw xpubs/descriptors of wallet bookmarks sealed in one
 * localStorage entry, each bookmark keeping only a placeholder. v2: one random
 * data key seals the body and is wrapped by the password (and passkeys); v1 was
 * sealed directly with the password and migrates on its first unlock.
 * Pure parts here; the bookmark-side operations live in src/hooks/walletVault.ts.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { storage } from "@/lib/platform";
import {
  DEFAULT_ITERATIONS, MAX_ITERATIONS, MIN_ITERATIONS, WrongPasswordError, derivePasswordKey, isSealedEnvelope, newDataKey, newSealKey,
  openJsonKeyed, openJsonWithKey, openWithDek, sealJsonWithKey, sealWithDek, unwrapDataKey, wrapAad, wrapDataKey,
  type DataKey, type SealedEnvelope, type SealKey,
} from "@/lib/crypto/envelope";
import { SIGNER_DEVICES, type SignerDevice } from "@/lib/payjoin/signer";

export const VAULT_KEY = "ami-wallet-vault";
const PREFIX = "wallet-locked:";

export interface PasswordWrap { kind: "password"; kdf: "PBKDF2-SHA256"; iterations: number; salt: string; iv: string; wrapped: string; legacy?: true }
export interface PasskeyWrap { kind: "passkey"; credId: string; prfSalt: string; label: string; createdAt: number; iv: string; wrapped: string }
export interface VaultV2 { format: "am-i-exposed-vault"; v: 2; kid: string; wraps: (PasswordWrap | PasskeyWrap)[]; body: { iv: string; gzip: boolean; ct: string } }
export type StoredVault = SealedEnvelope | VaultV2;

export interface VaultEntry { input: string; label?: string; fingerprint?: string; signer?: SignerDevice; scriptType?: string; network?: string }
/** Sealed contents: placeholder -> entry. */
export type VaultEntries = Record<string, VaultEntry>;
/** @deprecated v1 contents (placeholder -> raw input); goes with the v1 shims in Task 17. */
export type VaultEntriesV1 = Record<string, string>;

/**
 * Stable placeholder for a wallet's input. Hashed with its own domain tag, so
 * it never equals (or shares a prefix with) the saved-scan key `walletKey()`.
 */
export function placeholderFor(input: string): string {
  return PREFIX + bytesToHex(sha256(new TextEncoder().encode(`ami-wallet-lock|${input}`))).slice(0, 16);
}

export const isPlaceholder = (s: string): boolean => /^wallet-locked:[0-9a-f]{16}$/.test(s);

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === "string";
const inRange = (n: unknown) => Number.isInteger(n) && (n as number) >= MIN_ITERATIONS && (n as number) <= MAX_ITERATIONS;

/** Base64 of exactly n bytes, so a malformed wrap is refused before any PBKDF2 run. */
function isB64(x: unknown, n: number): boolean {
  if (!isStr(x) || !/^[A-Za-z0-9+/]*={0,2}$/.test(x)) return false;
  try {
    return atob(x).length === n;
  } catch {
    return false;
  }
}

/** A v1 envelope whose iteration count would also pass openJsonKeyed. */
const isVaultV1 = (x: unknown): x is SealedEnvelope => isSealedEnvelope(x) && inRange(x.iterations);

function isPasswordWrap(w: Record<string, unknown>): boolean {
  return (
    w.kind === "password" && w.kdf === "PBKDF2-SHA256" &&
    // bounded here too, so a stored vault never asks PBKDF2 for an absurd run
    inRange(w.iterations) && isB64(w.salt, 16) && isB64(w.iv, 12) && isB64(w.wrapped, 48) && (w.legacy === undefined || w.legacy === true)
  );
}

function isPasskeyWrap(w: Record<string, unknown>): boolean {
  return w.kind === "passkey" && isStr(w.credId) && isB64(w.prfSalt, 32) && isStr(w.label) && typeof w.createdAt === "number" && isB64(w.iv, 12) && isB64(w.wrapped, 48);
}

/** Exactly one password wrap (the password is always the fallback), zero or more passkey wraps. */
function isVaultV2(x: unknown): x is VaultV2 {
  if (!isObj(x) || x.format !== "am-i-exposed-vault" || x.v !== 2 || !isStr(x.kid) || x.kid === "") return false;
  const b = x.body;
  if (!isObj(b) || !isStr(b.iv) || typeof b.gzip !== "boolean" || !isStr(b.ct)) return false;
  if (!Array.isArray(x.wraps) || !x.wraps.every((w) => isObj(w) && (isPasswordWrap(w) || isPasskeyWrap(w)))) return false;
  return x.wraps.filter((w: Record<string, unknown>) => w.kind === "password").length === 1;
}

/** A stored vault of either version; null when absent, malformed or of an unknown version. */
export function parseVault(raw: string): StoredVault | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  return isVaultV1(v) || isVaultV2(v) ? v : null;
}

/** @deprecated v1 only (the hook's store until Task 17). */
export function parseVaultV1(raw: string): SealedEnvelope | null {
  const v: unknown = JSON.parse(raw);
  return isVaultV1(v) ? v : null;
}

/** The lock is on while a (well-formed) vault is stored. */
export function isLockOn(): boolean {
  try {
    const raw = storage.getItem(VAULT_KEY);
    return raw !== null && parseVault(raw) !== null;
  } catch {
    return false;
  }
}

/** @deprecated v1 seal; Task 17 deletes it. */
export const sealVault = (entries: VaultEntriesV1, k: SealKey): Promise<SealedEnvelope> => sealJsonWithKey({ entries }, k);

/** Raised when the vault decrypts but its content is not a vault. */
export class DamagedVaultError extends Error {
  constructor() {
    super("Malformed wallet vault");
    this.name = "DamagedVaultError";
  }
}

function toEntriesV1(value: { entries?: unknown } | null): VaultEntriesV1 {
  const e = value?.entries;
  if (!isObj(e)) throw new DamagedVaultError();
  return Object.fromEntries(Object.entries(e).filter((x): x is [string, string] => isPlaceholder(x[0]) && typeof x[1] === "string"));
}

/** Placeholder keys with a string `input`; optional fields kept only when well typed. */
function toEntries(value: unknown): VaultEntries {
  const e = isObj(value) ? value.entries : undefined;
  if (!isObj(e)) throw new DamagedVaultError();
  const out: VaultEntries = {};
  for (const [ph, x] of Object.entries(e)) {
    if (!isPlaceholder(ph) || !isObj(x) || !isStr(x.input)) continue;
    const entry: VaultEntry = { input: x.input };
    for (const k of ["label", "fingerprint", "scriptType", "network"] as const) if (isStr(x[k])) entry[k] = x[k];
    const signer = SIGNER_DEVICES.find((d) => d === x.signer);
    if (signer) entry.signer = signer;
    out[ph] = entry;
  }
  return out;
}

const randomB64 = (n: number) => btoa(String.fromCharCode(...globalThis.crypto.getRandomValues(new Uint8Array(n))));

/** A fresh data key wrapped by `kek` (the password key): the raw bytes are zero-filled on every path. */
async function newWrappedKey(kek: CryptoKey): Promise<{ dek: DataKey; iv: string; wrapped: string }> {
  const kid = randomB64(16);
  const { raw, key } = await newDataKey();
  try {
    return { dek: { key, kid }, ...(await wrapDataKey(raw, kek, wrapAad(kid, "password"))) };
  } finally {
    raw.fill(0);
  }
}

async function buildVault(kek: CryptoKey, wrap: Omit<PasswordWrap, "iv" | "wrapped">, entries: VaultEntries): Promise<{ vault: VaultV2; dek: DataKey }> {
  const { dek, iv, wrapped } = await newWrappedKey(kek);
  const empty: VaultV2 = { format: "am-i-exposed-vault", v: 2, kid: dek.kid, wraps: [{ ...wrap, iv, wrapped }], body: { iv: "", gzip: false, ct: "" } };
  return { vault: await sealBody(empty, entries, dek), dek };
}

/** A new v2 vault (fresh salt, data key and kid): only when the lock is turned on. */
export async function newVault(password: string, entries: VaultEntries): Promise<{ vault: VaultV2; dek: DataKey }> {
  const salt = randomB64(16);
  const kek = await derivePasswordKey(password, salt, DEFAULT_ITERATIONS);
  return buildVault(kek, { kind: "password", kdf: "PBKDF2-SHA256", iterations: DEFAULT_ITERATIONS, salt }, entries);
}

/** Re-seal the body under the same data key; kid and wraps are kept as they are. */
export async function sealBody(vault: VaultV2, entries: VaultEntries, dek: DataKey): Promise<VaultV2> {
  if (dek.kid !== vault.kid) throw new Error("Data key belongs to another vault");
  const { iv, gzip, ct } = await sealWithDek(JSON.stringify({ entries }), dek);
  return { ...vault, body: { iv, gzip, ct } };
}

/** WrongPasswordError when the key or the body does not match, DamagedVaultError on a body that is not a vault. */
export async function openBody(vault: VaultV2, dek: DataKey): Promise<VaultEntries> {
  let text: string;
  try {
    text = await openWithDek({ format: "am-i-exposed-dek", v: 1, kid: vault.kid, ...vault.body }, dek);
  } catch (e) {
    throw e instanceof WrongPasswordError ? e : new DamagedVaultError();
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DamagedVaultError();
  }
  return toEntries(value);
}

/**
 * Password unlock of either version; a v1 vault comes back migrated (not yet stored):
 * the key derived from the v1 salt becomes the password KEK (no second PBKDF2 run),
 * its wrap keeps the v1 salt and iterations and is marked legacy.
 * Throws WrongPasswordError on a wrong password, DamagedVaultError on a malformed vault.
 */
export async function openVault(v: StoredVault, password: string): Promise<{ vault: VaultV2; dek: DataKey; entries: VaultEntries; migrated: boolean }> {
  if (isSealedEnvelope(v)) {
    const { entries: v1, sealKey } = await damagedUnlessWrongPassword(openVaultV1(v, password));
    const entries: VaultEntries = Object.fromEntries(Object.entries(v1).map(([ph, input]) => [ph, { input }]));
    const wrap = { kind: "password", kdf: "PBKDF2-SHA256", iterations: sealKey.iterations, salt: sealKey.salt, legacy: true } as const;
    const { vault, dek } = await buildVault(sealKey.key, wrap, entries);
    return { vault, dek, entries, migrated: true };
  }
  if (!isVaultV2(v)) throw new DamagedVaultError();
  const pw = v.wraps.find((w): w is PasswordWrap => w.kind === "password")!;
  const key = await damagedUnlessWrongPassword(derivePasswordKey(password, pw.salt, pw.iterations).then((kek) => unwrapDataKey(pw, kek, wrapAad(v.kid, "password"))));
  const dek: DataKey = { key, kid: v.kid };
  // the unwrap proved the password: any body failure from here on is damage
  const entries = await openBody(v, dek).catch(() => { throw new DamagedVaultError(); });
  return { vault: v, dek, entries, migrated: false };
}

/** WrongPasswordError passes through; any other failure to open is a damaged vault. */
const damagedUnlessWrongPassword = <T>(p: Promise<T>): Promise<T> =>
  p.catch((e: unknown) => { throw e instanceof WrongPasswordError || e instanceof DamagedVaultError ? e : new DamagedVaultError(); });

/** @deprecated v1 key (fresh salt); Task 17 deletes it. */
export const newVaultKey = (password: string): Promise<SealKey> => newSealKey(password);

/** @deprecated v1 open (the hook until Task 17). Throws WrongPasswordError / DamagedVaultError. */
export async function openVaultV1(env: SealedEnvelope, password: string): Promise<{ entries: VaultEntriesV1; sealKey: SealKey }> {
  const { value, sealKey } = await openJsonKeyed<{ entries?: unknown } | null>(env, password);
  return { entries: toEntriesV1(value), sealKey };
}

/** @deprecated v1: open another vault sealed under the same key; WrongPasswordError otherwise. Task 17 deletes it. */
export async function openVaultWithKey(env: SealedEnvelope, k: SealKey): Promise<VaultEntriesV1> {
  return toEntriesV1(await openJsonWithKey<{ entries?: unknown } | null>(env, k));
}
