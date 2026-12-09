/**
 * Lazy Payjoin engine facade. Nothing here may pull engine-web / engine-native
 * statically: they are reached only by dynamic import() in loadPayjoinEngine.
 */

import type { HttpReq, ParsedUri, Processed, ResumeState, SendOptions } from "./types";

// Inlined per module, not imported: the bundler folds the env check, so web builds drop the native branch
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

export class PayjoinEngineError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
    this.name = "PayjoinEngineError";
  }
}

/**
 * An "unknown-session" error (worker restarted, webview reloaded) means the caller
 * resumes from stored events and retries once.
 */
export interface PayjoinEngine {
  parseUri(uri: string): Promise<ParsedUri>;
  check(psbtB64: string, uri: string, o: SendOptions): Promise<void>;
  start(id: string, psbtB64: string, uri: string, o: SendOptions): Promise<string[]>;
  nextRequest(id: string, relay: string): Promise<HttpReq>;
  processResponse(id: string, reqId: string, status: number, bodyB64: string): Promise<Processed>;
  resume(id: string, events: string[]): Promise<ResumeState>;
  version(): Promise<string>;
}

let engine: Promise<PayjoinEngine> | null = null;

export function loadPayjoinEngine(): Promise<PayjoinEngine> {
  engine ??= (IS_NATIVE
    ? import("./engine-native").then((m) => m.createNativeEngine())
    : import("./engine-web").then((m) => m.createWebEngine())
  ).catch((e) => {
    engine = null; // let a later call retry the load
    throw e;
  });
  return engine;
}

function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * POST one engine request to its relay. On native, window.fetch is replaced at
 * start-up (platform.ts installNativeFetch) and routes binary bodies through the
 * app's http_fetch, so plain fetch is right on both. The mailroom long-polls
 * ~30 s, hence 60 s. Timeouts and network errors are status 0.
 */
export async function relayPost(req: HttpReq, signal?: AbortSignal): Promise<{ status: number; bodyB64: string }> {
  try {
    const res = await fetch(req.url, {
      method: "POST",
      body: base64ToBytes(req.bodyB64) as BodyInit,
      headers: { "content-type": req.contentType },
      signal: signal && typeof AbortSignal.any === "function" ? AbortSignal.any([AbortSignal.timeout(60_000), signal]) : AbortSignal.timeout(60_000),
    });
    return { status: res.status, bodyB64: bytesToBase64(new Uint8Array(await res.arrayBuffer())) };
  } catch {
    return { status: 0, bodyB64: "" };
  }
}
