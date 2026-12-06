// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from "vitest";

/** Encode a response the way src-tauri/src/http.rs does: [u32 BE meta length][meta JSON][body]. */
function wire(status: number, url: string, headers: [string, string][], body: string): ArrayBuffer {
  const meta = new TextEncoder().encode(JSON.stringify([status, url, headers]));
  const b = new TextEncoder().encode(body);
  const out = new Uint8Array(4 + meta.length + b.length);
  new DataView(out.buffer).setUint32(0, meta.length);
  out.set(meta, 4);
  out.set(b, 4 + meta.length);
  return out.buffer;
}

type Args = { req?: { id: number; url: string; method: string; headers: [string, string][]; body: string | null; proxy: string | null }; id?: number };
const invoke = vi.fn(async (_cmd: string, args?: Args): Promise<unknown> => wire(200, args?.req?.url ?? "", [["content-type", "text/plain"]], "1"));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const webFetch = vi.fn(async () => new Response("web"));
const lastReq = () => (invoke.mock.calls.at(-1)?.[1] as Args).req;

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
    expect(invoke).not.toHaveBeenCalled();
    await fetch("/data/entity-filter.bin");
    expect(webFetch).toHaveBeenCalledWith("/data/entity-filter.bin", undefined);
  });

  it("lets the first-run window test only the origin under test", async () => {
    localStorage.clear();
    const { allowSetupOrigin } = await import("../platform");
    allowSetupOrigin("http://umbrel.local:3006/api");
    await fetch("http://umbrel.local:3006/api/blocks/tip/height");
    expect(lastReq()).toMatchObject({ url: "http://umbrel.local:3006/api/blocks/tip/height", method: "GET", body: null, proxy: null });
    await expect(fetch("https://mempool.space/api/blocks/tip/height")).rejects.toThrow();
  });

  it("routes external requests natively once chosen, through the proxy when set", async () => {
    localStorage.setItem("ami-backend-choice", "tor");
    localStorage.setItem("ami-socks-proxy", "socks5h://127.0.0.1:9050");
    const res = await fetch("http://example.onion/api/tx", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "abcd" });
    expect(lastReq()).toMatchObject({ url: "http://example.onion/api/tx", method: "POST", body: "abcd", proxy: "socks5h://127.0.0.1:9050" });
    expect(lastReq()?.headers).toContainEqual(["content-type", "text/plain"]);
    expect(res.status).toBe(200);
    expect(res.url).toBe("http://example.onion/api/tx");
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(await res.text()).toBe("1");
  });

  it("decodes statuses, headers and null bodies from the binary response", async () => {
    localStorage.setItem("ami-backend-choice", "public");
    localStorage.removeItem("ami-socks-proxy");
    invoke.mockImplementationOnce(async () => wire(404, "https://mempool.space/api/tx/x", [["x-a", "b"]], "Not found"));
    const res = await fetch("https://mempool.space/api/tx/x");
    expect([res.status, res.ok, res.headers.get("x-a"), await res.text()]).toEqual([404, false, "b", "Not found"]);
    // Android may deliver the bytes as a number array
    invoke.mockImplementationOnce(async () => Array.from(new Uint8Array(wire(204, "https://mempool.space/", [], ""))));
    expect((await fetch("https://mempool.space/")).status).toBe(204);
  });

  it("cancels the native request and rejects with the signal's TimeoutError, as browser fetch does", async () => {
    localStorage.setItem("ami-backend-choice", "public");
    const ctrl = new AbortController();
    invoke.mockImplementationOnce(async () => {
      ctrl.abort(new DOMException("timed out", "TimeoutError"));
      throw "Request cancelled";
    });
    await expect(fetch("https://mempool.space/api/tx/abc", { signal: ctrl.signal })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(invoke).toHaveBeenLastCalledWith("http_cancel", { id: expect.any(Number) as number });
  });

  it("rejects even when the abort reached Rust too early to cancel the request", async () => {
    const ctrl = new AbortController();
    invoke.mockImplementationOnce(async () => {
      ctrl.abort(new DOMException("aborted", "AbortError"));
      return wire(200, "https://mempool.space/", [], "late");
    });
    await expect(fetch("https://mempool.space/api/tx/abc", { signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("built-in Tor on: every external request, entity download and update download uses the Tor proxy", async () => {
    localStorage.setItem("ami-backend-choice", "tor");
    localStorage.setItem("ami-socks-proxy", "builtin-tor");
    for (const url of ["http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api/tx/x", "https://mempool.space/api/v1/fees/recommended", "https://am-i.exposed/data/entity-data.json"]) {
      await fetch(url);
      expect(lastReq()).toMatchObject({ url, proxy: "builtin-tor" });
    }
    const { nativeProxy, resolvedProxy } = await import("../platform");
    expect(nativeProxy()).toBe("builtin-tor");
    // Downloads outside http.rs get Arti's real port from Rust, or fail with its error
    invoke.mockImplementationOnce(async () => "socks5h://127.0.0.1:41234");
    await expect(resolvedProxy()).resolves.toBe("socks5h://127.0.0.1:41234");
    expect(invoke).toHaveBeenLastCalledWith("tor_proxy");
    invoke.mockImplementationOnce(async () => {
      throw "Built-in Tor is still connecting";
    });
    await expect(resolvedProxy()).rejects.toBe("Built-in Tor is still connecting");
    localStorage.setItem("ami-socks-proxy", "socks5h://127.0.0.1:9050");
    await expect(resolvedProxy()).resolves.toBe("socks5h://127.0.0.1:9050");
  });

  it("network errors stay plain Errors (a TypeError reads as a browser block in the UI)", async () => {
    invoke.mockImplementationOnce(async () => {
      throw "error sending request";
    });
    await expect(fetch("https://mempool.space/api/tx/abc")).rejects.toMatchObject({ name: "Error", message: "error sending request" });
  });
});
