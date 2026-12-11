import { type Page, type Route } from "@playwright/test";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { mockMempoolApi } from "../helpers/mock-api";
import type { PayjoinEngine } from "../../src/lib/payjoin/engine";
import type { ReceiveEngine } from "../../src/lib/payjoin/receive/engine";

/**
 * Native app e2e (out-native/, built with NEXT_PUBLIC_DESKTOP=1) without the
 * Tauri binary: a window.__TAURI_INTERNALS__ shim answers every command the
 * frontend invokes, and pages get the CSP of src-tauri/tauri.conf.json the way
 * Tauri serves it (inline script hashes added per page).
 *
 * http_fetch is answered from the same fixtures as the web e2e: the route
 * handlers of mockMempoolApi are recorded on a stand-in page and replayed in
 * Node, so the request never leaves the "Rust" side and the strict
 * connect-src of the app is exercised as in the real binary.
 */

const ROOT = path.join(__dirname, "../..");
export const MAINNET_GENESIS = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";

interface Fulfill {
  status?: number;
  body?: string | Buffer;
  contentType?: string;
  headers?: Record<string, string>;
}
type Outcome = { kind: "fulfill"; res: Fulfill } | { kind: "fallback" } | { kind: "abort" };
type Handler = (route: Route) => Promise<unknown> | unknown;
type Matcher = string | RegExp | ((url: URL) => boolean);

/** Playwright glob: `**` any characters, `*` any but `/`. */
function toMatcher(m: Matcher): (url: URL) => boolean {
  if (typeof m === "function") return m;
  if (m instanceof RegExp) return (u) => m.test(u.href);
  const re = new RegExp(`^${m.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*")}$`);
  return (u) => re.test(u.href);
}

/** The fixture routes of the web e2e as a function of the request. */
export async function fixtureRouter(extra?: (page: Page) => Promise<void>) {
  const routes: { match: (u: URL) => boolean; handler: Handler }[] = [];
  const recorder = {
    route: async (m: Matcher, handler: Handler) => {
      routes.push({ match: toMatcher(m), handler });
    },
  } as unknown as Page;
  await mockMempoolApi(recorder);
  // A mempool backend's chain probes (BackendSetup's Test connection, network detection)
  await recorder.route("**/api/blocks/tip/height", (r) => r.fulfill({ status: 200, body: "880000", contentType: "text/plain" }));
  await recorder.route("**/api/block-height/0", (r) => r.fulfill({ status: 200, body: MAINNET_GENESIS, contentType: "text/plain" }));
  // No price data: a 404 is final (an aborted request is retried with backoff and holds the result back)
  await recorder.route("**/api/v1/historical-price**", (r) => r.fulfill({ status: 404, body: "Not found" }));
  if (extra) await extra(recorder);

  return async (url: string, method: string, body: string | null): Promise<Outcome> => {
    const u = new URL(url);
    // Last registered first, as page.route
    for (const r of [...routes].reverse()) {
      if (!r.match(u)) continue;
      const outcome = await new Promise<Outcome>((resolve, reject) => {
        const route = {
          request: () => ({ url: () => url, method: () => method, postData: () => body, headers: () => ({}) }),
          fulfill: async (res: Fulfill) => resolve({ kind: "fulfill", res }),
          fallback: async () => resolve({ kind: "fallback" }),
          abort: async () => resolve({ kind: "abort" }),
          continue: async () => resolve({ kind: "abort" }),
        } as unknown as Route;
        Promise.resolve(r.handler(route)).catch(reject);
      });
      if (outcome.kind !== "fallback") return outcome;
    }
    return { kind: "abort" };
  };
}

/** Native CSP from tauri.conf.json, with the sha256 of each inline script of `html` in script-src (as Tauri does). */
export function tauriCsp(html: string): string {
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf-8")) as {
    app: { security: { csp: Record<string, string> } };
  };
  const hashes = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1] ?? "")
    .filter((code) => code !== "")
    .map((code) => `'sha256-${createHash("sha256").update(code.replace(/\r\n?/g, "\n")).digest("base64")}'`);
  const csp = { ...conf.app.security.csp };
  csp["script-src"] = [csp["script-src"] ?? "'self'", ...hashes].join(" ");
  return Object.entries(csp)
    .map(([k, v]) => `${k} ${v}`)
    .join("; ");
}

