/** camelCase mirrors of the Rust `recv_*` result structs (payjoin-send-rs/src/receive.rs). */

export type RecvState =
  | "polling" | "checking" | "contribute" | "sign" | "posting" | "monitor"
  | "error" | "fallback" | "closed" | "expired";

export type RecvOutcome =
  | "waiting" | "original" | "posted" | "error-posted" | "fallback"
  | "fatal" | "transient" | "key-rejected";

export type InputScriptType = "p2wpkh" | "p2tr" | "p2sh-p2wpkh" | "p2sh" | "p2pkh" | "p2wsh" | "other";

export interface RecvCreated {
  events: string[];
  uri: string;
  /** Unix seconds. */
  expiresAt: number;
  mailboxHash: string;
}

export interface RecvProcessed {
  eventsAppended: string[];
  outcome: RecvOutcome;
  /** The response did not come from the gateway: try another relay. */
  relaySuspect: boolean;
  error: string | null;
}

export interface OrigInput {
  /** "txid:vout" */
  outpoint: string;
  scriptHex: string;
  value: number;
  scriptType: InputScriptType;
}

export interface OrigOutput {
  scriptHex: string;
  value: number;
}

export interface OrigParams {
  minFeeRateSatVb: number;
  maxAdditionalFeeSat: number | null;
  feeOutputIndex: number | null;
  outputSubstitution: boolean;
}

export interface OriginalInfo {
  originalPsbtB64: string;
  fallbackTxHex: string;
  feeRateSatVb: number;
  version: number;
  inputs: OrigInput[];
  outputs: OrigOutput[];
  params: OrigParams;
}

/** One answer per Original input (owned, seen) or output (outputs: pays the receiver). */
export interface CheckAnswers {
  broadcastOk: boolean;
  owned: boolean[];
  seen: boolean[];
  outputs: boolean[];
}

export interface RecvChecked {
  eventsAppended: string[];
  state: "wants-outputs" | "replyable-error";
  error: string | null;
}

export interface Candidate {
  /** "txid:vout" */
  outpoint: string;
  value: number;
  scriptHex: string;
  kind: "p2wpkh" | "p2tr" | "p2sh-p2wpkh";
  redeemScriptHex?: string | null;
}

export interface Contributed {
  eventsAppended: string[];
  toSignB64: string;
  /** The contributed coin, "txid:vout". */
  chosen: string;
  receiverFeeSat: number;
  senderFeeSat: number;
}

export type Classified = "payjoin" | "fallback" | "unrecognized" | null;
