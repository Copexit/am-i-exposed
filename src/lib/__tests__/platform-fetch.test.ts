// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from "vitest";

const nativeFetch = vi.fn(async () => new Response("1"));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: nativeFetch }));

const webFetch = vi.fn(async () => new Response("web"));

describe("installNativeFetch", () => {
  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    window.fetch = webFetch as typeof fetch;
    const { installNativeFetch } = await import("../platform");
    installNativeFetch();
  });

  it("blocks external requests until a backend is chosen, own files still load", async () => {
    localStorage.clear();
    await expect(fetch("https://mempool.space/api/blocks/tip/height")).rejects.toThrow(/No backend configured/);
    expect(nativeFetch).not.toHaveBeenCalled();
    await fetch("/data/entity-filter.bin");
    expect(webFetch).toHaveBeenCalledWith("/data/entity-filter.bin", undefined);
  });

  it("lets the first-run window test only the origin under test", async () => {
    localStorage.clear();
    const { allowSetupOrigin } = await import("../platform");
    allowSetupOrigin("http://umbrel.local:3006/api");
    await fetch("http://umbrel.local:3006/api/blocks/tip/height");
    expect(nativeFetch).toHaveBeenLastCalledWith("http://umbrel.local:3006/api/blocks/tip/height", {});
    await expect(fetch("https://mempool.space/api/blocks/tip/height")).rejects.toThrow();
  });

  it("routes external requests natively once chosen, through the proxy when set", async () => {
    localStorage.setItem("ami-backend-choice", "tor");
    localStorage.setItem("ami-socks-proxy", "socks5h://127.0.0.1:9050");
    const signal = new AbortController().signal;
    await fetch("http://example.onion/api/tx/abc", { signal });
    expect(nativeFetch).toHaveBeenLastCalledWith("http://example.onion/api/tx/abc", {
      signal,
      proxy: { all: "socks5h://127.0.0.1:9050" },
    });
  });

  it("turns the plugin's cancel error into the signal's TimeoutError, as browser fetch does", async () => {
    localStorage.setItem("ami-backend-choice", "public");
    const ctrl = new AbortController();
    nativeFetch.mockImplementationOnce(async () => {
      ctrl.abort(new DOMException("timed out", "TimeoutError"));
      throw new Error("Request cancelled");
    });
    await expect(fetch("https://mempool.space/api/tx/abc", { signal: ctrl.signal })).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
