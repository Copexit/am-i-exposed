import { afterEach, describe, expect, it, vi } from "vitest";
import { directoryOrigin, isRelayUrl, operatorOf, pickRelay, RELAYS } from "../relays";

afterEach(() => vi.unstubAllEnvs());

describe("pickRelay", () => {
  it("never returns the directory's origin", () => {
    for (let i = 0; i < 30; i++) {
      expect(pickRelay(RELAYS[0]!, null, [], () => i / 30)).not.toBe(RELAYS[0]);
    }
  });

  it("never a relay run by the directory's operator (same last two DNS labels)", () => {
    expect(operatorOf("https://pj.example.org/abc")).toBe("example.org");
    expect(operatorOf("http://127.0.0.1:3501")).toBe("127.0.0.1:3501");
    for (let i = 0; i < 30; i++) {
      expect(pickRelay("https://dir.pow.plan-b.foundation/x", null, [], () => i / 30)).not.toBe("https://pj.pow.plan-b.foundation");
    }
    // A custom relay of the directory's operator falls back to the built-in list
    expect(pickRelay("https://dir.example.org", "https://relay.example.org", [], () => 0)).toBe(RELAYS[0]);
  });

  it("localhost: another port on the same host is allowed", () => {
    vi.stubEnv("NEXT_PUBLIC_PAYJOIN_TEST", "1");
    expect(pickRelay("http://localhost:3501", "http://localhost:3502", [])).toBe("http://localhost:3502");
    expect(pickRelay("http://localhost:3502", "http://localhost:3502", [])).not.toBe("http://localhost:3502");
  });

  it("test builds use the local relay of the e2e stack", () => {
    vi.stubEnv("NEXT_PUBLIC_PAYJOIN_TEST", "1");
    expect(pickRelay("http://localhost:3501", null)).toBe("http://localhost:3502");
  });

  it("skips excluded relays", () => {
    const got = new Set<string>();
    for (let i = 0; i < 30; i++) got.add(pickRelay("https://payjo.in", null, [RELAYS[1]!], () => i / 30));
    expect(got.has(RELAYS[1]!)).toBe(false);
    expect(got.size).toBe(RELAYS.length - 1);
  });

  it("every built-in relay excluded: still one that is not the directory", () => {
    expect(RELAYS).toContain(pickRelay("https://payjo.in", null, [...RELAYS]));
    expect(pickRelay(RELAYS[2]!, null, [...RELAYS], () => 0.99)).not.toBe(RELAYS[2]);
  });

  it("honors the custom relay", () => {
    expect(pickRelay("https://payjo.in", "https://relay.example.org", [], () => 0)).toBe("https://relay.example.org");
  });

  it("rejects a non-https custom relay", () => {
    expect(RELAYS).toContain(pickRelay("https://payjo.in", "http://relay.example.org", [], () => 0));
    expect(isRelayUrl("http://relay.example.org")).toBe(false);
    expect(isRelayUrl("ftp://relay.example.org")).toBe(false);
    expect(isRelayUrl("not a url")).toBe(false);
    expect(isRelayUrl("https://relay.example.org")).toBe(true);
  });

  it("http://localhost only in test builds", () => {
    expect(isRelayUrl("http://localhost:3502")).toBe(false);
    vi.stubEnv("NEXT_PUBLIC_PAYJOIN_TEST", "1");
    expect(isRelayUrl("http://localhost:3502")).toBe(true);
    expect(isRelayUrl("http://example.org")).toBe(false);
  });
});

describe("directoryOrigin", () => {
  it("reads the pj URL's origin, keys case-insensitive", () => {
    expect(directoryOrigin("bitcoin:tb1qx?amount=0.1&pj=https%3A%2F%2Fpayjo.in%2FABC%23RK1X")).toBe("https://payjo.in");
    expect(directoryOrigin("BITCOIN:TB1QX?PJ=http://localhost:3501/AB")).toBe("http://localhost:3501");
    expect(directoryOrigin("bitcoin:tb1qx")).toBe("");
  });
});
