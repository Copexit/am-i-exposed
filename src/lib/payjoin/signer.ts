/**
 * Which device signs for a wallet (spec section 4): asked once per wallet, kept in
 * localStorage under `ami-signer-<walletId>` (the psbt-builder reservation id, so the
 * answer follows the key, not the backend). In the apps it lives in the encrypted store
 * (platform.ts SECURE_LOCAL_PREFIXES), like the saved wallets it describes.
 */
import { storage } from "@/lib/platform";

export const SIGNER_DEVICES = ["ledger", "coldcard", "jade", "keepkey", "keystone", "passport", "seedsigner", "software", "trezor", "bitbox02", "other"] as const;
export type SignerDevice = (typeof SIGNER_DEVICES)[number];

const key = (walletId: string) => `ami-signer-${walletId}`;

export function getSigner(walletId: string): SignerDevice | null {
  try {
    const v = storage.getItem(key(walletId));
    return SIGNER_DEVICES.find((d) => d === v) ?? null;
  } catch {
    return null;
  }
}

export function setSigner(walletId: string, d: SignerDevice): void {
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
