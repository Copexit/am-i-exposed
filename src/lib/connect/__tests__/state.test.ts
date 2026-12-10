import { describe, it, expect } from "vitest";
import { connectReducer, initialConnect, type ConnectState } from "../state";
import { DEVICES } from "../devices";
import type { ParsedXpub } from "@/lib/bitcoin/descriptor";

const dev = DEVICES[0]!;
const parsed = { network: "testnet", xpub: "x" } as unknown as ParsedXpub;
const wallet = { kind: "wallet", payload: "p", parsed } as const;
const at2: ConnectState = connectReducer(initialConnect, { type: "open", deviceId: dev.id });

describe("connectReducer", () => {
  it("open with a known id goes to step 2 with the first method", () => {
    expect(at2).toMatchObject({ step: 2, deviceId: dev.id, method: dev.importVia[0] });
  });
  it("open with unknown or null id stays on step 1", () => {
    expect(connectReducer(initialConnect, { type: "open", deviceId: "nope" }).step).toBe(1);
    expect(connectReducer(initialConnect, { type: "open", deviceId: null })).toEqual(initialConnect);
  });
  it("device goes to step 2, first method, error cleared", () => {
    const s = connectReducer({ ...initialConnect, error: "invalid" }, { type: "device", id: dev.id });
    expect(s).toMatchObject({ step: 2, deviceId: dev.id, method: dev.importVia[0], error: null });
  });
  it("method keeps the step and clears the error", () => {
    const s = connectReducer({ ...at2, error: "invalid" }, { type: "method", via: "paste" });
    expect(s).toMatchObject({ step: 2, method: "paste", error: null });
  });
  it("imported wallet sets payload, parsed, network and step 3", () => {
    expect(connectReducer(at2, { type: "imported", result: wallet })).toMatchObject({
      step: 3, payload: "p", parsed, network: "testnet", error: null,
    });
  });
  it("imported refusals set error and keep the step", () => {
    for (const kind of ["multisig", "transaction", "invalid"] as const) {
      expect(connectReducer(at2, { type: "imported", result: { kind } })).toMatchObject({ step: 2, error: kind });
    }
  });
  it("fileError sets error and keeps the step", () => {
    expect(connectReducer(at2, { type: "fileError", error: "file-too-large" })).toMatchObject({ step: 2, error: "file-too-large" });
  });
  it("back from 2 returns to step 1, clears import data, keeps the device", () => {
    const s = connectReducer({ ...at2, payload: "p", parsed, error: "invalid" }, { type: "back" });
    expect(s).toMatchObject({ step: 1, deviceId: dev.id, payload: null, parsed: null, error: null });
  });
  it("back on step 1 is a no-op", () => {
    expect(connectReducer(initialConnect, { type: "back" })).toBe(initialConnect);
  });
  it("a wallet import clears a previous error", () => {
    const s = connectReducer({ ...at2, error: "invalid" }, { type: "imported", result: wallet });
    expect(s.error).toBeNull();
  });
  it("device with an unknown id falls back to step 1 and clears device and method", () => {
    const s = connectReducer({ ...at2, error: "invalid" }, { type: "device", id: "nope" });
    expect(s).toMatchObject({ step: 1, deviceId: null, method: null, error: null });
  });
  it("open discards earlier state", () => {
    const dirty: ConnectState = { ...connectReducer(at2, { type: "imported", result: wallet }), connectionAck: true, error: "invalid" };
    expect(connectReducer(dirty, { type: "open", deviceId: null })).toEqual(initialConnect);
    expect(connectReducer(dirty, { type: "open", deviceId: dev.id })).toEqual(at2);
  });
});
