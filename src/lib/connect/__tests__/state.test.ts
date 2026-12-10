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
  it("confirm moves 3 -> 4 with fingerprint and path", () => {
    const at3 = connectReducer(at2, { type: "imported", result: wallet });
    expect(connectReducer(at3, { type: "confirm", fingerprint: "deadbeef", accountPath: "m/84'/0'/0'" })).toMatchObject({
      step: 4, fingerprint: "deadbeef", accountPath: "m/84'/0'/0'", payload: "p",
    });
    expect(connectReducer(at3, { type: "confirm", fingerprint: null, accountPath: null })).toMatchObject({ step: 4, fingerprint: null, accountPath: null });
  });
  it("confirm outside step 3 is a no-op", () => {
    expect(connectReducer(at2, { type: "confirm", fingerprint: "deadbeef", accountPath: null })).toBe(at2);
  });
  it("back from 3 returns to step 2 and clears the payload", () => {
    const at3 = connectReducer(at2, { type: "imported", result: wallet });
    expect(connectReducer(at3, { type: "back" })).toMatchObject({ step: 2, deviceId: dev.id, payload: null, parsed: null, network: null, error: null });
  });
  it("connectionOk moves 4 -> 5 and sets connectionAck", () => {
    const at4 = connectReducer(connectReducer(at2, { type: "imported", result: wallet }), { type: "confirm", fingerprint: null, accountPath: null });
    expect(connectReducer(at4, { type: "connectionOk" })).toMatchObject({ step: 5, connectionAck: true, payload: "p" });
  });
  it("connectionOk outside step 4 is a no-op", () => {
    expect(connectReducer(at2, { type: "connectionOk" })).toBe(at2);
  });
  it("back from 4 returns to step 3 and keeps the payload", () => {
    const at4 = connectReducer(connectReducer(at2, { type: "imported", result: wallet }), { type: "confirm", fingerprint: "deadbeef", accountPath: null });
    expect(connectReducer(at4, { type: "back" })).toMatchObject({ step: 3, payload: "p", parsed });
  });
  const at5 = connectReducer(connectReducer(connectReducer(at2, { type: "imported", result: wallet }), { type: "confirm", fingerprint: null, accountPath: null }), { type: "connectionOk" });
  it("storage moves 5 -> 6 and keeps the choice", () => {
    const choice = { kind: "remember", encrypt: true, name: "Savings" } as const;
    expect(connectReducer(at5, { type: "storage", choice })).toMatchObject({ step: 6, storage: choice, payload: "p" });
    expect(connectReducer(at5, { type: "storage", choice: { kind: "session", name: "" } }).storage).toEqual({ kind: "session", name: "" });
  });
  it("storage outside step 5 is a no-op", () => {
    expect(connectReducer(at2, { type: "storage", choice: { kind: "session", name: "" } })).toBe(at2);
  });
  it("back from 5 returns to step 4; back on step 6 (scan running) is a no-op", () => {
    expect(connectReducer(at5, { type: "back" }).step).toBe(4);
    const at6 = connectReducer(at5, { type: "storage", choice: { kind: "session", name: "" } });
    expect(connectReducer(at6, { type: "back" })).toBe(at6);
  });
  it("cancelSync moves 6 -> 5 and drops the choice; elsewhere a no-op", () => {
    const at6 = connectReducer(at5, { type: "storage", choice: { kind: "session", name: "" } });
    expect(connectReducer(at6, { type: "cancelSync" })).toMatchObject({ step: 5, storage: null, payload: "p", connectionAck: true });
    expect(connectReducer(at5, { type: "cancelSync" })).toBe(at5);
  });
});
