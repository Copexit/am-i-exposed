import { describe, it, expect } from "vitest";
import { appConnection, connectionGrade, WHO_SEES, type ConnectionCtx, type ConnectionRow } from "../connection";
import type { Setup } from "@/lib/native-backend";

const web = (o: Partial<Extract<ConnectionCtx, { app: false }>> = {}): ConnectionCtx => ({
  app: false, isUmbrel: false, customApiUrl: null, onionPage: false, tor: false, ...o,
});
const app = (o: Partial<Setup> = {}): ConnectionCtx => ({
  app: true, setup: { server: "public", url: "", route: "direct", proxy: null, ...o },
});

describe("connectionGrade", () => {
  const cases: [string, ConnectionCtx, ConnectionRow, "high" | "medium" | "good"][] = [
    ["hosted + mempool.space", web(), "hosted-public", "high"],
    ["Tor browser", web({ tor: true }), "tor-public", "medium"],
    ["onion page", web({ onionPage: true }), "tor-public", "medium"],
    ["hosted + own node", web({ customApiUrl: "http://192.168.1.5:3006/api" }), "hosted-own", "good"],
    ["umbrel", web({ isUmbrel: true }), "self-hosted", "good"],
    ["app direct", app(), "app-public", "high"],
    ["app builtin Tor", app({ route: "builtin" }), "app-tor", "medium"],
    ["app own mempool", app({ server: "mempool", url: "http://x.local/api" }), "app-own", "good"],
  ];
  it.each(cases)("%s", (_n, ctx, row, severity) => {
    expect(connectionGrade(ctx)).toMatchObject({ row, severity });
  });

  it("app custom server on mempool.space or its onion is public", () => {
    const onion = "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api";
    expect(connectionGrade(app({ server: "mempool", url: "https://mempool.space/api" }))).toMatchObject({ row: "app-public", severity: "high" });
    expect(connectionGrade(app({ server: "mempool", url: "https://a.mempool.space/api", route: "builtin" }))).toMatchObject({ row: "app-tor" });
    expect(connectionGrade(app({ server: "mempool", url: onion, route: "direct" }))).toMatchObject({ row: "app-public" });
    expect(connectionGrade(app({ server: "mempool", url: onion, route: "builtin" }))).toMatchObject({ row: "app-tor" });
    expect(connectionGrade(app({ server: "mempool", url: "https://my-vps.example.org/api" }))).toMatchObject({ row: "app-own" });
  });

  it("app external Tor route is app-tor", () => {
    expect(connectionGrade(app({ route: "external", proxy: "socks5://127.0.0.1:9050" })).row).toBe("app-tor");
  });

  it("a custom URL beats Umbrel, as in resolveNetworkConfig", () => {
    expect(connectionGrade(web({ isUmbrel: true, customApiUrl: "https://mempool.space/api" })).row).toBe("hosted-public");
    expect(connectionGrade(web({ isUmbrel: true, customApiUrl: "http://192.168.1.5/api" })).row).toBe("hosted-own");
  });

  it("public-hostname custom URL is hosted-public", () => {
    expect(connectionGrade(web({ customApiUrl: "https://mempool.example.org/api" })).row).toBe("hosted-public");
  });

  it("checking resolves to tor-public on an onion page or mempool onion", () => {
    expect(connectionGrade(web({ tor: "checking", onionPage: true })).row).toBe("tor-public");
    expect(connectionGrade(web({ tor: "checking", customApiUrl: "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api" })).row).toBe("tor-public");
  });

  it("mempool.space onion as custom URL is tor-public", () => {
    const g = connectionGrade(web({ customApiUrl: "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api" }));
    expect(g).toMatchObject({ row: "tor-public", severity: "medium" });
  });

  it("own onion custom URL is hosted-own", () => {
    expect(connectionGrade(web({ customApiUrl: "http://myownnodeabcdefghij.onion/api" }))).toMatchObject({ row: "hosted-own", severity: "good" });
  });

  it("checking on a public backend never grades high", () => {
    expect(connectionGrade(web({ tor: "checking" }))).toEqual({ row: "checking", severity: null });
  });

  it("checking with Umbrel or own node does not wait", () => {
    expect(connectionGrade(web({ tor: "checking", isUmbrel: true })).row).toBe("self-hosted");
    expect(connectionGrade(web({ tor: "checking", customApiUrl: "http://localhost:3006/api" })).row).toBe("hosted-own");
  });

  it("flags electrum only for app own server", () => {
    expect(connectionGrade(app({ server: "electrum", url: "ssl://x.local:50002" }))).toMatchObject({ row: "app-own", electrum: true });
    expect(connectionGrade(app({ server: "mempool", url: "http://x.local" }))).toMatchObject({ electrum: false });
  });

  it("who-sees-what table", () => {
    const v = (r: ConnectionRow) => WHO_SEES[r].map((c) => `${c.value}${c.concern ? "!" : ""}`);
    expect(v("hosted-public")).toEqual(["mempool!", "mempool!", "amiEveryVisit!"]);
    expect(v("tor-public")).toEqual(["torHidden", "mempool!", "amiOnionEveryVisit!"]);
    expect(v("hosted-own")).toEqual(["yourNode", "yourNodeOnly", "amiEveryVisit!"]);
    expect(v("self-hosted")).toEqual(["yourNode", "yourNodeOnly", "yourNode"]);
    expect(v("app-public")).toEqual(["mempool!", "mempool!", "installedApp"]);
    expect(v("app-tor")).toEqual(["torHidden", "mempool!", "installedApp"]);
    expect(v("app-own")).toEqual(["yourServer", "yourServerOnly", "installedApp"]);
  });
  it("reads the host as the URL parser does: userinfo, case and a trailing dot do not hide mempool.space", () => {
    for (const url of ["https://user@mempool.space/api", "https://mempool.space./api", "https://MEMPOOL.space/api", "https://user:pw@a.mempool.space./api"]) {
      expect(connectionGrade(app({ server: "mempool", url })).row, url).toBe("app-public");
    }
    expect(connectionGrade(app({ server: "mempool", url: "https://mempool.space.evil.example/api" })).row).toBe("app-own");
    expect(connectionGrade(app({ server: "mempool", url: "https://notmempool.space/api" })).row).toBe("app-own");
  });
});

describe("appConnection", () => {
  const ONION = "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api";
  const setup = (o: Partial<Setup>): Setup => ({ server: "public", url: "", route: "direct", proxy: null, ...o });
  it("public direct names mempool.space", () => {
    expect(appConnection(setup({}))).toMatchObject({ grade: { row: "app-public" }, host: "mempool.space" });
  });
  it("public via Tor and mempool's onion name mempool.space", () => {
    expect(appConnection(setup({ route: "builtin" }))).toMatchObject({ grade: { row: "app-tor" }, host: "mempool.space" });
    expect(appConnection(setup({ server: "mempool", url: ONION, route: "builtin" }))).toMatchObject({ grade: { row: "app-tor" }, host: "mempool.space" });
  });
  it("own mempool names its host", () => {
    expect(appConnection(setup({ server: "mempool", url: "http://umbrel.local:3006/api" }))).toMatchObject({ grade: { row: "app-own" }, host: "umbrel.local" });
  });
  it("own Electrum names its host and flags electrum", () => {
    expect(appConnection(setup({ server: "electrum", url: "ssl://node.local:50002" }))).toMatchObject({ grade: { row: "app-own", electrum: true }, host: "node.local" });
  });
  it("an empty own url has no host", () => {
    expect(appConnection(setup({ server: "mempool", url: "" })).host).toBeNull();
  });
});
