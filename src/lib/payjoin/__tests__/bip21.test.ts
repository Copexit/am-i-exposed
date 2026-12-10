import { describe, it, expect } from "vitest";
import { parseBip21 } from "../bip21";

const MAIN = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const TEST = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const PJ = "https://pj.example/session?x=1&y=2";

describe("parseBip21", () => {
  it("parses an uppercase URI", () => {
    const r = parseBip21(`BITCOIN:${MAIN.toUpperCase()}?AMOUNT=0.0001&PJ=${encodeURIComponent(PJ.toUpperCase())}`, "mainnet");
    expect(r).toMatchObject({ address: MAIN, amountSat: 10000, pj: PJ.toUpperCase() });
  });
  it("parses decimals exactly", () => {
    const r = parseBip21(`bitcoin:${MAIN}?amount=0.1`, "mainnet");
    expect(r).toMatchObject({ amountSat: 10_000_000 });
  });
  it("rejects more than 8 decimals", () => {
    expect(parseBip21(`bitcoin:${MAIN}?amount=0.000000001`, "mainnet")).toEqual({ error: "bad-amount" });
  });
  it("accepts req-pj and decodes once", () => {
    const r = parseBip21(`bitcoin:${MAIN}?req-pj=${encodeURIComponent(PJ)}&pjos=0`, "mainnet");
    expect(r).toMatchObject({ pj: PJ, pjos: false });
  });
  it("rejects unknown required keys", () => {
    expect(parseBip21(`bitcoin:${MAIN}?req-foo=1`, "mainnet")).toEqual({ error: "unknown-required" });
  });
  it("rejects a testnet address on mainnet", () => {
    expect(parseBip21(`bitcoin:${TEST}`, "mainnet")).toEqual({ error: "network" });
  });
  it("a garbage address is not a payment request", () => {
    expect(parseBip21("bitcoin:notanaddress?amount=1", "mainnet")).toEqual({ error: "not-bip21" });
  });
  it("rejects a plain address", () => {
    expect(parseBip21(MAIN, "mainnet")).toEqual({ error: "not-bip21" });
  });
  it("keeps label, message and trimmed uri", () => {
    const u = `bitcoin:${MAIN}?label=A%20B&message=hi`;
    expect(parseBip21(`  ${u}\n`, "mainnet")).toMatchObject({ label: "A B", message: "hi", amountSat: null, pj: null, uri: u });
  });
});
