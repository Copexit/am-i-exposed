import { PayjoinEngineError, type PayjoinEngine } from "./engine";
import type { HttpReq, ParsedUri, Processed, ResumeState, SendOptions } from "./types";

/** One call of the engine's JSON API: web worker or Tauri command, same reply strings. */
export type JsonCall = (fn: string, args: unknown[]) => Promise<string>;

export async function run<T>(call: JsonCall, fn: string, args: unknown[]): Promise<T> {
  let raw: string;
  try {
    raw = await call(fn, args);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // The module was dropped and re-initialises: session state is gone, caller resumes
    if (message.startsWith("trap: ")) throw new PayjoinEngineError("unknown-session", message);
    // A WASM build without this function (site deployed with an older engine)
    if (message.startsWith("missing export: ")) throw new PayjoinEngineError("unsupported", "engine-outdated");
    throw e;
  }
  const r = JSON.parse(raw) as { ok?: T; error?: { kind: string; message: string } };
  if (r.error) throw new PayjoinEngineError(r.error.kind, r.error.message);
  return r.ok as T;
}

const opts = (o: SendOptions) =>
  JSON.stringify({
    fee_contribution_sat: o.feeContributionSat,
    change_index: o.changeIndex ?? null,
    min_fee_rate_sat_vb: o.minFeeRate,
    lock_output: o.lockOutput,
  });

/** The only place snake_case wire JSON is converted to the camelCase types. */
export function createJsonEngine(call: JsonCall): PayjoinEngine {
  return {
    async parseUri(uri) {
      const p = await run<{
        address: string; amount_sat: number | null; label: string | null; message: string | null;
        pj: { version: string; expires_at: number | null; mailbox_id_hash: string | null; output_substitution: boolean } | null;
      }>(call, "parse_uri", [uri]);
      const out: ParsedUri = {
        address: p.address, amountSat: p.amount_sat, label: p.label, message: p.message,
        pj: p.pj && {
          version: p.pj.version, expiresAt: p.pj.expires_at,
          mailboxIdHash: p.pj.mailbox_id_hash, outputSubstitution: p.pj.output_substitution,
        },
      };
      return out;
    },
    async check(psbt, uri, o) {
      await run<null>(call, "check", [psbt, uri, opts(o)]);
    },
    start: (id, psbt, uri, o) => run<string[]>(call, "start", [id, psbt, uri, opts(o)]),
    async nextRequest(id, relay) {
      const r = await run<{ req_id: string; url: string; body_b64: string; content_type: string }>(call, "next_request", [id, relay]);
      const out: HttpReq = { reqId: r.req_id, url: r.url, bodyB64: r.body_b64, contentType: r.content_type };
      return out;
    },
    async processResponse(id, reqId, status, bodyB64) {
      const r = await run<{
        events_appended: string[]; outcome: Processed["outcome"]; proposal_psbt_b64: string | null;
        error: string | null; relay_suspect: boolean;
      }>(call, "process_response", [id, reqId, status, bodyB64]);
      const out: Processed = {
        eventsAppended: r.events_appended, outcome: r.outcome, proposalPsbtB64: r.proposal_psbt_b64,
        error: r.error, relaySuspect: r.relay_suspect,
      };
      return out;
    },
    resume: (id, events) => run<ResumeState>(call, "resume", [id, JSON.stringify(events)]),
    version: () => run<string>(call, "version", []),
  };
}
