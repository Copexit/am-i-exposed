/**
 * Receive engine facade: camelCase over the Rust `recv_*` JSON API. Conversion to and from
 * the snake_case wire JSON happens only here. Apps: Tauri commands; website: the Payjoin worker
 * (public/workers/payjoin.worker.js), the same one sending uses.
 */
import { PayjoinEngineError } from "../engine-error";
import { run, type JsonCall } from "../json-engine";
import type { HttpReq } from "../types";
import type {
  Candidate, CheckAnswers, Classified, Contributed, OriginalInfo, RecvChecked, RecvCreated,
  OrigInput, RecvProcessed, RecvState,
} from "./types";

const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

export interface ReceiveEngine {
  recvCreate(
    id: string,
    a: { address: string; directory: string; ohttpKeysB64: string; expirySecs: number; amountSat?: number },
  ): Promise<RecvCreated>;
  recvNextRequest(id: string, relay: string): Promise<HttpReq>;
  recvProcessResponse(id: string, reqId: string, status: number, bodyB64: string): Promise<RecvProcessed>;
  recvOriginal(id: string): Promise<OriginalInfo>;
  recvCheck(id: string, a: CheckAnswers): Promise<RecvChecked>;
  recvContribute(id: string, c: Candidate[], maxFeeRate: number): Promise<Contributed>;
  recvToSign(id: string): Promise<string>;
  recvFinalize(id: string, signedB64: string): Promise<string[]>;
  recvCancel(id: string): Promise<{ eventsAppended: string[]; fallbackTxHex: string | null }>;
  recvClassify(id: string, txHex: string): Promise<Classified>;
  recvClose(id: string, txHex: string): Promise<string[]>;
  recvResume(id: string, events: string[]): Promise<{ state: RecvState; fallbackTxHex: string | null }>;
}

interface WireOriginal {
  original_psbt_b64: string; fallback_tx_hex: string; fee_rate_sat_vb: number; version: number;
  inputs: { outpoint: string; script_hex: string; value: number; script_type: OrigInput["scriptType"] }[];
  outputs: { script_hex: string; value: number }[];
  params: { min_fee_rate_sat_vb: number; max_additional_fee_sat: number | null; fee_output_index: number | null; output_substitution: boolean };
}

export function createReceiveEngine(call: JsonCall): ReceiveEngine {
  const r = <T>(fn: string, args: unknown[]) => run<T>(call, fn, args);
  return {
    async recvCreate(id, a) {
      const w = await r<{ events: string[]; uri: string; expires_at: number; mailbox_hash: string }>(
        "recv_create", [id, a.address, a.directory, a.ohttpKeysB64, a.expirySecs, a.amountSat ?? null]);
      return { events: w.events, uri: w.uri, expiresAt: w.expires_at, mailboxHash: w.mailbox_hash };
    },
    async recvNextRequest(id, relay) {
      const w = await r<{ req_id: string; url: string; body_b64: string; content_type: string }>("recv_next_request", [id, relay]);
      return { reqId: w.req_id, url: w.url, bodyB64: w.body_b64, contentType: w.content_type };
    },
    async recvProcessResponse(id, reqId, status, bodyB64) {
      const w = await r<{ events_appended: string[]; outcome: RecvProcessed["outcome"]; relay_suspect: boolean; error: string | null }>("recv_process_response", [id, reqId, status, bodyB64]);
      return { eventsAppended: w.events_appended, outcome: w.outcome, relaySuspect: w.relay_suspect, error: w.error };
    },
    async recvOriginal(id) {
      const w = await r<WireOriginal>("recv_original", [id]);
      return {
        originalPsbtB64: w.original_psbt_b64,
        fallbackTxHex: w.fallback_tx_hex,
        feeRateSatVb: w.fee_rate_sat_vb,
        version: w.version,
        inputs: w.inputs.map((i) => ({ outpoint: i.outpoint, scriptHex: i.script_hex, value: i.value, scriptType: i.script_type })),
        outputs: w.outputs.map((o) => ({ scriptHex: o.script_hex, value: o.value })),
        params: {
          minFeeRateSatVb: w.params.min_fee_rate_sat_vb,
          maxAdditionalFeeSat: w.params.max_additional_fee_sat,
          feeOutputIndex: w.params.fee_output_index,
          outputSubstitution: w.params.output_substitution,
        },
      };
    },
    async recvCheck(id, a) {
      const w = await r<{ events_appended: string[]; state: RecvChecked["state"]; error: string | null }>("recv_check", [
        id, JSON.stringify({ broadcast_ok: a.broadcastOk, owned: a.owned, seen: a.seen, outputs: a.outputs })]);
      return { eventsAppended: w.events_appended, state: w.state, error: w.error };
    },
    async recvContribute(id, c, maxFeeRate) {
      const cands = c.map((x) => ({
        outpoint: x.outpoint, value: x.value, script_hex: x.scriptHex, kind: x.kind,
        redeem_script_hex: x.redeemScriptHex ?? null,
      }));
      const w = await r<{ events_appended: string[]; to_sign_b64: string; chosen: string; receiver_fee_sat: number; sender_fee_sat: number }>("recv_contribute", [id, JSON.stringify(cands), maxFeeRate]);
      return {
        eventsAppended: w.events_appended, toSignB64: w.to_sign_b64, chosen: w.chosen,
        receiverFeeSat: w.receiver_fee_sat, senderFeeSat: w.sender_fee_sat,
      };
    },
    recvToSign: (id) => r<string>("recv_to_sign", [id]),
    async recvFinalize(id, signedB64) {
      return (await r<{ events_appended: string[] }>("recv_finalize", [id, signedB64])).events_appended;
    },
    async recvCancel(id) {
      const w = await r<{ events_appended: string[]; fallback_tx_hex: string | null }>("recv_cancel", [id]);
      return { eventsAppended: w.events_appended, fallbackTxHex: w.fallback_tx_hex };
    },
    recvClassify: (id, txHex) => r<Classified>("recv_classify", [id, txHex]),
    async recvClose(id, txHex) {
      return (await r<{ events_appended: string[] }>("recv_close", [id, txHex])).events_appended;
    },
    async recvResume(id, events) {
      const w = await r<{ state: RecvState; fallback_tx_hex: string | null }>("recv_resume", [id, JSON.stringify(events)]);
      return { state: w.state, fallbackTxHex: w.fallback_tx_hex };
    },
  };
}

