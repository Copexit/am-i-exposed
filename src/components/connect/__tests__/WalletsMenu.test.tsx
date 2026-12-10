// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const m = vi.hoisted(() => ({ push: vi.fn(), pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => m.pathname, useRouter: () => ({ push: m.push }) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => String(o?.defaultValue ?? k) }),
}));

import { WalletsMenu } from "../WalletsMenu";
import { bookmarkStore, type Bookmark } from "@/hooks/useBookmarks";
import { payjoinHandoff } from "@/hooks/usePayjoinSessions";
import { placeholderFor } from "@/lib/backup/wallet-vault";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";

const wallet = (over: Partial<Bookmark> = {}): Bookmark => ({
  input: ZPUB, type: "wallet", grade: "B", score: 70, savedAt: 1, scriptType: "p2wpkh", network: "mainnet", ...over,
});

beforeEach(() => {
  localStorage.clear();
  bookmarkStore.remove();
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

  it("an unnamed wallet shows Wallet; a locked one hides its name, script type and network", () => {
    const ph = placeholderFor(ZPUB);
    bookmarkStore.set([wallet(), wallet({ input: ph, locked: true, label: "Secret name", scriptType: "p2tr", network: "testnet4" })]);
    render(<WalletsMenu />);
    openMenu();
    expect(screen.getByRole("button", { name: /^Wallet\s*p2wpkh/ })).toBeTruthy();
    const locked = screen.getByRole("button", { name: "Wallet (locked)" });
    expect(locked.textContent).not.toContain("Secret name");
    expect(locked.textContent).not.toContain("p2tr");
    expect(locked.textContent).not.toContain("testnet4");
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
