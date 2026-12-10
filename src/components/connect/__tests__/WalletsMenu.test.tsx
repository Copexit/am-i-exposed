// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const m = vi.hoisted(() => ({ push: vi.fn(), pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => m.pathname, useRouter: () => ({ push: m.push }) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, o: Record<string, unknown> = {}) => String(o.defaultValue ?? k).replace(/\{\{(\w+)\}\}/g, (_, n: string) => String(o[n])),
  }),
}));

import { WalletsMenu } from "../WalletsMenu";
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
  m.pathname = "/";
  window.history.replaceState(null, "", "/");
});
afterEach(() => { cleanup(); payjoinHandoff.take(); });

const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "Wallets" }));

describe("WalletsMenu", () => {
  it("lists clear wallet bookmarks with name, script type and network", () => {
    bookmarkStore.set([
      wallet({ label: "Cold storage" }),
      { input: "a".repeat(64), type: "txid", grade: "A", score: 90, savedAt: 2 },
    ]);
    render(<WalletsMenu />);
    const button = screen.getByRole("button", { name: "Wallets" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    openMenu();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const row = screen.getByRole("button", { name: /Cold storage/ });
    expect(row.textContent).toContain("p2wpkh");
    expect(row.textContent).toContain("mainnet");
    // Only wallets, plus the connect row
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toHaveLength(3);
  });

  it("an unnamed wallet shows Wallet", () => {
    bookmarkStore.set([wallet()]);
    render(<WalletsMenu />);
    openMenu();
    expect(screen.getByRole("button", { name: /^Wallet\s*p2wpkh/ })).toBeTruthy();
  });

  const lockTwo = async () => {
    bookmarkStore.set([
      wallet({ label: "Cold storage" }),
      wallet({ input: `wpkh(${ZPUB}/<0;1>/*)`, label: "Spending", scriptType: "p2tr", network: "testnet4", savedAt: 2 }),
    ]);
    expect(await enableLock("correct horse")).toBe(true);
    lockNow();
  };

  it("locked: one row with the count and Unlock, no names in the DOM", async () => {
    await lockTwo();
    render(<WalletsMenu />);
    openMenu();
    expect(screen.getByText("2 locked wallets")).toBeTruthy();
    // Unlock and Connect a wallet are the only choices
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["", "Unlock", "Connect a wallet"]);
    const html = document.body.innerHTML;
    for (const s of ["Cold storage", "Spending", "p2wpkh", "p2tr", "mainnet", "testnet4"]) expect(html).not.toContain(s);
  });

  it("after unlock: per-wallet rows with names from the vault", async () => {
    await lockTwo();
    render(<WalletsMenu />);
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    // Cancel goes back to the count row, the menu stays open
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("2 locked wallets")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Unlock" }));
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    fireEvent.change(screen.getByTestId("unlock-wallets-password"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByTestId("unlock-wallets-submit"));
    const cold = await screen.findByRole("button", { name: /Cold storage/ }, { timeout: 5000 });
    expect(cold.textContent).toContain("p2wpkh · mainnet");
    expect(screen.getByRole("button", { name: /Spending/ }).textContent).toContain("p2tr · testnet4");
    await waitFor(() => expect(screen.queryByText("2 locked wallets")).toBeNull());
    // Focus on the first wallet row (the newest, Spending)
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Spending/ }));
  });

  it("picking one hands its input to the scanner", () => {
    const send = vi.spyOn(payjoinHandoff, "send");
    bookmarkStore.set([wallet({ label: "Cold storage" })]);
    m.pathname = "/about/";
    render(<WalletsMenu />);
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: /Cold storage/ }));
    expect(send).toHaveBeenCalledWith(ZPUB);
    expect(m.push).toHaveBeenCalledWith("/");
    expect(screen.queryByRole("button", { name: /Cold storage/ })).toBeNull();
    send.mockRestore();
  });

  it("Connect a wallet sets #connect on the home page", () => {
    render(<WalletsMenu />);
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet" }));
    expect(window.location.hash).toBe("#connect");
    expect(m.push).not.toHaveBeenCalled();
  });

  it("Connect a wallet elsewhere navigates to /#connect", () => {
    m.pathname = "/about/";
    render(<WalletsMenu />);
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet" }));
    expect(m.push).toHaveBeenCalledWith("/#connect");
  });

  it("Escape closes the popover and returns focus to the button", () => {
    render(<WalletsMenu />);
    openMenu();
    const cta = screen.getByRole("button", { name: "Connect a wallet" });
    cta.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Connect a wallet" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Wallets" }));
  });

  it("Android Back finds the open menu and its Escape closes it", () => {
    render(<WalletsMenu />);
    expect(document.querySelector('[aria-expanded="true"][aria-haspopup]')).toBeNull();
    openMenu();
    // NativeShell's hardware Back handler: Escape on the open popover trigger
    const menu = document.querySelector('[aria-expanded="true"][aria-haspopup]');
    expect(menu).toBe(screen.getByRole("button", { name: "Wallets" }));
    fireEvent.keyDown(menu!, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Connect a wallet" })).toBeNull();
  });

  it("an empty label shows Wallet; onNavigate runs before either choice", () => {
    bookmarkStore.set([wallet({ label: "" })]);
    const onNavigate = vi.fn();
    render(<WalletsMenu onNavigate={onNavigate} />);
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: /^Wallet\s*p2wpkh/ }));
    expect(onNavigate).toHaveBeenCalledTimes(1);
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet" }));
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it("an outside click closes it", () => {
    render(<WalletsMenu />);
    openMenu();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("button", { name: "Connect a wallet" })).toBeNull();
  });
});
