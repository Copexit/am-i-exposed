import { describe, it, expect } from "vitest";
import { nativeServiceUrl, serviceUrl } from "../route";

const PROXY = "socks5h://127.0.0.1:9050";

describe("serviceUrl", () => {
  it("web and Umbrel keep their hops", () => {
    expect(serviceUrl("whirlpoolstats", "/summary", { isUmbrel: false })).toBe("https://coinjoin-stats.copexit.workers.dev/svc/whirlpoolstats/summary");
    expect(serviceUrl("whirlpoolstats", "/summary", { isUmbrel: true })).toBe("/tor-proxy/svc/whirlpoolstats/summary");
  });
});

describe("nativeServiceUrl", () => {
  it("targets the provider directly", () => {
    expect(nativeServiceUrl("whirlpoolstats", "/summary", null)).toBe("https://whirlpoolstats.xyz/api/summary");
    expect(nativeServiceUrl("wabisator", "/api.php", null)).toBe("https://wabisator.com/api.php");
  });

  it("prefers the clearnet base, onion only with a proxy and no base", () => {
    expect(nativeServiceUrl("robosats-temple", "/api/info/", PROXY)).toBe("https://unsafe.templeofsats.org/api/info/");
    expect(nativeServiceUrl("robosats-alice", "/api/info/", null)).toBeNull();
    expect(nativeServiceUrl("robosats-alice", "/api/info/", PROXY)).toMatch(/^http:\/\/[a-z2-7]{56}\.onion\/api\/info\/$/);
  });

  it("leaves nostr snapshots and HodlHodl to the worker", () => {
    expect(nativeServiceUrl("robosats-nostr", "/orders", PROXY)).toBeNull();
    expect(nativeServiceUrl("hodlhodl", "/api/v1/offers", null)).toBeNull();
    expect(nativeServiceUrl("nope", "/x", null)).toBeNull();
  });
});
