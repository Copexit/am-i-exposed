import { describe, expect, it, vi } from "vitest";
import bundledJson from "../../ohttp-keys.json";
import { SECURE_LOCAL_KEYS } from "@/lib/platform";
import { RELAYS, operatorOf } from "../../relays";
import { DIRECTORIES, KEYS_CACHE_KEY, KEYS_URL, keyOrder, keysFor, parseKeyFile, relaysFor, type KeyDeps } from "../keys";

const H = 3_600_000;

function memStorage(): Pick<Storage, "getItem" | "setItem"> {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

const file = (fetchedAt: string, keys = "AQID") => JSON.stringify({ version: 1, fetchedAt, directories: [{ url: DIRECTORIES[0], keys }] });

function deps(over: Partial<KeyDeps> = {}): KeyDeps & { t: number } {
  const d = {
    t: Date.parse("2026-12-10T12:00:00Z"),
    fetchText: vi.fn(async () => file("9999-12-31")),
    viaRelay: vi.fn(async () => null),
    relaysFor: () => ["https://r1.example", "https://r2.example"],
    now: (): number => d.t,
    storage: memStorage(),
    ...over,
  };
  return d;
}

describe("parseKeyFile", () => {
  it("accepts only version 1, under 16 KiB, known directories", () => {
    expect(parseKeyFile(JSON.stringify({ version: 2, fetchedAt: "2026-12-10", directories: [] }))).toBeNull();
    expect(parseKeyFile("x".repeat(16_385))).toBeNull();
    const f = parseKeyFile(JSON.stringify({ version: 1, fetchedAt: "2026-12-10", directories: [{ url: "https://evil.example", keys: "AA" }, { url: DIRECTORIES[0], keys: "AQID" }] }))!;
    expect(f.directories.map((d) => d.url)).toEqual([DIRECTORIES[0]]);
  });

  it("rejects bad JSON, a bad date and non-base64 keys", () => {
    expect(parseKeyFile("{")).toBeNull();
    expect(parseKeyFile(JSON.stringify({ version: 1, fetchedAt: "soon", directories: [] }))).toBeNull();
    expect(parseKeyFile(JSON.stringify({ version: 1, fetchedAt: "2026-12-10", directories: [{ url: DIRECTORIES[0], keys: "<script>" }] }))!.directories).toEqual([]);
    expect(parseKeyFile(JSON.stringify({ version: 1, fetchedAt: "2026-12-10", directories: [{ url: DIRECTORIES[0], keys: "AQIDB" }] }))!.directories).toEqual([]);
  });

  it("the bundled file has a key for every built-in directory", () => {
    const f = parseKeyFile(JSON.stringify(bundledJson))!;
    expect(f.directories.map((d) => d.url).sort()).toEqual([...RELAYS].sort());
  });
});

describe("keyOrder", () => {
  it("order: native relay, repo, bundled; web repo, bundled", () => {
    expect(keyOrder(true)).toEqual(["relay", "repo", "bundled"]);
    expect(keyOrder(false)).toEqual(["repo", "bundled"]);
  });

  it("on the website: the repo file, then the bundled one, never a relay call", async () => {
    const d = deps({ fetchText: vi.fn(async () => null) });
    const got = [];
    for (const source of keyOrder(false)) got.push(await keysFor(DIRECTORIES[0]!, source, d));
    const bundled = parseKeyFile(JSON.stringify(bundledJson))!.directories.find((x) => x.url === DIRECTORIES[0])!.keys;
    expect(got).toEqual([null, bundled]);
    expect(d.fetchText).toHaveBeenCalledExactlyOnceWith(KEYS_URL);
    expect(d.viaRelay).not.toHaveBeenCalled();
  });
});

describe("keysFor", () => {
  it("repo file fetched at most once per 24 h and cached", async () => {
    const d = deps();
    expect(await keysFor(DIRECTORIES[0]!, "repo", d)).toBe("AQID");
    d.t += H;
    expect(await keysFor(DIRECTORIES[0]!, "repo", d)).toBe("AQID");
    expect(d.fetchText).toHaveBeenCalledTimes(1);
    expect(d.fetchText).toHaveBeenCalledWith(KEYS_URL);
    expect(d.storage.getItem(KEYS_CACHE_KEY)).toContain("AQID");
    d.t += 24 * H;
    await keysFor(DIRECTORIES[0]!, "repo", d);
    expect(d.fetchText).toHaveBeenCalledTimes(2);
  });

  it("never downgrades: a repo file older than the bundled one is ignored", async () => {
    const d = deps({ fetchText: vi.fn(async () => file("2000-01-01", "BBBB")) });
    expect(await keysFor(DIRECTORIES[0]!, "repo", d)).toBeNull();
    const bundled = bundledJson.directories.find((x) => x.url === DIRECTORIES[0])!.keys;
    expect(await keysFor(DIRECTORIES[0]!, "bundled", d)).toBe(bundled);
  });

  it("a bad repo file is not cached and is refetched next time", async () => {
    const d = deps({ fetchText: vi.fn(async () => "{") });
    await keysFor(DIRECTORIES[0]!, "repo", d);
    expect(d.storage.getItem(KEYS_CACHE_KEY)).toBeNull();
    await keysFor(DIRECTORIES[0]!, "repo", d);
    expect(d.fetchText).toHaveBeenCalledTimes(2);
  });

  it("a bad repo file falls back to null so the next source is used", async () => {
    expect(await keysFor(DIRECTORIES[0]!, "repo", deps({ fetchText: vi.fn(async () => "{") }))).toBeNull();
    expect(await keysFor(DIRECTORIES[0]!, "repo", deps({ fetchText: vi.fn(async () => null) }))).toBeNull();
    expect(await keysFor(DIRECTORIES[0]!, "repo", deps({ fetchText: vi.fn(async () => { throw new Error("offline"); }) }))).toBeNull();
  });

  it("relay: a failure on one relay retries once on the other", async () => {
    const viaRelay = vi.fn(async (relay: string) => { if (relay === "https://r1.example") throw new Error("down"); return "CCCC"; });
    expect(await keysFor(DIRECTORIES[0]!, "relay", deps({ viaRelay }))).toBe("CCCC");
    expect(viaRelay.mock.calls).toEqual([["https://r1.example", DIRECTORIES[0]], ["https://r2.example", DIRECTORIES[0]]]);
    expect(await keysFor(DIRECTORIES[0]!, "relay", deps())).toBeNull();
  });

  it("an unknown directory gets no key from any source", async () => {
    expect(await keysFor("https://evil.example", "bundled", deps())).toBeNull();
    expect(await keysFor("https://evil.example", "repo", deps())).toBeNull();
  });
});

describe("relaysFor", () => {
  it("the two relays not run by the directory's operator", () => {
    for (const dir of RELAYS) {
      const r = relaysFor(dir);
      expect(r).toHaveLength(2);
      expect(new Set(r).size).toBe(2);
      for (const x of r) expect(operatorOf(x)).not.toBe(operatorOf(dir));
    }
  });
});

describe("the key cache", () => {
  it("is kept in the encrypted store in the apps: the cached file reveals Payjoin use", () => {
    expect(SECURE_LOCAL_KEYS).toContain(KEYS_CACHE_KEY);
  });
});
