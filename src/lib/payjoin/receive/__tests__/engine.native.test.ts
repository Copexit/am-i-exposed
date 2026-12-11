import { describe, expect, it, vi } from "vitest";

// Replies shaped enough for each facade to map them
const ORIGINAL = {
  original_psbt_b64: "", fallback_tx_hex: "", fee_rate_sat_vb: 1, version: 2, inputs: [], outputs: [],
  params: { min_fee_rate_sat_vb: 1, max_additional_fee_sat: null, fee_output_index: null, output_substitution: false },
};
const REPLY: Record<string, unknown> = {
  payjoin_recv_original: ORIGINAL,
  payjoin_recv_to_sign: "psbt",
  payjoin_recv_classify: "payjoin",
};
const invoke = vi.fn(async (cmd: string) => JSON.stringify({ ok: REPLY[cmd] ?? { events_appended: [], events: [] } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

describe("receive engine in the apps: Tauri command names and argument keys match src-tauri/src/payjoin.rs", () => {
  it("calls each payjoin_recv_* command with its camelCase arguments", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    const { loadReceiveEngine } = await import("../engine");
    const e = await loadReceiveEngine();
    await e.recvCreate("s", { address: "tb1q", directory: "https://d", ohttpKeysB64: "k", expirySecs: 60, amountSat: 5 });
    await e.recvNextRequest("s", "https://r");
    await e.recvProcessResponse("s", "q", 200, "b");
    await e.recvOriginal("s");
    await e.recvCheck("s", { broadcastOk: true, owned: [false], seen: [false], outputs: [true] });
    await e.recvContribute("s", [{ outpoint: "t:0", value: 1, scriptHex: "00", kind: "p2wpkh" }], 3);
    await e.recvToSign("s");
    await e.recvFinalize("s", "signed");
    await e.recvCancel("s");
    await e.recvClassify("s", "tx");
    await e.recvClose("s", "tx");
    await e.recvResume("s", ["e"]);
    expect(invoke.mock.calls).toEqual([
      ["payjoin_recv_create", { id: "s", address: "tb1q", directory: "https://d", ohttpKeysB64: "k", expirySecs: 60, amountSat: 5 }],
      ["payjoin_recv_next_request", { id: "s", relay: "https://r" }],
      ["payjoin_recv_process_response", { id: "s", reqId: "q", status: 200, bodyB64: "b" }],
      ["payjoin_recv_original", { id: "s" }],
      ["payjoin_recv_check", { id: "s", answers: JSON.stringify({ broadcast_ok: true, owned: [false], seen: [false], outputs: [true] }) }],
      ["payjoin_recv_contribute", {
        id: "s", candidates: JSON.stringify([{ outpoint: "t:0", value: 1, script_hex: "00", kind: "p2wpkh", redeem_script_hex: null }]), maxFeeRateSatVb: 3,
      }],
      ["payjoin_recv_to_sign", { id: "s" }],
      ["payjoin_recv_finalize", { id: "s", signedPsbtB64: "signed" }],
      ["payjoin_recv_cancel", { id: "s" }],
      ["payjoin_recv_classify", { id: "s", txHex: "tx" }],
      ["payjoin_recv_close", { id: "s", txHex: "tx" }],
      ["payjoin_recv_resume", { id: "s", events: JSON.stringify(["e"]) }],
    ]);
    vi.unstubAllEnvs();
  });
});
