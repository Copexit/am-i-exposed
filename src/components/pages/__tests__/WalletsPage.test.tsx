// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const m = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/wallets/", useRouter: () => ({ push: m.push }) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, o: Record<string, unknown> = {}) => String(o.defaultValue ?? k).replace(/\{\{(\w+)\}\}/g, (_, n: string) => String(o[n])),
  }),
}));

import { WalletsPage } from "../WalletsPage";
import { bookmarkStore, type Bookmark } from "@/hooks/useBookmarks";
import { payjoinHandoff } from "@/hooks/usePayjoinSessions";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { enableLock, lockNow, vaultStore } from "@/hooks/walletVault";

const wallet = (over: Partial<Bookmark> = {}): Bookmark => ({
  input: ZPUB, type: "wallet", grade: "B", score: 70, savedAt: 1, scriptType: "p2wpkh", network: "mainnet", ...over,
});

beforeEach(() => {
  localStorage.clear();
  bookmarkStore.remove();
  lockNow();
  vaultStore.remove();
  m.push.mockReset();
});
afterEach(() => { cleanup(); payjoinHandoff.take(); });

describe("WalletsPage", () => {
  it("no wallets: the watch-only explanation and Connect a wallet", () => {
    bookmarkStore.set([{ input: "a".repeat(64), type: "txid", grade: "A", score: 90, savedAt: 2 }]);
    render(<WalletsPage />);
    expect(screen.getByTestId("wallets-empty").textContent).toContain("No wallets saved on this device yet");
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet" }));
    expect(m.push).toHaveBeenCalledWith("/#connect");
  });

  it("lists wallet bookmarks only, with name, script type, network and grade", () => {
    bookmarkStore.set([
      wallet({ label: "Cold storage" }),
      { input: "a".repeat(64), type: "txid", grade: "A", score: 90, savedAt: 2 },
    ]);
    render(<WalletsPage />);
    const row = screen.getByRole("button", { name: /Cold storage/ });
    expect(row.textContent).toContain("p2wpkh · mainnet");
    expect(row.textContent).toContain("B");
    expect(screen.getByTestId("wallets-list").querySelectorAll("li")).toHaveLength(1);
  });

  it("an unnamed wallet shows Wallet", () => {
    bookmarkStore.set([wallet({ label: "" })]);
    render(<WalletsPage />);
    expect(screen.getByRole("button", { name: /^Wallet\s*p2wpkh/ })).toBeTruthy();
  });

  it("picking one hands its input to the scanner", () => {
    const send = vi.spyOn(payjoinHandoff, "send");
    bookmarkStore.set([wallet({ label: "Cold storage" })]);
    render(<WalletsPage />);
    fireEvent.click(screen.getByRole("button", { name: /Cold storage/ }));
    expect(send).toHaveBeenCalledWith(ZPUB);
    expect(m.push).toHaveBeenCalledWith("/");
    send.mockRestore();
  });

  const lockTwo = async () => {
    bookmarkStore.set([
      wallet({ label: "Cold storage" }),
      wallet({ input: `wpkh(${ZPUB}/<0;1>/*)`, label: "Spending", scriptType: "p2tr", network: "testnet4", savedAt: 2 }),
    ]);
    expect(await enableLock("correct horse")).toBe(true);
    lockNow();
  };

  it("locked: one row with the count and Unlock, no names or grades in the DOM", async () => {
    await lockTwo();
    render(<WalletsPage />);
    expect(screen.getByText("2 locked wallets")).toBeTruthy();
    expect(screen.getAllByRole("button").map((b) => b.textContent?.trim())).toEqual(["Connect a wallet", "Unlock"]);
    const html = document.body.innerHTML;
    for (const s of ["Cold storage", "Spending", "p2wpkh", "p2tr", "mainnet", "testnet4"]) expect(html).not.toContain(s);
  });

  it("after unlock: per-wallet rows with names from the vault, focus on the first", async () => {
    await lockTwo();
    render(<WalletsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Unlock" }));
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    fireEvent.change(screen.getByTestId("unlock-wallets-password"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByTestId("unlock-wallets-submit"));
    const cold = await screen.findByRole("button", { name: /Cold storage/ }, { timeout: 5000 });
    expect(cold.textContent).toContain("p2wpkh · mainnet");
    await waitFor(() => expect(screen.queryByText("2 locked wallets")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Spending/ }));
  });
});
