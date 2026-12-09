import { createJsonEngine } from "./json-engine";
import type { PayjoinEngine } from "./engine";

// Tauri maps snake_case Rust args to camelCase on the JS side
const COMMANDS: Record<string, (args: unknown[]) => [string, Record<string, unknown>]> = {
  parse_uri: ([uri]) => ["payjoin_parse_uri", { uri }],
  check: ([psbt, uri, opts]) => ["payjoin_check", { psbt, uri, opts }],
  start: ([id, psbt, uri, opts]) => ["payjoin_start", { id, psbt, uri, opts }],
  next_request: ([id, relay]) => ["payjoin_next_request", { id, relay }],
  process_response: ([id, reqId, status, bodyB64]) => ["payjoin_process_response", { id, reqId, status, bodyB64 }],
  resume: ([id, events]) => ["payjoin_resume", { id, events }],
  version: () => ["payjoin_version", {}],
};

export function createNativeEngine(): PayjoinEngine {
  return createJsonEngine(async (fn, args) => {
    const { invoke } = await import("@tauri-apps/api/core");
    const [cmd, a] = COMMANDS[fn]!(args);
    return invoke<string>(cmd, a);
  });
}
