// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { dataTargetAt, urlRevealsData } from "../data-target";

const TXID = "0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4";
const ADDR = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";

function el(html: string): Element {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div.querySelector("[data-hit]") ?? div;
}

describe("dataTargetAt", () => {
  it("finds a txid in the element text", () => {
    expect(dataTargetAt(el(`<span data-hit>${TXID}</span>`), "mainnet")).toEqual({ kind: "txid", value: TXID });
  });
  it("reads the full value from title when the text is truncated", () => {
    expect(dataTargetAt(el(`<button title="${ADDR}"><span data-hit>bc1qar...5mdq</span></button>`), "mainnet")).toEqual({ kind: "address", value: ADDR });
  });
  it("ignores ordinary text", () => {
    expect(dataTargetAt(el(`<p data-hit>Change output likely identifiable</p>`), "mainnet")).toBeNull();
  });
});

describe("urlRevealsData", () => {
  it("flags explorer links with a txid or address", () => {
    expect(urlRevealsData(`https://mempool.space/tx/${TXID}`)).toBe(true);
    expect(urlRevealsData(`https://mempool.space/address/${ADDR}`)).toBe(true);
  });
  it("still asks when the URL has malformed escapes", () => {
    expect(urlRevealsData(`https://explorer.example/tx/${TXID}?q=%E0%A4%A`)).toBe(true);
  });
  it("lets plain links through", () => {
    expect(urlRevealsData("https://github.com/Copexit/am-i-exposed")).toBe(false);
    expect(urlRevealsData("https://am-i.exposed/")).toBe(false);
  });
});
