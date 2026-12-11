/**
 * The one-time "Receive with Payjoin" consent per wallet (spec section 9), kept under
 * `ami-payjoin-receive-<walletId>` (the psbt-builder reservation id, like the signer answer).
 * In the apps it lives in the encrypted store (platform.ts SECURE_LOCAL_PREFIXES).
 */
import { storage } from "@/lib/platform";

const key = (walletId: string) => `ami-payjoin-receive-${walletId}`;

export function getReceiveConsent(walletId: string): boolean {
  try { return storage.getItem(key(walletId)) === "1"; } catch { return false; }
}

export function setReceiveConsent(walletId: string, on: boolean): void {
  try {
    if (on) storage.setItem(key(walletId), "1");
    else storage.removeItem(key(walletId));
  } catch { /* storage off: asked again next time */ }
}
