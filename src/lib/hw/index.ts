/**
 * USB hardware wallets in the desktop app (src-tauri/src/hw.rs). Outside the desktop
 * app every call rejects with HwError("unsupported"); on the website the Tauri import is
 * dropped at build time.
 */
import * as btc from "@scure/btc-signer";
import { createBase58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { ScriptType } from "@/lib/bitcoin/descriptor";

// Inlined per module, not imported: Turbopack folds the env checks here
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

/** USB signing is offered: the desktop app only */
export const HW_AVAILABLE = IS_NATIVE && !IS_MOBILE_APP;

export const HW_CODES = ["not-found", "locked", "busy", "rejected", "unsupported", "transport", "wrong-network", "account-path", "mismatch", "invalid"] as const;
export type HwCode = (typeof HW_CODES)[number];

export class HwError extends Error {
  constructor(readonly code: HwCode) {
    super(code);
    this.name = "HwError";
  }
}

export interface HwDevice {
  /** Discovery path, passed back to the other calls */
  id: string;
  /** bitbox02, coldcard, keepkey, ledger, specter, trezor */
  kind: string;
  model: string;
  label: string;
  needsUnlock: boolean;
}

async function call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!HW_AVAILABLE) throw new HwError("unsupported");
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new HwError(HW_CODES.find((c) => c === e) ?? "transport");
  }
}

export const hwList = () => call<HwDevice[]>("hw_list");
/** 8 hex characters, lowercase */
export const hwFingerprint = (id: string, network: BitcoinNetwork) => call<string>("hw_fingerprint", { id, network });
export const hwXpub = (id: string, path: string, network: BitcoinNetwork) => call<string>("hw_xpub", { id, path, network });
/** The device's signed PSBT, base64. `fingerprint`: the one read and checked; another device refuses with "mismatch". */
export const hwSignPsbt = (id: string, psbtBase64: string, network: BitcoinNetwork, fingerprint: string) =>
  call<string>("hw_sign_psbt", { id, psbtBase64, network, fingerprint });
/** Shows the address at `path` (account path + /0/index) on the device and returns the address it derived. Another wallet's device refuses with "mismatch". */
export const hwDisplayAddress = (id: string, path: string, scriptType: ScriptType, network: BitcoinNetwork, fingerprint: string) =>
  call<string>("hw_display_address", { id, path, scriptType, network, fingerprint });
/** A BitBox02 shows a pairing code on every opening; the same code arrives here to compare. Returns the unsubscribe. */
export async function onPairingCode(cb: (code: string) => void): Promise<() => void> {
  if (!HW_AVAILABLE) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<string>("hw-pairing-code", (e) => cb(e.payload));
}

const b58c = createBase58check(sha256);
const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Same key and chain code, whatever the version bytes (xpub/zpub/tpub/vpub...) */
export function sameXpub(extended: string, key: { publicKey: Uint8Array | null; chainCode: Uint8Array | null }): boolean {
  try {
    const b = b58c.decode(extended.trim());
    if (b.length !== 78 || !key.publicKey || !key.chainCode) return false;
    return equalBytes(b.slice(13, 45), key.chainCode) && equalBytes(b.slice(45, 78), key.publicKey);
  } catch {
    return false;
  }
}

/** The master fingerprints the PSBT's inputs are derived from (8 hex, lowercase), the device must hold one of them. */
export function psbtFingerprints(psbt: Uint8Array): string[] {
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  const out = new Set<string>();
  try {
    const tx = btc.Transaction.fromPSBT(psbt, { allowUnknownInputs: true, allowUnknownOutputs: true });
    for (let i = 0; i < tx.inputsLength; i++) {
      const input = tx.getInput(i);
      for (const [, d] of input.bip32Derivation ?? []) out.add(hex(d.fingerprint));
      for (const [, d] of input.tapBip32Derivation ?? []) out.add(hex(d.der.fingerprint));
    }
  } catch { /* unreadable: no expectation, the signed copy is still checked */ }
  return [...out];
}