export interface NativeMockOptions {
  /** localStorage seeded once per test (before the first load), e.g. a saved backend choice */
  local?: Record<string, string>;
  /** Desktop app lock: the store opens only with this passphrase */
  lockPassphrase?: string;
  /** Extra fixture routes (same API as mockMempoolApi helpers) */
  routes?: (page: Page) => Promise<void>;
  /** Built-in Tor: tor_status answers these in turn, then repeats the last (default: connected) */
  tor?: TorStatus[];
  /** store_open fails with this code (keyring-unavailable, invalidated, no-keyring...) */
  storeOpenError?: string;
  /** electrum_call fails with this message (e.g. "TLS_UNTRUSTED:<64 hex>") */
  electrumError?: string;
  /** Answers the payjoin_* commands (the Rust engine's JSON API) from this engine, e.g. createFakeEngine */
  payjoin?: PayjoinEngine;
  /** Answers the payjoin_recv_* commands (the Rust receive engine's JSON API) from this engine, e.g. createFakeReceiveEngine */
  payjoinReceive?: ReceiveEngine;
  /** Answers payjoin_ohttp_keys (the relay CONNECT bootstrap) in Node: base64 key config; null or a throw is a failure */
  ohttpKeys?: (relay: string, directory: string) => string | null;
  /** Answers the hw_* commands (USB hardware wallets) in Node; a thrown string is the error code */
  hw?: (cmd: string, args: Record<string, unknown>) => unknown;
}

export interface TorStatus { on: boolean; ready: boolean; progress: number; error: string | null }
export const torAt = (progress: number): TorStatus => ({ on: true, ready: false, progress, error: null });
export const TOR_READY: TorStatus = { on: true, ready: true, progress: 100, error: null };
export const torFailed = (error: string): TorStatus => ({ on: true, ready: false, progress: 0, error });

/** Saved backend: a node at node.test (served by the fixtures). */
export const CUSTOM_BACKEND = { "ami-backend-choice": "custom", "ami-custom-api-url": "http://node.test:3006/api" };

export async function mockTauri(page: Page, opts: NativeMockOptions = {}) {
  const dispatch = await fixtureRouter(opts.routes);

  // Nothing reaches the network from the webview: the app's own files only
  await page.route(
    (url) => url.hostname !== "localhost",
    (route) => route.abort("blockedbyclient"),
  );
  // Tauri serves HTML with its CSP header; the meta tag is web-only
  await page.route(
    (url) => url.hostname === "localhost" && (url.pathname.endsWith("/") || url.pathname.endsWith(".html")),
    async (route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const res = await route.fetch();
      const html = await res.text();
      await route.fulfill({ response: res, body: html, headers: { ...res.headers(), "content-security-policy": tauriCsp(html) } });
    },
  );
  // entity_core: the bundled core index (Rust reads it from the app resources)
  await page.route("**/__e2e/entity-index.bin", (route) =>
    route.fulfill({ status: 200, body: fs.readFileSync(path.join(ROOT, "public/data/entity-index.bin")), contentType: "application/octet-stream" }),
  );

  // Binary bodies (Payjoin relay requests) come as body_b64: routes see them base64 in postData()
  await page.exposeFunction("__e2eHttp", async (req: { url: string; method: string; headers: [string, string][]; body: string | null; body_b64?: string | null }) => {
    const out = await dispatch(req.url, req.method, req.body ?? req.body_b64 ?? null);
    if (out.kind !== "fulfill") return { error: `error sending request for url (${req.url})` };
    const headers: [string, string][] = Object.entries(out.res.headers ?? {});
    if (out.res.contentType) headers.push(["content-type", out.res.contentType]);
    const body = out.res.body === undefined ? "" : Buffer.from(out.res.body).toString("base64");
    return { status: out.res.status ?? 200, url: req.url, headers, body };
  });

  if (opts.payjoin) {
    const engine = opts.payjoin;
    await page.exposeFunction("__e2ePayjoin", (cmd: string, a: Record<string, unknown>) =>
      payjoinCommand(engine, cmd, a).then((ok) => JSON.stringify({ ok }), (err: unknown) => JSON.stringify({ error: { kind: "fake", message: String(err) } })));
  }

  if (opts.payjoinReceive) {
    const engine = opts.payjoinReceive;
    await page.exposeFunction("__e2ePayjoinRecv", (cmd: string, a: Record<string, unknown>) =>
      recvCommand(engine, cmd, a).then((ok) => JSON.stringify({ ok }), (err: unknown) => JSON.stringify({ error: { kind: "fake", message: String(err) } })));
  }

  if (opts.ohttpKeys) {
    const keys = opts.ohttpKeys;
    await page.exposeFunction("__e2eOhttpKeys", async (relay: string, directory: string) => {
      try { return JSON.stringify({ ok: keys(relay, directory) }); } catch (e) { return JSON.stringify({ error: String(e) }); }
    });
  }

  if (opts.hw) {
    const hw = opts.hw;
    await page.exposeFunction("__e2eHw", async (cmd: string, a: Record<string, unknown>) => {
      try { return JSON.stringify({ ok: await hw(cmd, a) }); } catch (e) { return JSON.stringify({ error: String(e) }); }
    });
  }

  await page.addInitScript(tauriShim, {
    local: opts.local ?? {},
    lockPassphrase: opts.lockPassphrase ?? null,
    tor: opts.tor ?? [TOR_READY],
    storeOpenError: opts.storeOpenError ?? null,
    electrumError: opts.electrumError ?? null,
  });
}

