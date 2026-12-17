import { describe, it, expect, vi, beforeEach } from "vitest";
import handler from "../worker.js";
import { createSvc } from "../svc.js";

const env = { ALLOWED_ORIGIN: "https://am-i.exposed" };
const cacheStore = new Map();
// Models Cloudflare's Cache API, which ignores URL fragments.
const cacheKey = (req) => { const u = new URL(req.url); u.hash = ""; return u.href; };
globalThis.caches = { default: {
  async match(req) { return cacheStore.get(cacheKey(req)) ?? null; },
  async put(req, res) { cacheStore.set(cacheKey(req), res); },
} };
const ctx = { waitUntil: (p) => p };
const TX = "c575fb58fc4221882a281ceebe051131b2cc397f738156a93877c93639909cea";
const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const post = (path, body) => handler.fetch(new Request(`https://w.dev${path}`, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: "https://am-i.exposed" }, body: JSON.stringify(body),
}), env, ctx);

beforeEach(() => { cacheStore.clear(); vi.restoreAllMocks(); });

describe("/svc route", () => {
  it("forwards a lookup with normalized params, rebuilt body, no-store, no cache", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ jsonrpc: "2.0", id: 1, result: { Matches: [] } }));
    const res = await post("/svc/wabisator/api.php", { jsonrpc: "2.0", id: 7, method: "search", params: { query: TX.toUpperCase() }, extra: "x" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://am-i.exposed");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://wabisator.com/api.php");
    expect(JSON.parse(init.body)).toEqual({ jsonrpc: "2.0", id: 1, method: "search", params: { query: TX } });
    expect(cacheStore.size).toBe(0);
  });

  it("rejects lookups with bad or extra params", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    for (const params of [{ query: "nope" }, { query: TX, more: 1 }, {}, null]) {
      const res = await post("/svc/wabisator/api.php", { jsonrpc: "2.0", method: "search", params });
      expect(res.status).toBe(400);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("rejects methods not in the registry", async () => {
    const res = await post("/svc/wabisator/api.php", { jsonrpc: "2.0", method: "graph", params: {} });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("DISALLOWED");
  });

  it("caches aggregate RPC per method and params", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ jsonrpc: "2.0", id: 1, result: { a: 1 } }));
    await post("/svc/wabisator/api.php", { jsonrpc: "2.0", method: "dashboard", params: {} });
    const res = await post("/svc/wabisator/api.php", { jsonrpc: "2.0", method: "dashboard", params: {} });
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("GET forwards only declared, validated query params", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ items: [] }));
    const res = await handler.fetch(new Request("https://w.dev/svc/whirlpoolstats/txs?page=0&evil=1"), env, ctx);
    expect(res.status).toBe(200);
    expect(f.mock.calls[0][0]).toBe("https://whirlpoolstats.xyz/api/txs?page=1");
  });

  it("404s unknown services and routes; 413 on huge bodies; 502 on upstream errors", async () => {
    expect((await handler.fetch(new Request("https://w.dev/svc/nope/x"), env, ctx)).status).toBe(404);
    expect((await handler.fetch(new Request("https://w.dev/svc/whirlpoolstats/admin"), env, ctx)).status).toBe(404);
    const big = await post("/svc/wabisator/api.php", { jsonrpc: "2.0", method: "dashboard", params: { pad: "x".repeat(70_000) } });
    expect(big.status).toBe(413);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("down", { status: 503 }));
    const bad = await post("/svc/wabisator/api.php", { jsonrpc: "2.0", method: "search", params: { query: TX } });
    expect(bad.status).toBe(502);
    expect(bad.headers.get("Cache-Control")).toBe("no-store");
  });

  it("hodlhodl: forwards validated offset plus fixed limit", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ status: "success", offers: [] }));
    const res = await handler.fetch(new Request("https://w.dev/svc/hodlhodl/api/v1/offers?pagination%5Boffset%5D=230&pagination%5Blimit%5D=9999&x=1"), env, ctx);
    expect(res.status).toBe(200);
    const u = new URL(f.mock.calls[0][0]);
    expect(u.origin + u.pathname).toBe("https://hodlhodl.com/api/v1/offers");
    expect(u.searchParams.get("pagination[offset]")).toBe("200");
    expect(u.searchParams.get("pagination[limit]")).toBe("100");
    expect(u.searchParams.has("x")).toBe(false);
  });

  it("onion-only service answers 404 ONION_ONLY without fetching", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    const res = await handler.fetch(new Request("https://w.dev/svc/robosats-bazaar/api/info/"), env, ctx);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("ONION_ONLY");
    expect(f).not.toHaveBeenCalled();
  });

  it("robosats clearnet info is edge-cached with its ttl", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ version: { major: 0 } }));
    await handler.fetch(new Request("https://w.dev/svc/robosats-temple/api/info/"), env, ctx);
    const res = await handler.fetch(new Request("https://w.dev/svc/robosats-temple/api/info/"), env, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe("https://unsafe.templeofsats.org/api/info/");
  });

  it("a nostr route declared as POST or lookup is MISCONFIGURED", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    const filter = { kinds: [1], limit: 1 };
    const svc = createSvc({ services: [
      { id: "n", relays: ["wss://r"], routes: [{ path: "/o", http: "GET", class: "lookup", nostr: { filter } }] },
      { id: "p", relays: ["wss://r"], routes: [{ path: "/o", http: "POST", class: "aggregate", nostr: { filter } }] },
    ] });
    const res = await svc(new Request("https://w.dev/svc/n/o"), new URL("https://w.dev/svc/n/o"), ctx, {});
    expect(res.status).toBe(500);
    const post2 = await svc(new Request("https://w.dev/svc/p/o", { method: "POST", body: "{}" }), new URL("https://w.dev/svc/p/o"), ctx, {});
    expect(post2.status).toBe(500);
    expect(f).not.toHaveBeenCalled();
  });

});

