import { describe, it, expect } from "vitest";
import { crumbsFor } from "../breadcrumbs";

const TX = "8cbe3322aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaf85a";
const labels = (p: string, h = "") => crumbsFor(p, h).map((c) => c.label + (c.detail ? ` ${c.detail}` : "") + (c.href ? `>${c.href}` : ""));

describe("crumbsFor", () => {
  it("is just the section on a section root", () => {
    expect(labels("/")).toEqual(["Scan"]);
    expect(labels("/graph/")).toEqual(["Graph"]);
  });
  it("adds what is open, and links back to the section", () => {
    expect(labels("/", `#tx=${TX}`)).toEqual(["Scan>/", "Transaction 8cbe3322...f85a"]);
    expect(labels("/graph/", `#txid=${TX}`)).toEqual(["Graph>/graph/", "Transaction 8cbe3322...f85a"]);
  });
  it("never shows an xpub", () => {
    const c = crumbsFor("/", "#xpub=zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs");
    expect(c.map((x) => x.label)).toEqual(["Scan", "Wallet"]);
    expect(JSON.stringify(c)).not.toContain("zpub");
  });
  it("puts sub-pages under their section", () => {
    expect(labels("/observatory/p2p/")).toEqual(["Observatory>/observatory/", "P2P markets"]);
    expect(labels("/observatory/payjoin/")).toEqual(["Observatory>/observatory/", "Payjoin"]);
    expect(labels("/glossary/")).toEqual(["Learn>/guide/", "Glossary"]);
    expect(labels("/guide/labeling/")).toEqual(["Learn>/guide/", "Labeling"]);
  });
});

describe("crumbsFor: Wallets", () => {
  it("is its own section", () => {
    expect(crumbsFor("/wallets/", "")).toEqual([{ key: "connect.menu.label", label: "Wallets" }]);
  });
});