/** One payjoin_* command (args as src/lib/payjoin/engine-native.ts sends them) to `e`, its reply in the Rust engine's snake_case wire JSON. */
async function payjoinCommand(e: PayjoinEngine, cmd: string, a: Record<string, unknown>): Promise<unknown> {
  const opts = (o: unknown) => {
    const j = JSON.parse(String(o)) as { fee_contribution_sat: number; change_index: number | null; min_fee_rate_sat_vb: number; lock_output: boolean };
    return { feeContributionSat: j.fee_contribution_sat, ...(j.change_index !== null ? { changeIndex: j.change_index } : {}), minFeeRate: j.min_fee_rate_sat_vb, lockOutput: j.lock_output };
  };
  switch (cmd) {
    case "payjoin_parse_uri": {
      const p = await e.parseUri(String(a.uri));
      return {
        address: p.address, amount_sat: p.amountSat, label: p.label, message: p.message,
        pj: p.pj && { version: p.pj.version, expires_at: p.pj.expiresAt, mailbox_id_hash: p.pj.mailboxIdHash, output_substitution: p.pj.outputSubstitution },
      };
    }
    case "payjoin_check": return e.check(String(a.psbt), String(a.uri), opts(a.opts)).then(() => null);
    case "payjoin_start": return e.start(String(a.id), String(a.psbt), String(a.uri), opts(a.opts));
    case "payjoin_next_request": {
      const r = await e.nextRequest(String(a.id), String(a.relay));
      return { req_id: r.reqId, url: r.url, body_b64: r.bodyB64, content_type: r.contentType };
    }
    case "payjoin_process_response": {
      const r = await e.processResponse(String(a.id), String(a.reqId), Number(a.status), String(a.bodyB64));
      return { events_appended: r.eventsAppended, outcome: r.outcome, proposal_psbt_b64: r.proposalPsbtB64, error: r.error, relay_suspect: r.relaySuspect };
    }
    case "payjoin_resume": return e.resume(String(a.id), JSON.parse(String(a.events)) as string[]);
    case "payjoin_version": return e.version();
    default: throw new Error(`unknown command ${cmd}`);
  }
}

