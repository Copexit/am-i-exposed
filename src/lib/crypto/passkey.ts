/**
 * Passkey unlock (WebAuthn PRF): a passkey's PRF output, run through HKDF,
 * is a KEK that wraps the vault's data key beside the password wrap.
 * The PRF output is only HKDF input; it is never stored or returned.
 */

import type { PasskeyWrap } from "@/lib/backup/wallet-vault";
import { unwrapDataKey, wrapAad, wrapDataKey } from "./envelope";

export class PasskeyError extends Error {
  constructor(readonly code: "cancelled" | "no-prf" | "bad-tag" | "unavailable") {
    super(`Passkey: ${code}`);
    this.name = "PasskeyError";
  }
}

/** Members newer than (or missing from) lib.dom, all optional. */
interface PkcStatics {
  getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>;
  signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void>;
}
const pkc = () => (globalThis as { PublicKeyCredential?: PkcStatics }).PublicKeyCredential;

const random = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

/** Standard padded base64, as the vault's validators expect. */
function toB64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}
/** Decodes base64url (credential ids) and standard base64 (salts) alike. */
function fromB64u(s: string): Uint8Array<ArrayBuffer> {
  try {
    return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  } catch {
    throw new PasskeyError("unavailable");
  }
}

export async function passkeyPossible(): Promise<boolean> {
  // Web only: the apps use their own store and app lock.
  if (process.env.NEXT_PUBLIC_DESKTOP === "1" || !globalThis.isSecureContext || !pkc()) return false;
  try {
    const caps = await pkc()?.getClientCapabilities?.();
    return caps?.["extension:prf"] !== false;
  } catch {
    return true; // capability unknown: offered, then verified on creation
  }
}

/** Runs a credentials call, mapping a dismissed prompt to "cancelled" and other failures to "unavailable". */
async function ask(p: () => Promise<Credential | null>): Promise<PublicKeyCredential> {
  let cred: Credential | null;
  try {
    cred = await p();
  } catch (e) {
    const name = e instanceof DOMException ? e.name : "";
    throw new PasskeyError(name === "NotAllowedError" || name === "AbortError" ? "cancelled" : "unavailable");
  }
  if (!cred) throw new PasskeyError("cancelled");
  return cred as PublicKeyCredential;
}

/** HKDF-SHA256 over the PRF output, bound to the credential id. Zero-fills the PRF output. */
async function kekFrom(prf: BufferSource, credId: string): Promise<CryptoKey> {
  const ikm = prf instanceof ArrayBuffer ? new Uint8Array(prf) : new Uint8Array(prf.buffer, prf.byteOffset, prf.byteLength);
  try {
    const base = await globalThis.crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
    return await globalThis.crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("ami-vault-v2|passkey|" + credId) },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    ikm.fill(0);
  }
}

/** Creates a passkey and wraps the raw data key under its PRF. No wrap comes back unless PRF worked. */
export async function createPasskeyWrap(raw: Uint8Array, kid: string, label: string): Promise<PasskeyWrap> {
  const prfSalt = random(32);
  const cred = await ask(() => navigator.credentials.create({
    publicKey: {
      rp: { name: "am-i.exposed" },
      user: { id: random(16), name: "Wallet lock", displayName: "am-i.exposed wallet lock" },
      challenge: random(32),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
      extensions: { prf: { eval: { first: prfSalt } } },
    },
  }));
  const credId = cred.id;
  try {
    const ext = cred.getClientExtensionResults().prf;
    let first = ext?.results?.first;
    if (!first && ext?.enabled) {
      const got = await ask(() => navigator.credentials.get({
        publicKey: {
          challenge: random(32),
          allowCredentials: [{ id: cred.rawId, type: "public-key" }],
          userVerification: "required",
          extensions: { prf: { eval: { first: prfSalt } } },
        },
      }));
      first = got.getClientExtensionResults().prf?.results?.first;
    }
    if (!first) throw new PasskeyError("no-prf");
    const w = await wrapDataKey(raw, await kekFrom(first, credId), wrapAad(kid, "passkey"));
    return { kind: "passkey", credId, prfSalt: toB64(prfSalt), label, createdAt: Date.now(), ...w };
  } catch (e) {
    // The new credential is useless without a wrap: let its password manager drop it.
    await signalUnknownPasskey(credId);
    throw e;
  }
}

/** Whether signalUnknownPasskey can reach the password manager here (else the copy says to delete the passkey by hand). */
export const canSignalUnknownPasskey = (): boolean => typeof pkc()?.signalUnknownCredential === "function";

/** Best effort: tells the passkey's password manager the credential is no longer used here (where supported). Never throws. */
export async function signalUnknownPasskey(credId: string): Promise<void> {
  try {
    await pkc()?.signalUnknownCredential?.({ rpId: location.hostname, credentialId: credId });
  } catch {
    // unsupported or refused: nothing more to do
  }
}

/** One get() over every stored passkey; the credential the user picks selects its wrap. */
export async function unwrapWithPasskey(wraps: PasskeyWrap[], kid: string): Promise<CryptoKey> {
  if (wraps.length === 0) throw new PasskeyError("unavailable");
  const cred = await ask(() => navigator.credentials.get({
    publicKey: {
      challenge: random(32),
      allowCredentials: wraps.map((w) => ({ id: fromB64u(w.credId), type: "public-key" as const })),
      userVerification: "required",
      extensions: { prf: { evalByCredential: Object.fromEntries(wraps.map((w) => [w.credId, { first: fromB64u(w.prfSalt) }])) } },
    },
  }));
  const w = wraps.find((x) => x.credId === cred.id);
  if (!w) throw new PasskeyError("unavailable");
  const first = cred.getClientExtensionResults().prf?.results?.first;
  if (!first) throw new PasskeyError("no-prf");
  try {
    return await unwrapDataKey(w, await kekFrom(first, w.credId), wrapAad(kid, "passkey"));
  } catch {
    throw new PasskeyError("bad-tag");
  }
}
