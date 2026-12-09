// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PayjoinLock } from "../store";

type LeaseModule = typeof import("../lease");
/** Each import after resetModules is another tab (its own tab id), sharing localStorage. */
async function tab(): Promise<LeaseModule> {
  vi.resetModules();
  return import("../lease");
}

/** The fallback pauses 20-80 ms before its read-back: move the fake clock past it. */
async function acq(m: LeaseModule, id: string, lost: () => void = () => {}) {
  const p = m.acquireLease(id, lost);
  await vi.advanceTimersByTimeAsync(100);
  return p;
}

describe("payjoin tab lease (localStorage fallback)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("a second tab cannot acquire; it can once the first releases", async () => {
    const a = await tab();
    const b = await tab();
    const la = await acq(a, "s1");
    expect(la).not.toBeNull();
    expect(await acq(b, "s1")).toBeNull();
    expect(await acq(b, "s2")).not.toBeNull();
    // Same tab, second caller: refused too (one runner per session per tab)
    expect(await acq(a, "s1")).toBeNull();
    la!.release();
    expect(await acq(b, "s1")).not.toBeNull();
  });

  it("two tabs racing for a free lease: exactly one gets it", async () => {
    const a = await tab();
    const b = await tab();
    const both = Promise.all([a.acquireLease("s1", () => {}), b.acquireLease("s1", () => {})]);
    await vi.advanceTimersByTimeAsync(100);
    expect((await both).filter((l) => l !== null)).toHaveLength(1);
  });

  it("the holder keeps it by refreshing; a dead holder is taken over after expiry and learns it lost", async () => {
    const a = await tab();
    const b = await tab();
    const lost = vi.fn();
    expect(await acq(a, "s1", lost)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(a.LEASE_TTL_MS * 3);
    expect(await acq(b, "s1")).toBeNull(); // refreshed every 10 s
    // The holder stops refreshing (frozen tab): only the clock moves
    vi.setSystemTime(Date.now() + a.LEASE_TTL_MS + 1);
    expect(await acq(b, "s1")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(a.LEASE_REFRESH_MS);
    expect(lost).toHaveBeenCalledOnce();
  });
});

describe("payjoin tab lease (Web Locks)", () => {
  const owners = new Set<string>();
  beforeEach(() => {
    owners.clear();
    const locks = {
      request: vi.fn(async (name: string, _o: { ifAvailable: boolean }, cb: (l: unknown) => unknown) => {
        if (owners.has(name)) return cb(null);
        owners.add(name);
        try { return await cb({ name }); } finally { owners.delete(name); }
      }),
    };
    Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, "locks");
  });

  it("uses navigator.locks with ifAvailable: a second tab gets null until release", async () => {
    const a = await tab();
    const b = await tab();
    const la = await a.acquireLease("s1", () => {});
    expect(la).not.toBeNull();
    expect((navigator.locks.request as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!.slice(0, 2)).toEqual(["aie-payjoin:s1", { ifAvailable: true }]);
    expect(await b.acquireLease("s1", () => {})).toBeNull();
    la!.release();
    await Promise.resolve();
    expect(await b.acquireLease("s1", () => {})).not.toBeNull();
  });
});

describe("payjoin tab channel", () => {
  it("mirrors { id, lock, screen } to the other tabs", async () => {
    const a = await tab();
    const b = await tab();
    const got = new Promise<unknown>((resolve) => {
      const ch = b.openChannel((m) => { resolve(m); ch?.close(); });
    });
    const sender = a.openChannel(() => {})!;
    const lock = { id: "s1", state: "waiting" } as PayjoinLock;
    sender.post({ type: "state", id: "s1", lock, screen: "waiting" });
    expect(await got).toEqual({ type: "state", id: "s1", lock, screen: "waiting" });
    sender.close();
  });
});
