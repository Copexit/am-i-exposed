import { describe, it, expect, vi, beforeEach } from "vitest";
import handler from "../worker.js";

const env = { ALLOWED_ORIGIN: "https://am-i.exposed" };
const ctx = { waitUntil: (p) => p };

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("coinjoin-stats worker", () => {
  it("responds to CORS preflight", async () => {
    const res = await handler.fetch(new Request("https://w.dev/svc/whirlpoolstats/summary", { method: "OPTIONS" }), env, ctx);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://am-i.exposed");
  });

  it("404s unknown paths and the removed legacy routes, without fetching", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    for (const [path, method] of [["/nope", "GET"], ["/whirlpool/summary", "GET"], ["/whirlpool/txs", "GET"], ["/liquisabi/api", "POST"]]) {
      const res = await handler.fetch(new Request(`https://w.dev${path}`, { method, body: method === "POST" ? "{}" : undefined }), env, ctx);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://am-i.exposed");
    }
    expect(f).not.toHaveBeenCalled();
  });
});
