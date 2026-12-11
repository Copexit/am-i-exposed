// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { PAYJOIN_USED_KEY } from "@/lib/platform";
import { payjoinStore, type PayjoinStore } from "@/lib/payjoin/store";
import { PayjoinSessionsProvider, usePayjoinSessions } from "../usePayjoinSessions";

const h = vi.hoisted(() => ({ evaluated: 0, runner: 0, rxRunner: 0, rxEngine: 0 }));
vi.mock("@/lib/payjoin/runner", async (orig) => {
  h.runner++;
  return orig();
});
vi.mock("@/lib/payjoin/receive/runner", async (orig) => {
  h.rxRunner++;
  return orig();
});
vi.mock("@/lib/payjoin/receive/engine", async (orig) => {
  h.rxEngine++;
  return orig();
});
// Counts evaluations of the engine facade module (the lazy-load contract: not for an empty store)
vi.mock("@/lib/payjoin/engine", () => {
  h.evaluated++;
  return { loadPayjoinEngine: () => Promise.reject(new Error("not expected")), relayPost: () => Promise.reject(new Error("not expected")) };
});

// First: module evaluation is counted once per file
it("never used Payjoin (no flag): neither runner (nor their PSBT code) is imported at start-up, no receive record is read", async () => {
  const base = payjoinStore();
  const openReceive = vi.fn(() => base.openReceive());
  renderHook(() => usePayjoinSessions(), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(PayjoinSessionsProvider, { deps: { store: { ...base, openReceive } as PayjoinStore } }, children),
  });
  await new Promise((r) => setTimeout(r, 50));
  expect(h.runner).toBe(0);
  expect(h.rxRunner).toBe(0);
  expect(h.rxEngine).toBe(0);
  expect(openReceive).not.toHaveBeenCalled();
});

it("an empty store at start-up never imports the engine facade (default deps)", async () => {
  localStorage.setItem(PAYJOIN_USED_KEY, "1");
  const base = payjoinStore();
  const open = vi.fn(() => base.open());
  const store = { ...base, open } as PayjoinStore;
  const { result } = renderHook(() => usePayjoinSessions(), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(PayjoinSessionsProvider, { deps: { store } }, children),
  });
  await waitFor(() => expect(open).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 50));
  expect(result.current.status).toBe("ok");
  expect(h.evaluated).toBe(0);
  // No receive record: neither the receive runner nor its engine
  expect(h.rxRunner).toBe(0);
  expect(h.rxEngine).toBe(0);
});
