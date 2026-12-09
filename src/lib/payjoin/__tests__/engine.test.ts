import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PayjoinEngine } from "../engine";

const stub = (tag: string): PayjoinEngine =>
  ({ version: async () => tag }) as unknown as PayjoinEngine;

let webEvals = 0;
let nativeEvals = 0;

beforeEach(() => {
  vi.resetModules();
  webEvals = 0;
  nativeEvals = 0;
  vi.doMock("../engine-web", () => {
    webEvals++;
    return { createWebEngine: () => stub("web") };
  });
  vi.doMock("../engine-native", () => {
    nativeEvals++;
    return { createNativeEngine: () => stub("native") };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.doUnmock("../engine-web");
  vi.doUnmock("../engine-native");
});

describe("loadPayjoinEngine", () => {
  it("does not evaluate either engine module on import (lazy)", async () => {
    await import("../engine");
    expect(webEvals).toBe(0);
    expect(nativeEvals).toBe(0);
  });

  it("picks the web engine by default and loads once", async () => {
    const { loadPayjoinEngine } = await import("../engine");
    const a = await loadPayjoinEngine();
    const b = await loadPayjoinEngine();
    expect(a).toBe(b);
    expect(await a.version()).toBe("web");
    expect(webEvals).toBe(1);
    expect(nativeEvals).toBe(0);
  });

  it("picks the native engine when NEXT_PUBLIC_DESKTOP=1", async () => {
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    const { loadPayjoinEngine } = await import("../engine");
    expect(await (await loadPayjoinEngine()).version()).toBe("native");
    expect(webEvals).toBe(0);
  });
});

describe("createJsonEngine", () => {
  const ok = (v: unknown) => JSON.stringify({ ok: v });

  it("maps camelCase to snake_case and back", async () => {
    const calls: [string, unknown[]][] = [];
    const { createJsonEngine } = await import("../json-engine");
    const e = createJsonEngine(async (fn, args) => {
      calls.push([fn, args]);
      if (fn === "parse_uri") {
        return ok({ address: "bc1q", amount_sat: 5, label: null, message: null,
          pj: { version: "v2", expires_at: 9, mailbox_id_hash: "ab", output_substitution: false } });
      }
      if (fn === "next_request") return ok({ req_id: "r", url: "u", body_b64: "AA==", content_type: "message/ohttp-req" });
      if (fn === "process_response") {
        return ok({ events_appended: ["e"], outcome: "proposal", proposal_psbt_b64: "P", error: null, relay_suspect: true });
      }
      return ok(null);
    });
    const p = await e.parseUri("bitcoin:x");
    expect(p).toMatchObject({ amountSat: 5, pj: { expiresAt: 9, mailboxIdHash: "ab", outputSubstitution: false } });
    expect(await e.nextRequest("s", "https://r")).toEqual({ reqId: "r", url: "u", bodyB64: "AA==", contentType: "message/ohttp-req" });
    expect(await e.processResponse("s", "r", 200, "")).toMatchObject({
      eventsAppended: ["e"], proposalPsbtB64: "P", relaySuspect: true,
    });
    await e.check("psbt", "uri", { feeContributionSat: 1, changeIndex: 0, minFeeRate: 2, lockOutput: true });
    expect(JSON.parse(calls.at(-1)![1][2] as string)).toEqual({
      fee_contribution_sat: 1, change_index: 0, min_fee_rate_sat_vb: 2, lock_output: true,
    });
    await e.resume("s", ["a"]);
    expect(calls.at(-1)).toEqual(["resume", ["s", JSON.stringify(["a"])]]);
  });

  it("throws PayjoinEngineError for a JSON error", async () => {
    const { createJsonEngine } = await import("../json-engine");
    const { PayjoinEngineError } = await import("../engine");
    const e = createJsonEngine(async () => JSON.stringify({ error: { kind: "expired", message: "gone" } }));
    await expect(e.version()).rejects.toMatchObject({ kind: "expired", message: "gone" });
    await expect(e.version()).rejects.toBeInstanceOf(PayjoinEngineError);
  });

  it("maps a worker trap to unknown-session", async () => {
    const { createJsonEngine } = await import("../json-engine");
    const e = createJsonEngine(async () => { throw new Error("trap: unreachable"); });
    await expect(e.version()).rejects.toMatchObject({ kind: "unknown-session" });
  });
});

describe("relayPost", () => {
  const req = { reqId: "r", url: "https://relay/x", bodyB64: "AAH/", contentType: "message/ohttp-req" };

  it("sends the bytes and returns base64 of the response", async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 255]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { relayPost } = await import("../engine");
    const r = await relayPost(req);
    expect(r).toEqual({ status: 200, bodyB64: "AQL/" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(req.url);
    expect(init.method).toBe("POST");
    expect(Array.from(init.body as Uint8Array)).toEqual([0, 1, 255]);
    expect(init.headers).toEqual({ "content-type": "message/ohttp-req" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("maps a network error to status 0", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("net"); }));
    const { relayPost } = await import("../engine");
    expect(await relayPost(req)).toEqual({ status: 0, bodyB64: "" });
  });
});
