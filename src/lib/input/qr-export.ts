/**
 * Animated-QR encoders for sending a PSBT to a signer: UR `crypto-psbt`
 * (BCR-2020-005 fountain parts: Keystone, Passport, Jade, SeedSigner, Sparrow)
 * and BBQr (Coldcard Q). Both are uppercase so the QR uses alphanumeric mode.
 * The matching decoders live in ./ur and ./bbqr.
 */
import { base32 } from "@scure/base";
import { crc32 } from "./ur/crc32";
import { WORDS } from "./ur/bytewords";
import { chooseFragments } from "./ur/fountain";

// ---------- CBOR (the subset UR needs: uint, bytes, array) ----------

function cborHead(major: number, n: number): number[] {
  const m = major << 5;
  if (n < 24) return [m | n];
  if (n < 0x100) return [m | 24, n];
  if (n < 0x10000) return [m | 25, n >> 8, n & 0xff];
  return [m | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}
const cborBytes = (b: Uint8Array) => Uint8Array.from([...cborHead(2, b.length), ...b]);
const cborUint = (n: number) => Uint8Array.from(cborHead(0, n));
const cborArray = (items: Uint8Array[]) => Uint8Array.from([...cborHead(4, items.length), ...items.flatMap(i => [...i])]);

// ---------- UR ----------

/** Minimal bytewords (first and last letter of each word) with the CRC32 appended. */
function minimalBytewords(data: Uint8Array): string {
  const sum = crc32(data);
  const all = [...data, (sum >>> 24) & 0xff, (sum >>> 16) & 0xff, (sum >>> 8) & 0xff, sum & 0xff];
  return all.map(b => WORDS[b]![0]! + WORDS[b]![3]!).join("");
}

/**
 * UR parts for a PSBT. One part when it fits in `maxFragment` bytes; otherwise
 * `part(n)` for n = 1, 2, ... : the first seqLen parts are the plain fragments,
 * later ones fountain mixes (any seqLen-ish of them rebuild the message).
 */
export function urPsbt(psbt: Uint8Array, maxFragment = 200): { seqLen: number; part: (n: number) => string } {
  const message = cborBytes(psbt);
  if (message.length <= maxFragment) {
    const single = `UR:CRYPTO-PSBT/${minimalBytewords(message).toUpperCase()}`;
    return { seqLen: 1, part: () => single };
  }
  const seqLen = Math.ceil(message.length / maxFragment);
  const fragLen = Math.ceil(message.length / seqLen);
  const padded = new Uint8Array(seqLen * fragLen);
  padded.set(message);
  const frags = Array.from({ length: seqLen }, (_, i) => padded.subarray(i * fragLen, (i + 1) * fragLen));
  const checksum = crc32(message);
  return {
    seqLen,
    part(n: number) {
      const mixed = new Uint8Array(fragLen);
      for (const i of chooseFragments(n, seqLen, checksum)) for (let j = 0; j < fragLen; j++) mixed[j]! ^= frags[i]![j]!;
      const body = cborArray([cborUint(n), cborUint(seqLen), cborUint(message.length), cborUint(checksum), cborBytes(mixed)]);
      return `UR:CRYPTO-PSBT/${n}-${seqLen}/${minimalBytewords(body).toUpperCase()}`;
    },
  };
}

// ---------- BBQr ----------

const b36 = (n: number) => n.toString(36).toUpperCase().padStart(2, "0");

/**
 * BBQr parts ("B$2P..." = base32, PSBT). Base32 without compression: every
 * Coldcard decodes it (its deflate window is limited, and PSBTs barely compress).
 * Each part's body is a multiple of 8 base32 characters (whole 5-byte groups).
 */
export function bbqrPsbt(psbt: Uint8Array, maxChars = 600): string[] {
  const body = base32.encode(psbt).replace(/=+$/, "");
  const count = Math.ceil(body.length / maxChars);
  if (count > 1295) throw new Error("PSBT too large for BBQr");
  const size = Math.ceil(body.length / count / 8) * 8;
  return Array.from({ length: count }, (_, i) => `B$2P${b36(count)}${b36(i)}${body.slice(i * size, (i + 1) * size)}`);
}
