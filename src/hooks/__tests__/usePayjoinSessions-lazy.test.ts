// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { payjoinStore, type PayjoinStore } from "@/lib/payjoin/store";
import { PayjoinSessionsProvider, usePayjoinSessions } from "../usePayjoinSessions";

const h = vi.hoisted(() => ({ evaluated: 0 }));
// Counts evaluations of the engine facade module (the lazy-load contract: not for an empty store)
vi.mock("@/lib/payjoin/engine", () => {
  h.evaluated++;
  return { loadPayjoinEngine: () => Promise.reject(new Error("not expected")), relayPost: () => Promise.reject(new Error("not expected")) };
});

it("an empty store at start-up never imports the engine facade (default deps)", async () => {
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
});
