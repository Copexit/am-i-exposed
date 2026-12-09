import { describe, it, expect } from "vitest";
import { URDecoder } from "@ngraveio/bc-ur";
import { CryptoPSBT } from "@keystonehq/bc-ur-registry";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { bbqrPsbt, urPsbt } from "../qr-export";
import { QrAssembler } from "../qr-assembler";

const psbt = (n: number) => Uint8Array.from([0x70, 0x73, 0x62, 0x74, 0xff, ...Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff)]);

async function assemble(frames: string[]) {
  const a = new QrAssembler();
  let last;
  for (const f of frames) {
    last = await a.push(f);
    if (last.kind === "done") break;
  }
  return last;
}

describe("qr-export", () => {
  it("UR: one part for a small PSBT, decoded by the app's scanner", async () => {
    const p = psbt(60);
    const ur = urPsbt(p);
    expect(ur.seqLen).toBe(1);
    expect(ur.part(1)).toMatch(/^UR:CRYPTO-PSBT\/[A-Z]+$/);
    expect(await assemble([ur.part(1)])).toEqual({ kind: "done", payload: bytesToHex(p) });
  });

  it("UR: fountain parts rebuild the PSBT even with frames missed", async () => {
    const p = psbt(1500);
    const ur = urPsbt(p, 100);
    expect(ur.seqLen).toBeGreaterThan(10);
    // Every third plain frame missed, then mixed parts fill the gaps.
    const frames = Array.from({ length: ur.seqLen * 3 }, (_, i) => i + 1).filter(n => n > ur.seqLen || n % 3 !== 0).map(n => ur.part(n));
    expect(await assemble(frames)).toEqual({ kind: "done", payload: bytesToHex(p) });
  });

  it("UR: the reference decoder (bc-ur) reads the parts as crypto-psbt", () => {
    const p = psbt(900);
    const ur = urPsbt(p, 120);
    const d = new URDecoder();
    for (let n = 1; !d.isComplete() && n < 200; n++) d.receivePart(ur.part(n).toLowerCase());
    expect(d.isSuccess()).toBe(true);
    const decoded = CryptoPSBT.fromCBOR(d.resultUR().cbor).getPSBT();
    expect(bytesToHex(new Uint8Array(decoded))).toBe(bytesToHex(p));
  });

  it("BBQr: parts in any order decode to the PSBT", async () => {
    const p = psbt(1000);
    const parts = bbqrPsbt(p, 400);
    expect(parts.length).toBe(Math.ceil(Math.ceil((p.length * 8) / 5) / 400));
    for (const part of parts) expect(part).toMatch(/^B\$2P[0-9A-Z]{4}[A-Z2-7]+$/);
    expect(await assemble([...parts].reverse())).toEqual({ kind: "done", payload: bytesToHex(p) });
    expect(await assemble(bbqrPsbt(psbt(30)))).toEqual({ kind: "done", payload: bytesToHex(psbt(30)) });
  });
});
