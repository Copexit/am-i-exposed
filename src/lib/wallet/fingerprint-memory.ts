/**
 * A bare xpub's master fingerprint remembered without a bookmark: under
 * `ami-fingerprint-<id>`, where id is the wallet lock's placeholder hash of the
 * scanned input (never the input itself), so a locked bookmark can still find
 * and delete its entry. In the apps it lives in the encrypted store (platform.ts
 * SECURE_LOCAL_PREFIXES). While the wallet lock is on nothing is stored: the
 * fingerprint stays in this session's memory only.
 */
import { storage } from "@/lib/platform";
import { isLockOn, isPlaceholder, placeholderFor } from "@/lib/backup/wallet-vault";
import { isFingerprint } from "@/lib/wallet/psbt-builder";

export const FINGERPRINT_PREFIX = "ami-fingerprint-";
/** The id of a scanned input, or of a locked bookmark's placeholder */
const idOf = (inputOrPlaceholder: string) =>
  (isPlaceholder(inputOrPlaceholder) ? inputOrPlaceholder : placeholderFor(inputOrPlaceholder)).slice("wallet-locked:".length);
export const fingerprintStorageKey = (input: string) => FINGERPRINT_PREFIX + idOf(input);

const session = new Map<string, string>();
/** Account paths confirmed at import, same ids: session memory only (a bookmark or vault entry keeps the stored copy) */
const paths = new Map<string, string>();

export function primeAccountPath(input: string, path: string): void {
  paths.set(idOf(input), path);
}

export function sessionAccountPath(input: string): string | null {
  return paths.get(idOf(input)) ?? null;
}

/** Lock now and Forgot password: the vault's fingerprints and paths leave memory too. */
export function clearFingerprintMemory(): void {
  session.clear();
  paths.clear();
}

/** Remembered in memory (lock on) or in the fallback entry; null when neither. */
export function storedFingerprint(input: string): string | null {
  const mem = session.get(idOf(input));
  if (mem) return mem;
  try {
    const v = storage.getItem(fingerprintStorageKey(input));
    return v && isFingerprint(v) ? v : null;
  } catch {
    return null;
  }
}

/** Session memory only, whatever the lock state (a vault entry's fingerprint at unlock, a key moved out of storage). */
export function primeFingerprint(input: string, fingerprint: string): void {
  session.set(idOf(input), fingerprint);
}

/** Session memory while the wallet lock is on; returns true when it took the value (nothing persisted). */
export function keepInSessionIfLocked(input: string, fingerprint: string): boolean {
  if (!isLockOn()) return false;
  primeFingerprint(input, fingerprint);
  return true;
}

export function storeFingerprint(input: string, fingerprint: string): void {
  try { storage.setItem(fingerprintStorageKey(input), fingerprint); } catch { /* storage off or locked: asked again next time */ }
}

/** Deletes the fallback entry and the session copy (bookmark removed, or moved onto the bookmark). */
export function forgetFingerprint(inputOrPlaceholder: string): void {
  session.delete(idOf(inputOrPlaceholder));
  paths.delete(idOf(inputOrPlaceholder));
  try { storage.removeItem(fingerprintStorageKey(inputOrPlaceholder)); } catch { /* storage unavailable */ }
}