/** One payjoin_recv_* command (args as src/lib/payjoin/receive/engine.ts sends them) to `e`, its reply in the Rust engine's snake_case wire JSON. */
async function recvCommand(e: ReceiveEngine, cmd: string, a: Record<string, unknown>): Promise<unknown> {
  const id = String(a.id);
  switch (cmd) {
    case "payjoin_recv_create": {
      const r = await e.recvCreate(id, {
        address: String(a.address), directory: String(a.directory), ohttpKeysB64: String(a.ohttpKeysB64), expirySecs: Number(a.expirySecs),
        ...(a.amountSat !== null && a.amountSat !== undefined ? { amountSat: Number(a.amountSat) } : {}),
      });
      return { events: r.events, uri: r.uri, expires_at: r.expiresAt, mailbox_hash: r.mailboxHash };
    }
    case "payjoin_recv_next_request": {
      const r = await e.recvNextRequest(id, String(a.relay));
      return { req_id: r.reqId, url: r.url, body_b64: r.bodyB64, content_type: r.contentType };
    }
    case "payjoin_recv_process_response": {
      const r = await e.recvProcessResponse(id, String(a.reqId), Number(a.status), String(a.bodyB64));
      return { events_appended: r.eventsAppended, outcome: r.outcome, relay_suspect: r.relaySuspect, error: r.error };
    }
    case "payjoin_recv_original": {
      const o = await e.recvOriginal(id);
      return {
        original_psbt_b64: o.originalPsbtB64, fallback_tx_hex: o.fallbackTxHex, fee_rate_sat_vb: o.feeRateSatVb, version: o.version,
        inputs: o.inputs.map((i) => ({ outpoint: i.outpoint, script_hex: i.scriptHex, value: i.value, script_type: i.scriptType })),
        outputs: o.outputs.map((x) => ({ script_hex: x.scriptHex, value: x.value })),
        params: {
          min_fee_rate_sat_vb: o.params.minFeeRateSatVb, max_additional_fee_sat: o.params.maxAdditionalFeeSat,
          fee_output_index: o.params.feeOutputIndex, output_substitution: o.params.outputSubstitution,
        },
      };
    }
    case "payjoin_recv_check": {
      const w = JSON.parse(String(a.answers)) as { broadcast_ok: boolean; owned: boolean[]; seen: boolean[]; outputs: boolean[] };
      const r = await e.recvCheck(id, { broadcastOk: w.broadcast_ok, owned: w.owned, seen: w.seen, outputs: w.outputs });
      return { events_appended: r.eventsAppended, state: r.state, error: r.error };
    }
    case "payjoin_recv_contribute": {
      const cands = JSON.parse(String(a.candidates)) as { outpoint: string; value: number; script_hex: string; kind: "p2wpkh" | "p2tr" | "p2sh-p2wpkh"; redeem_script_hex: string | null }[];
      const r = await e.recvContribute(id, cands.map((c) => ({ outpoint: c.outpoint, value: c.value, scriptHex: c.script_hex, kind: c.kind, redeemScriptHex: c.redeem_script_hex })), Number(a.maxFeeRateSatVb));
      return { events_appended: r.eventsAppended, to_sign_b64: r.toSignB64, chosen: r.chosen, receiver_fee_sat: r.receiverFeeSat, sender_fee_sat: r.senderFeeSat };
    }
    case "payjoin_recv_to_sign": return e.recvToSign(id);
    case "payjoin_recv_finalize": return { events_appended: await e.recvFinalize(id, String(a.signedPsbtB64)) };
    case "payjoin_recv_cancel": {
      const r = await e.recvCancel(id);
      return { events_appended: r.eventsAppended, fallback_tx_hex: r.fallbackTxHex };
    }
    case "payjoin_recv_classify": return e.recvClassify(id, String(a.txHex));
    case "payjoin_recv_close": return { events_appended: await e.recvClose(id, String(a.txHex)) };
    case "payjoin_recv_resume": {
      const r = await e.recvResume(id, JSON.parse(String(a.events)) as string[]);
      return { state: r.state, fallback_tx_hex: r.fallbackTxHex };
    }
    default: throw new Error(`unknown command ${cmd}`);
  }
}

interface ShimOptions {
  local: Record<string, string>;
  lockPassphrase: string | null;
  tor: TorStatus[];
  storeOpenError: string | null;
  electrumError: string | null;
}
type HttpAnswer = { error: string } | { status: number; url: string; headers: [string, string][]; body: string };
type Args = Record<string, unknown>;
type Store = Record<string, Record<string, string>>;

