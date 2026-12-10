import { deviceById, type ImportVia } from "./devices";
import type { WalletPayloadResult } from "./payload";
import type { ParsedXpub } from "@/lib/bitcoin/descriptor";

export type ConnectStep = 1 | 2 | 3 | 4 | 5 | 6;
export type ConnectError = "multisig" | "transaction" | "invalid" | "file-too-large" | "file-unreadable";

export interface ConnectState {
  step: ConnectStep;
  deviceId: string | null;
  method: ImportVia | null;
  payload: string | null;
  parsed: ParsedXpub | null;
  fingerprint: string | null;
  accountPath: string | null;
  network: "mainnet" | "testnet" | null;
  connectionAck: boolean;
  storage: null;
  error: ConnectError | null;
}

export type ConnectAction =
  | { type: "open"; deviceId: string | null }
  | { type: "device"; id: string }
  | { type: "method"; via: ImportVia }
  | { type: "imported"; result: WalletPayloadResult }
  | { type: "fileError"; error: "file-too-large" | "file-unreadable" }
  /** fingerprint null = skipped (watch only) */
  | { type: "confirm"; fingerprint: string | null; accountPath: string | null }
  /** Continue on the connection step: counts as the xpub privacy acknowledgment */
  | { type: "connectionOk" }
  | { type: "back" };

export const initialConnect: ConnectState = {
  step: 1,
  deviceId: null,
  method: null,
  payload: null,
  parsed: null,
  fingerprint: null,
  accountPath: null,
  network: null,
  connectionAck: false,
  storage: null,
  error: null,
};

function atDevice(s: ConnectState, id: string): ConnectState {
  const spec = deviceById(id);
  if (!spec) return { ...s, step: 1, deviceId: null, method: null, error: null };
  return { ...s, step: 2, deviceId: spec.id, method: spec.importVia[0] ?? null, error: null };
}

export function connectReducer(s: ConnectState, a: ConnectAction): ConnectState {
  switch (a.type) {
    case "open":
      return atDevice(initialConnect, a.deviceId ?? "");
    case "device":
      return atDevice(s, a.id);
    case "method":
      return { ...s, method: a.via, error: null };
    case "imported":
      if (a.result.kind === "wallet") {
        return { ...s, step: 3, payload: a.result.payload, parsed: a.result.parsed, network: a.result.parsed.network, error: null };
      }
      return { ...s, error: a.result.kind };
    case "fileError":
      return { ...s, error: a.error };
    case "confirm":
      return s.step === 3 ? { ...s, step: 4, fingerprint: a.fingerprint, accountPath: a.accountPath } : s;
    case "connectionOk":
      return s.step === 4 ? { ...s, step: 5, connectionAck: true } : s;
    case "back":
      if (s.step === 4) return { ...s, step: 3 };
      if (s.step === 3) return { ...s, step: 2, payload: null, parsed: null, network: null, error: null };
      return s.step === 2 ? { ...s, step: 1, payload: null, parsed: null, error: null } : s;
  }
}
