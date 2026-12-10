// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from "vitest";

type Args = { req?: { body: string | null; body_b64?: string | null } };
const invoke = vi.fn(async (_cmd: string, _args?: Args): Promise<unknown> => {
  const meta = new TextEncoder().encode(JSON.stringify([200, "https://x.test/", []]));
  const out = new Uint8Array(4 + meta.length);
  new DataView(out.buffer).setUint32(0, meta.length);
  out.set(meta, 4);
  return out.buffer;
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const lastReq = () => (invoke.mock.calls.at(-1)?.[1] as Args).req!;

describe("nativeFetch request bodies", () => {
  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    window.fetch = vi.fn(async () => new Response("web")) as typeof fetch;
    const { installNativeFetch } = await import("../platform");
    installNativeFetch();
    localStorage.setItem("ami-backend-choice", "public");
  });

  it("binary body goes as body_b64, text body unchanged", async () => {
    const bytes = new Uint8Array([0, 255, 128, 128, 255]);
    await fetch("https://relay.test/", { method: "POST", body: bytes });
    expect(lastReq().body).toBeNull();
    expect(lastReq().body_b64).toBe("AP+AgP8=");

    await fetch("https://relay.test/", { method: "POST", headers: { "content-type": "message/ohttp-req" }, body: "abc" });
    expect(lastReq().body_b64).toBe("YWJj");

    await fetch("https://relay.test/", { method: "POST", body: "hello" });
    expect(lastReq().body).toBe("hello");
    expect(lastReq().body_b64).toBeNull();
  });
});