/** Runs in the page before any app script (serialized: no closures over module scope). */
function tauriShim({ local, lockPassphrase, tor, storeOpenError, electrumError }: ShimOptions) {
  const w = window as unknown as Record<string, unknown> & { __e2eHttp: (req: unknown) => Promise<HttpAnswer> };
  // Test state survives reloads (Save and continue reloads the app), not tests
  if (!sessionStorage.getItem("__e2e_seeded")) {
    sessionStorage.setItem("__e2e_seeded", "1");
    for (const [k, v] of Object.entries(local)) localStorage.setItem(k, v);
    if (lockPassphrase) sessionStorage.setItem("__e2e_lock", lockPassphrase);
  }
  const load = (): Store => JSON.parse(sessionStorage.getItem("__e2e_store") ?? "{}") as Store;
  const save = (s: Store) => sessionStorage.setItem("__e2e_store", JSON.stringify(s));
  const lock = () => sessionStorage.getItem("__e2e_lock");

  const callbacks = new Map<number, (data: unknown) => void>();
  let nextId = 1;
  let rid = 1;
  const log: string[] = [];
  w.__e2eIpc = log;
  // [url, proxy] of each http_fetch and electrum_call: a test can check the route a request took
  const routes: [string, unknown][] = [];
  w.__e2eRoutes = routes;
  // The options of each menu and menu item created (a right-click menu is built item by item)
  const menus: unknown[] = [];
  w.__e2eMenus = menus;

  async function invoke(cmd: string, args: Args = {}): Promise<unknown> {
    log.push(cmd);
    const s = load();
    const ns = String(args.ns ?? "");
    switch (cmd) {
      case "http_fetch": {
        const req = args.req as { url: string; proxy: unknown };
        routes.push([req.url, req.proxy]);
        const res = await w.__e2eHttp(args.req);
        if ("error" in res) throw res.error;
        const meta = new TextEncoder().encode(JSON.stringify([res.status, res.url, res.headers]));
        const body = Uint8Array.from(atob(res.body), (c) => c.charCodeAt(0));
        const out = new Uint8Array(4 + meta.length + body.length);
        new DataView(out.buffer).setUint32(0, meta.length);
        out.set(meta, 4);
        out.set(body, 4 + meta.length);
        return out.buffer;
      }
      case "store_open":
        if (storeOpenError && storeOpenError !== "auth") throw storeOpenError;
        // Android: the Keystore unwrapped the key (plugin:android-extras|unwrap)
        if (args.key !== undefined || !lock()) return "key";
        if (args.passphrase === undefined) throw "passphrase";
        if (args.passphrase !== lock()) throw "wrong-key";
        return "passphrase";
      case "store_verify":
        return args.passphrase === lock();
      case "store_set_passphrase":
        if (args.passphrase) sessionStorage.setItem("__e2e_lock", String(args.passphrase));
        else sessionStorage.removeItem("__e2e_lock");
        return null;
      case "store_get":
        return s[ns]?.[String(args.k)] ?? null;
      case "store_get_all":
        return Object.entries(s[ns] ?? {});
      case "store_write": {
        const m = (s[ns] ??= {});
        for (const [k, v] of args.entries as [string, string | null][]) {
          if (v === null) delete m[k];
          else m[k] = v;
        }
        save(s);
        return null;
      }
      case "store_clear":
        delete s[ns];
        save(s);
        return null;
      case "store_count":
        return Object.keys(s[ns] ?? {}).length;
      case "store_evict":
        return 0;
      case "store_wipe":
        save({});
        return null;
      // Android Keystore and biometric prompt; tests set sessionStorage.__e2e_auth = "fail" for a dismissed prompt
      case "plugin:android-extras|unwrap":
        if (storeOpenError === "auth" && sessionStorage.getItem("__e2e_auth") !== "ok") throw "auth";
        return { key: "e2e" };
      case "plugin:android-extras|authenticate":
        if (sessionStorage.getItem("__e2e_auth") === "fail") throw "auth";
        return null;
      case "tor_status": {
        // Tests can replace the sequence mid-test: sessionStorage.__e2e_tor (JSON array)
        const seq = JSON.parse(sessionStorage.getItem("__e2e_tor") ?? "null") as unknown[] | null ?? tor;
        const i = Number(sessionStorage.getItem("__e2e_tor_i") ?? "0");
        sessionStorage.setItem("__e2e_tor_i", String(i + 1));
        return seq[Math.min(i, seq.length - 1)];
      }
      // Kept across reloads: a test can check that saving did not stop the built-in Tor
      case "tor_stop":
        sessionStorage.setItem("__e2e_tor_stopped", "1");
        return null;
      case "tor_proxy":
        return "socks5h://127.0.0.1:19050";
      case "electrum_call":
        routes.push([String(args.url), args.proxy]);
        if (electrumError) throw electrumError;
        throw "connection refused";
      case "entity_core":
        return (await fetch("/__e2e/entity-index.bin")).arrayBuffer();
      case "entity_lookup":
        return [];
      case "entity_full_open":
        return null;
      case "entity_full_check":
        return false;
      case "entity_full_download":
        throw "offline";
      // The LPM itself is covered by the Rust and WASM tests; null = no result, as on an error
      case "boltzmann_compute":
        return null;
      // Payjoin engine commands: answered in Node (mockTauri's payjoin option); none means no engine
      case "payjoin_parse_uri": case "payjoin_check": case "payjoin_start": case "payjoin_next_request":
      case "payjoin_process_response": case "payjoin_resume": case "payjoin_version": {
        const f = (w as unknown as { __e2ePayjoin?: (c: string, a: Args) => Promise<string> }).__e2ePayjoin;
        if (!f) throw "payjoin engine unavailable";
        return f(cmd, args);
      }
      // Payjoin receive engine commands: answered in Node (mockTauri's payjoinReceive option)
      case "payjoin_recv_create": case "payjoin_recv_next_request": case "payjoin_recv_process_response": case "payjoin_recv_original":
      case "payjoin_recv_check": case "payjoin_recv_contribute": case "payjoin_recv_to_sign": case "payjoin_recv_finalize":
      case "payjoin_recv_cancel": case "payjoin_recv_classify": case "payjoin_recv_close": case "payjoin_recv_resume": {
        const f = (w as unknown as { __e2ePayjoinRecv?: (c: string, a: Args) => Promise<string> }).__e2ePayjoinRecv;
        if (!f) throw "payjoin engine unavailable";
        return f(cmd, args);
      }
      // The relay CONNECT bootstrap of OHTTP keys: answered in Node (mockTauri's ohttpKeys option)
      case "payjoin_ohttp_keys": {
        const f = (w as unknown as { __e2eOhttpKeys?: (relay: string, directory: string) => Promise<string> }).__e2eOhttpKeys;
        if (!f) throw "relay unreachable";
        const res = JSON.parse(await f(String(args.relay), String(args.directory))) as { ok?: string | null; error?: string };
        if (res.error !== undefined || !res.ok) throw res.error ?? "relay unreachable";
        return res.ok;
      }
      // USB hardware wallets: answered in Node (mockTauri's hw option); none means no device
      case "hw_list": case "hw_fingerprint": case "hw_xpub": case "hw_sign_psbt": case "hw_display_address": {
        const f = (w as unknown as { __e2eHw?: (c: string, a: Args) => Promise<string> }).__e2eHw;
        if (!f) { if (cmd === "hw_list") return []; throw "not-found"; }
        const res = JSON.parse(await f(cmd, args)) as { ok?: unknown; error?: string };
        if (res.error !== undefined) throw res.error;
        return res.ok;
      }
      case "plugin:event|listen":
        return args.handler;
      case "plugin:menu|new":
        menus.push(args.options);
        return [rid++, `menu-${rid}`];
      default:
        // window, webview, menu calls, deep-link, startup_link, ...: nothing to return
        return null;
    }
  }

  w.__TAURI_INTERNALS__ = {
    invoke,
    transformCallback: (cb?: (data: unknown) => void, once = false) => {
      const id = nextId++;
      callbacks.set(id, (data) => {
        if (once) callbacks.delete(id);
        cb?.(data);
      });
      return id;
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
    runCallback: (id: number, data: unknown) => callbacks.get(id)?.(data),
    callbacks,
    convertFileSrc: (p: string) => p,
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    plugins: {},
  };
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
}
