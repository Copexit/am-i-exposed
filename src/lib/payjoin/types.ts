/** Engine types, camelCase mirrors of payjoin-send-rs (snake_case JSON; converted in json-engine.ts). */

export interface PjInfo {
  /** "v2" or "v1" */
  version: string;
  /** Unix seconds (v2 only) */
  expiresAt: number | null;
  /** Hex SHA-256 of the receiver key (v2 only), for reuse checks */
  mailboxIdHash: string | null;
  outputSubstitution: boolean;
}

export interface ParsedUri {
  address: string;
  amountSat: number | null;
  label: string | null;
  message: string | null;
  pj: PjInfo | null;
}

export interface SendOptions {
  feeContributionSat: number;
  changeIndex?: number;
  minFeeRate: number;
  lockOutput: boolean;
}

export interface HttpReq {
  reqId: string;
  url: string;
  bodyB64: string;
  contentType: string;
}

export type ProcessOutcome = "posted" | "waiting" | "proposal" | "fatal" | "transient";

export interface Processed {
  eventsAppended: string[];
  outcome: ProcessOutcome;
  proposalPsbtB64: string | null;
  error: string | null;
  /** Transient because OHTTP decapsulation failed: the relay may be at fault */
  relaySuspect: boolean;
}

export type ResumeState = "posting" | "polling" | "closed" | "expired";

export interface EngineError {
  kind: string;
  message: string;
}
