import type { MempoolTransaction } from "@/lib/api/types";

/** Who a tx input/output belongs to, as claimed by the viewer (never inferred). */
export type Party = "s" | "r";

export interface PayjoinClaim { inputs: Party[]; outputs: Party[] }

export interface PayjoinNet {
  senderIn: number; senderBack: number; senderNet: number;
  recipientIn: number; recipientOut: number; recipientNet: number;
  fee: number;
}

const CLAIM_RE = /^1:([sr]+):([sr]+)$/;

/** Parses `1:<in>:<out>` (lowercase s/r); null unless lengths match and inputs hold both parties. */
export function parsePayjoinClaim(value: string | null, nIn: number, nOut: number): PayjoinClaim | null {
  const m = value ? CLAIM_RE.exec(value) : null;
  if (!m) return null;
  const i = m[1] ?? "", o = m[2] ?? "";
  if (i.length !== nIn || o.length !== nOut || !i.includes("s") || !i.includes("r")) return null;
  return { inputs: [...i] as Party[], outputs: [...o] as Party[] };
}

export function formatPayjoinClaim(c: PayjoinClaim): string {
  return `1:${c.inputs.join("")}:${c.outputs.join("")}`;
}

/** Net amounts per party in sats; null if a prevout is missing or the claim is implausible. */
export function payjoinNet(tx: MempoolTransaction, c: PayjoinClaim): PayjoinNet | null {
  let senderIn = 0, recipientIn = 0, senderBack = 0, recipientOut = 0;
  for (let i = 0; i < tx.vin.length; i++) {
    const p = tx.vin[i]?.prevout;
    if (!p) return null;
    if (c.inputs[i] === "s") senderIn += p.value; else recipientIn += p.value;
  }
  tx.vout.forEach((o, i) => { if (c.outputs[i] === "s") senderBack += o.value; else recipientOut += o.value; });
  const senderNet = senderIn - senderBack;
  const recipientNet = recipientOut - recipientIn;
  if (tx.fee < 0 || senderNet <= 0 || recipientNet <= 0) return null;
  return { senderIn, senderBack, senderNet, recipientIn, recipientOut, recipientNet, fee: tx.fee };
}

/** Drops the `pj=` part of a `#`-less hash; other parts are kept byte for byte. */
export function withoutPj(hash: string): string {
  return hash.split("&").filter(p => !p.startsWith("pj=")).join("&");
}
