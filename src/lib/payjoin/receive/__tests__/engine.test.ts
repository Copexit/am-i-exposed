import { readFileSync } from "fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PayjoinEngineError } from "../../engine-error";
import { createReceiveEngine } from "../engine";
import { createFakeReceiveEngine } from "./fake-receive-engine";

const ok = (v: unknown) => JSON.stringify({ ok: v });

function stub(replies: Record<string, unknown>) {
  const calls: [string, unknown[]][] = [];
  const engine = createReceiveEngine(async (fn, args) => {
    calls.push([fn, args]);
    return ok(replies[fn]);
  });
  return { engine, calls };
}

describe("createReceiveEngine", () => {
  it("converts every reply to camelCase and sends snake_case arguments", async () => {
    const { engine, calls } = stub({
      recv_create: { events: ["e"], uri: "bitcoin:x", expires_at: 9, mailbox_hash: "ab" },
      recv_next_request: { req_id: "r", url: "u", body_b64: "b", content_type: "c" },
      recv_process_response: { events_appended: ["p"], outcome: "waiting", relay_suspect: true, error: null },
      recv_original: {
        original_psbt_b64: "ps", fallback_tx_hex: "tx", fee_rate_sat_vb: 2.5, version: 1,
        inputs: [{ outpoint: "t:0", script_hex: "s", value: 5, script_type: "p2wpkh" }],
        outputs: [{ script_hex: "o", value: 4 }],
        params: { min_fee_rate_sat_vb: 1, max_additional_fee_sat: null, fee_output_index: 0, output_substitution: true },
      },
      recv_check: { events_appended: ["c"], state: "wants-outputs", error: null },
      recv_contribute: { events_appended: ["k"], to_sign_b64: "ts", chosen: "t:1", receiver_fee_sat: 3, sender_fee_sat: 4 },
      recv_to_sign: "psbt",
      recv_finalize: { events_appended: ["f"] },
      recv_cancel: { events_appended: ["x"], fallback_tx_hex: "fb" },
      recv_classify: "payjoin",
      recv_close: { events_appended: ["z"] },
      recv_resume: { state: "monitor", fallback_tx_hex: null },
    });
    expect(await engine.recvCreate("i", { address: "a", directory: "d", ohttpKeysB64: "k", expirySecs: 60 }))
      .toEqual({ events: ["e"], uri: "bitcoin:x", expiresAt: 9, mailboxHash: "ab" });
    expect(calls[0]![1]).toEqual(["i", "a", "d", "k", 60, null]);
    expect(await engine.recvNextRequest("i", "r")).toEqual({ reqId: "r", url: "u", bodyB64: "b", contentType: "c" });
    expect(await engine.recvProcessResponse("i", "r", 200, "")).toEqual({
      eventsAppended: ["p"], outcome: "waiting", relaySuspect: true, error: null,
    });
    expect(await engine.recvOriginal("i")).toEqual({
      originalPsbtB64: "ps", fallbackTxHex: "tx", feeRateSatVb: 2.5, version: 1,
      inputs: [{ outpoint: "t:0", scriptHex: "s", value: 5, scriptType: "p2wpkh" }],
      outputs: [{ scriptHex: "o", value: 4 }],
      params: { minFeeRateSatVb: 1, maxAdditionalFeeSat: null, feeOutputIndex: 0, outputSubstitution: true },
    });
    expect(await engine.recvCheck("i", { broadcastOk: true, owned: [false], seen: [false], outputs: [true] }))
      .toEqual({ eventsAppended: ["c"], state: "wants-outputs", error: null });
    expect(JSON.parse(calls.at(-1)![1][1] as string)).toEqual({ broadcast_ok: true, owned: [false], seen: [false], outputs: [true] });
    expect(await engine.recvContribute("i", [{ outpoint: "t:1", value: 7, scriptHex: "s", kind: "p2wpkh" }], 3))
      .toEqual({ eventsAppended: ["k"], toSignB64: "ts", chosen: "t:1", receiverFeeSat: 3, senderFeeSat: 4 });
    expect(JSON.parse(calls.at(-1)![1][1] as string)).toEqual([
      { outpoint: "t:1", value: 7, script_hex: "s", kind: "p2wpkh", redeem_script_hex: null },
    ]);
    expect(calls.at(-1)![1][2]).toBe(3);
    expect(await engine.recvToSign("i")).toBe("psbt");
    expect(await engine.recvFinalize("i", "s")).toEqual(["f"]);
    expect(await engine.recvCancel("i")).toEqual({ eventsAppended: ["x"], fallbackTxHex: "fb" });
    expect(await engine.recvClassify("i", "tx")).toBe("payjoin");
    expect(await engine.recvClose("i", "tx")).toEqual(["z"]);
    expect(await engine.recvResume("i", ["e"])).toEqual({ state: "monitor", fallbackTxHex: null });
    expect(calls.at(-1)![1]).toEqual(["i", '["e"]']);
  });

  it("throws PayjoinEngineError with the kind and the inner message", async () => {
    const engine = createReceiveEngine(async () =>
      JSON.stringify({ error: { kind: "no-payjoin", message: "fee-limit" } }));
    const err = await engine.recvContribute("i", [], 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PayjoinEngineError);
    expect(err).toMatchObject({ kind: "no-payjoin", message: "fee-limit" });
  });
});