describe("fail-closed class handling", () => {
  const fake = { services: [{ id: "x", base: "https://x.dev", routes: [
    { path: "/rpc", http: "POST", rpc: { typo: { class: "lookpu", ttl: 60, params: { query: "txid" } }, none: {} } },
    { path: "/get", http: "GET" },
  ] }] };
  const svc = createSvc(fake);
  const call = (path, init) => svc(new Request(`https://w.dev${path}`, init), new URL(`https://w.dev${path}`), ctx, {});

  it("500s unknown or missing class without fetching or caching", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    for (const method of ["typo", "none"]) {
      const res = await call("/svc/x/rpc", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method, params: { query: TX } }) });
      expect(res.status).toBe(500);
      expect((await res.json()).error.code).toBe("MISCONFIGURED");
    }
    expect((await call("/svc/x/get", { method: "GET" })).status).toBe(500);
    expect(f).not.toHaveBeenCalled();
    expect(cacheStore.size).toBe(0);
  });
});

describe("aggregate cache key", () => {
  const svc = createSvc({ services: [{ id: "a", base: "https://a.dev", routes: [
    { path: "/rpc", http: "POST", rpc: { one: { class: "aggregate", ttl: 60 }, two: { class: "aggregate", ttl: 60 } } },
  ] }] });
  const call = (method) => svc(new Request("https://w.dev/svc/a/rpc", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method, params: {} }) }),
    new URL("https://w.dev/svc/a/rpc"), ctx, {});

  it("keeps different methods on the same path in separate cache entries", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok({ result: 1 }));
    await call("one");
    await call("two");
    await call("one");
    expect(f).toHaveBeenCalledTimes(2);
    expect(cacheStore.size).toBe(2);
  });
});

describe("GET query validation", () => {
  const svc = createSvc({ services: [{ id: "q", base: "https://q.dev", routes: [
    { path: "/g", http: "GET", class: "lookup", query: { tx: "txid" } },
  ] }] });
  it("400s an invalid txid query value without fetching", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    const url = "https://w.dev/svc/q/g?tx=zz";
    const res = await svc(new Request(url), new URL(url), ctx, {});
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("BAD_PARAMS");
    expect(f).not.toHaveBeenCalled();
  });
});

describe("fixedBody POST routes", () => {
  const FIXED = { intervalMs: 604800000, maxDataPoints: 200, timeRange: { from: "now-1y", to: "now" } };
  const call = (svc, path, body) => svc(new Request(`https://w.dev${path}`, { method: "POST", body }), new URL(`https://w.dev${path}`), ctx, {});

  it("payjoin-metrics: forwards exactly the registry body, ignores the client body, edge-caches", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok({ results: {} }));
    const path = "/svc/payjoin-metrics/api/public/dashboards/0738d02a41454f91bbd4132cf48036d3/panels/7/query";
    const res = await post(path, { intervalMs: 1, timeRange: { from: "now-100y" }, evil: "x" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://payjoin.grafana.net/api/public/dashboards/0738d02a41454f91bbd4132cf48036d3/panels/7/query");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual(FIXED);
    // A different (or invalid) client body is the same cached request.
    expect((await post(path, "not json")).status).toBe(200);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("a Grafana 200 carrying a query error is passed on but never cached", async () => {
    const path = "/svc/payjoin-metrics/api/public/dashboards/0738d02a41454f91bbd4132cf48036d3/panels/9/query";
    const f = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => ok({ results: { A: { status: 500, error: "query timeout", frames: [] } } }))
      .mockImplementationOnce(async () => ok({ results: { A: { status: 200, frames: [] } } }));
    const bad = await post(path, {});
    expect(bad.status).toBe(200);
    expect(bad.headers.get("Cache-Control")).toBe("no-store");
    expect(cacheStore.size).toBe(0);
    const good = await post(path, {});
    expect(good.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(cacheStore.size).toBe(1);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("every payjoin-metrics route is a fixed-body aggregate", async () => {
    const reg = (await import("../../../src/lib/services/registry.json")).default;
    const s = reg.services.find((x) => x.id === "payjoin-metrics");
    expect(s.routes.map((r) => r.path.match(/panels\/(\d+)\//)[1])).toEqual(["5", "7", "9"]);
    for (const r of s.routes) expect(r).toMatchObject({ http: "POST", class: "aggregate", ttl: 3600, fixedBody: FIXED });
  });

  it("a fixedBody route that is not a POST aggregate is MISCONFIGURED, without fetching", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    const svc = createSvc({ services: [{ id: "g", base: "https://g.dev", routes: [
      { path: "/l", http: "POST", class: "lookup", fixedBody: {} },
      { path: "/n", http: "POST", fixedBody: {} },
      { path: "/get", http: "GET", class: "aggregate", fixedBody: {} },
    ] }] });
    for (const p of ["/svc/g/l", "/svc/g/n"]) expect((await call(svc, p, "{}")).status).toBe(500);
    expect((await svc(new Request("https://w.dev/svc/g/get"), new URL("https://w.dev/svc/g/get"), ctx, {})).status).toBe(500);
    expect(f).not.toHaveBeenCalled();
    expect(cacheStore.size).toBe(0);
  });
});