// Tauri maps snake_case Rust args to camelCase on the JS side
const COMMANDS: Record<string, (a: unknown[]) => [string, Record<string, unknown>]> = {
  recv_create: ([id, address, directory, ohttpKeysB64, expirySecs, amountSat]) =>
    ["payjoin_recv_create", { id, address, directory, ohttpKeysB64, expirySecs, amountSat }],
  recv_next_request: ([id, relay]) => ["payjoin_recv_next_request", { id, relay }],
  recv_process_response: ([id, reqId, status, bodyB64]) => ["payjoin_recv_process_response", { id, reqId, status, bodyB64 }],
  recv_original: ([id]) => ["payjoin_recv_original", { id }],
  recv_check: ([id, answers]) => ["payjoin_recv_check", { id, answers }],
  recv_contribute: ([id, candidates, maxFeeRateSatVb]) => ["payjoin_recv_contribute", { id, candidates, maxFeeRateSatVb }],
  recv_to_sign: ([id]) => ["payjoin_recv_to_sign", { id }],
  recv_finalize: ([id, signedPsbtB64]) => ["payjoin_recv_finalize", { id, signedPsbtB64 }],
  recv_cancel: ([id]) => ["payjoin_recv_cancel", { id }],
  recv_classify: ([id, txHex]) => ["payjoin_recv_classify", { id, txHex }],
  recv_close: ([id, txHex]) => ["payjoin_recv_close", { id, txHex }],
  recv_resume: ([id, events]) => ["payjoin_recv_resume", { id, events }],
};

let engine: Promise<ReceiveEngine> | null = null;

/** Loaded on first use: native Tauri commands, or on the website the worker (engine-web, by dynamic import only). */
export function loadReceiveEngine(): Promise<ReceiveEngine> {
  engine ??= (IS_NATIVE
    ? Promise.resolve(createReceiveEngine(async (fn, args) => {
      const { invoke } = await import("@tauri-apps/api/core");
      const [cmd, a] = COMMANDS[fn]!(args);
      return invoke<string>(cmd, a);
    }))
    : import("../engine-web").then(async (m) => {
      // A WASM build without the recv_* exports: refused here, before any key file is fetched
      const missing = await run<string[]>(m.workerCall, "missing_exports", []);
      if (missing.some((f) => f.startsWith("recv_"))) throw new PayjoinEngineError("unsupported", "engine-outdated");
      return createReceiveEngine(m.workerCall);
    })
  ).catch((e: unknown) => {
    engine = null; // let a later call retry the load
    throw e;
  });
  return engine;
}
