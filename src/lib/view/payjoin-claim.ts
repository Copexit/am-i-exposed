import type { MempoolTransaction } from "@/lib/api/types";

/** Who a tx input/output belongs to, as claimed by the viewer (never inferred). */
export type Party = "s" | "r";

export interface PayjoinClaim { inputs: Party[]; outputs: Party[] }

/** "clear": who owns what, per the claim; "outsider": what the chain shows everyone else. */
export type PayjoinView = "clear" | "outsider";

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

/** Structural subset of TxReadings (src/components/stage/analyst.ts); src/lib may not import components. */
export interface ClaimReadings {
  outputs: Map<number, { kind: "payment" | "change" | "self-send" | "blinded" }>;
  cluster: { inputCount: number } | null;
}

export interface ClaimText { key: string; defaultValue: string; params?: Record<string, number | string> }
export interface ClaimReading { id: string; outsider: ClaimText; truth: ClaimText; wrong: boolean }

const K = "results.payjoin.reading.";
const text = (name: string, defaultValue: string, params?: Record<string, number | string>): ClaimText =>
  ({ key: K + name, defaultValue, ...(params ? { params } : {}) });

/** What an outsider reads from the tx (Analyst view), set against the claimed ownership. */
export function outsiderReading(tx: MempoolTransaction, c: PayjoinClaim, readings: ClaimReadings): { summary: ClaimText; readings: ClaimReading[] } {
  const rows: ClaimReading[] = [];
  if (readings.cluster) {
    rows.push({
      id: "inputs",
      outsider: text("inputsOutsider", "One wallet paid with all {{n}} inputs", { n: readings.cluster.inputCount }),
      truth: text("inputsTruth", "Two wallets: the recipient owns {{k}} of the {{n}} inputs", { k: c.inputs.filter((p) => p === "r").length, n: c.inputs.length }),
      wrong: true,
    });
  }

  let changeSum = 0, hasChange = false;
  tx.vout.forEach((o, i) => {
    const r = readings.outputs.get(i);
    const party = c.outputs[i];
    if (!r || !party || r.kind === "blinded") return;
    if (r.kind === "change") { hasChange = true; changeSum += o.value; }
    const outsiderKey = r.kind === "change" ? "outChange" : r.kind === "payment" ? "outPayment" : "outSelfSend";
    const outsiderText = r.kind === "change" ? "Read as change" : r.kind === "payment" ? "Read as the payment" : "Read as a self-send";
    const right = r.kind === "payment" ? party === "r" : party === "s";
    const truth = right
      ? (r.kind === "payment" ? text("truthPaymentRight", "This goes to the recipient")
        : r.kind === "change" ? text("truthChangeRight", "The sender's change")
        : text("truthSelfSendRight", "The sender's own coin, back to the sender"))
      : (r.kind === "payment" ? text("truthPaymentWrong", "This is the sender's change")
        : r.kind === "change" ? text("truthChangeWrong", "This goes to the recipient")
        : text("truthSelfSendWrong", "The recipient's own coin, back to the recipient"));
    rows.push({ id: `out-${i}`, outsider: text(outsiderKey, outsiderText), truth, wrong: !right });
  });

  const net = payjoinNet(tx, c);
  const inputSum = tx.vin.every((v) => v.prevout) ? tx.vin.reduce((s, v) => s + (v.prevout?.value ?? 0), 0) : null;
  if (hasChange && net && inputSum !== null) {
    const apparent = inputSum - changeSum;
    rows.push({
      id: "spent",
      outsider: text("spentOutsider", "Wallet spent {{apparentSat}}", { apparentSat: apparent }),
      truth: text("spentTruth", "Sender paid {{netSat}}", { netSat: net.senderNet }),
      wrong: apparent !== net.senderNet,
    });
  }

  const n = readings.cluster?.inputCount ?? 0;
  let summary: ClaimText;
  if (hasChange && inputSum !== null) {
    const params = { paidSat: inputSum - changeSum - tx.fee, changeSat: changeSum };
    summary = readings.cluster
      ? text("summaryClusterChange", "One wallet paid {{paidSat}} and kept {{changeSat}} as change", { n, ...params })
      : text("summaryChange", "The payment reads as {{paidSat}}, with {{changeSat}} as change", params);
  } else if (readings.cluster) {
    summary = text("summaryCluster", "One wallet paid with {{n}} inputs; the payment amount is unclear", { n });
  } else {
    summary = text("summaryNone", "Outsiders get no ownership reading from this transaction");
  }
  return { summary, readings: rows };
}