/** A stand-in for public/workers/payjoin.worker.js: replies `{ ok: <fn name> }` to every request. */
class StubWorker {
  /** What "missing_exports" answers: the FNS names the stubbed WASM build lacks */
  static missing: string[] = [];
  static made: { url: string; got: { id: number; fn: string; args: unknown[] }[] }[] = [];
  onmessage: ((e: { data: { id: number; result: string } }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  private got: { id: number; fn: string; args: unknown[] }[] = [];
  constructor(url: string) { StubWorker.made.push({ url, got: this.got }); }
  postMessage(m: { id: number; fn: string; args: unknown[] }) {
    this.got.push(m);
    const ok = m.fn === "recv_resume" ? { state: "polling", fallback_tx_hex: null } : m.fn === "missing_exports" ? StubWorker.missing : m.fn;
    queueMicrotask(() => this.onmessage?.({ data: { id: m.id, result: JSON.stringify({ ok }) } }));
  }
  terminate() {}
}

describe("loadReceiveEngine on the website", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); StubWorker.made = []; StubWorker.missing = []; });

  it("resolves through the Payjoin worker, the same one (and engine) sending uses", async () => {
    vi.resetModules();
    vi.stubGlobal("Worker", StubWorker);
    const { loadReceiveEngine } = await import("../engine");
    const { loadPayjoinEngine } = await import("../../engine");
    const rx = await loadReceiveEngine();
    expect(await rx.recvResume("i", ["e"])).toEqual({ state: "polling", fallbackTxHex: null });
    expect(await (await loadPayjoinEngine()).version()).toBe("version");
    expect(StubWorker.made.map((w) => w.url)).toEqual(["/workers/payjoin.worker.js"]);
    expect(StubWorker.made[0]!.got.map(({ fn, args }) => [fn, args])).toEqual([["missing_exports", []], ["recv_resume", ["i", '["e"]']], ["version", []]]);
  });

  it("a WASM build without the recv_* exports: refused as engine-outdated, nothing else asked", async () => {
    vi.resetModules();
    vi.stubGlobal("Worker", StubWorker);
    StubWorker.missing = ["recv_create", "recv_resume"];
    const { loadReceiveEngine } = await import("../engine");
    await expect(loadReceiveEngine()).rejects.toMatchObject({ kind: "unsupported", message: "engine-outdated" });
    expect(StubWorker.made[0]!.got.map(({ fn }) => fn)).toEqual(["missing_exports"]);
  });
});

describe("the committed WASM build", () => {
  it("exports every function the worker maps (public/workers/payjoin.worker.js FNS)", () => {
    const worker = readFileSync("public/workers/payjoin.worker.js", "utf-8");
    const glue = readFileSync("public/wasm/payjoin/payjoin_send_rs.js", "utf-8");
    const fns = [...worker.slice(worker.indexOf("const FNS"), worker.indexOf("};")).matchAll(/"(pj_\w+)"/g)].map((m) => m[1]!);
    expect(fns).toContain("pj_recv_create");
    expect(fns.length).toBe(19);
    expect(fns.filter((f) => !new RegExp(`export function ${f}\\(`).test(glue))).toEqual([]);
  });
});

describe("createFakeReceiveEngine", () => {
  it("runs scripted methods and fails loudly on the rest", async () => {
    const f = createFakeReceiveEngine({ recvToSign: async () => "p" });
    expect(await f.recvToSign("i")).toBe("p");
    await expect(f.recvCancel("i")).rejects.toThrow("recvCancel not scripted");
  });
});
