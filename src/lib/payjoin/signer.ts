/**
 * Which device signs for a wallet (spec section 4): asked once per wallet, kept in
 * localStorage under `ami-signer-<walletId>` (the psbt-builder reservation id, so the
 * answer follows the key, not the backend). In the apps it lives in the encrypted store
 * (platform.ts SECURE_LOCAL_PREFIXES), like the saved wallets it describes.
 * While the wallet lock is on nothing is stored here: the answer stays in this
 * tab's memory and (for a locked wallet) in its vault entry.
 */
import { storage } from "@/lib/platform";
import { isLockOn } from "@/lib/backup/wallet-vault";

export const SIGNER_DEVICES = ["ledger", "coldcard", "jade", "keepkey", "keystone", "passport", "seedsigner", "software", "trezor", "bitbox02", "other"] as const;
export type SignerDevice = (typeof SIGNER_DEVICES)[number];

export const SIGNER_PREFIX = "ami-signer-";
const key = (walletId: string) => SIGNER_PREFIX + walletId;
const memory = new Map<string, SignerDevice>();
/** Answers for "Only this session" wallets: never written to storage, not even when the lock is turned off */
const sessionOnly = new Set<string>();

export function getSigner(walletId: string): SignerDevice | null {
  const m = memory.get(walletId);
  if (m) return m;
  try {
    const v = storage.getItem(key(walletId));
    return SIGNER_DEVICES.find((d) => d === v) ?? null;
  } catch {
    return null;
  }
}

/**
 * Memory only (the vault's answers at unlock, keys moved out of storage by the lock).
 * `session`: a session-only wallet's answer, which storeSignerMemory never stores.
 */
export function primeSigner(walletId: string, d: SignerDevice, { session = false }: { session?: boolean } = {}): void {
  memory.set(walletId, d);
  if (session) sessionOnly.add(walletId);
  else sessionOnly.delete(walletId);
}

/** Lock now and Forgot password: the answers held in memory go (stored ones stay). */
export function clearSignerMemory(): void {
  memory.clear();
  sessionOnly.clear();
}

/** Lock turned off: every answer kept in memory goes back to storage (bare xpubs without a vault entry included), session-only ones excepted. */
export function storeSignerMemory(): void {
  for (const [id, d] of [...memory]) if (!sessionOnly.has(id)) setSigner(id, d);
}

export function setSigner(walletId: string, d: SignerDevice): void {
  if (isLockOn()) return primeSigner(walletId, d);
  memory.delete(walletId);
  sessionOnly.delete(walletId);
  try { storage.setItem(key(walletId), d); } catch { /* storage off: asked again next time */ }
}

/** Trezor and BitBox02 refuse to sign with foreign inputs; Keystone, Passport, SeedSigner and unnamed devices are untested. */
export function signerSupport(d: SignerDevice): "ok" | "unverified" | "blocked" {
  if (d === "trezor" || d === "bitbox02") return "blocked";
  if (d === "keystone" || d === "passport" || d === "seedsigner" || d === "other") return "unverified";
  return "ok";
}

const compatKey = (walletId: string) => `ami-signer-compat-${walletId}`;

/** The device refused the plain receive PSBT once: the sign screen then exports the compatibility copy (receive spec section 6). */
export function getSignerCompat(walletId: string): boolean {
  try { return storage.getItem(compatKey(walletId)) === "1"; } catch { return false; }
}

export function setSignerCompat(walletId: string): void {
  try { storage.setItem(compatKey(walletId), "1"); } catch { /* storage off: asked again next time */ }
}
