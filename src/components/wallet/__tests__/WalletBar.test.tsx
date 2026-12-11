// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within, waitFor } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }), initReactI18next: { type: "3rdParty", init: () => {} } };
});
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "mainnet", isUmbrel: false, customApiUrl: null, torStatus: "clearnet" }) }));
vi.mock("@/components/settings/NetworkSettings", () => ({ NetworkSettings: () => null }));

import { readFileSync } from "node:fs";
import { bookmarkStore } from "@/hooks/useBookmarks";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { WalletBar } from "../WalletBar";

/** matchMedia: wide (sm and up) or a phone */
let wide = true;

const base = {
  name: null, scriptType: "p2wpkh", locked: false, balance: 1_250_000, grade: "B" as const,
  saved: null, saveError: null, bookmark: null, onSend: () => {}, onCoins: () => {}, onLabels: () => {},
};

beforeAll(() => {
  MotionGlobalConfig.skipAnimations = true;
  // jsdom has no matchMedia: the bar asks for sm and up, SheetPanel for a phone
  window.matchMedia = ((q: string) => ({ matches: q.includes("min-width") ? wide : !wide, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  // jsdom has no ResizeObserver: report once on observe
  globalThis.ResizeObserver = class { constructor(private cb: () => void) {} observe() { this.cb(); } disconnect() {} unobserve() {} } as unknown as typeof ResizeObserver;
});
beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); wide = true; localStorage.clear(); bookmarkStore.remove(); });
afterEach(cleanup);

describe("WalletBar", () => {
  it("renders for a pasted wallet with Wallet + script type, balance and grade", () => {
    render(<WalletBar {...base} />);
    const bar = screen.getByTestId("wallet-bar");
    expect(bar.textContent).toContain("Wallet");
    expect(bar.textContent).toContain("p2wpkh");
    expect(screen.getByText("1,250,000 sats")).toBeTruthy();
    const verdict = document.createElement("section");
    verdict.id = "wallet-verdict";
    document.body.appendChild(verdict);
    fireEvent.click(screen.getByRole("button", { name: /Grade B/ }));
    expect(verdict.scrollIntoView).toHaveBeenCalled();
    verdict.remove();
  });

  it("renders a bookmark name for a connected wallet", () => {
    render(<WalletBar {...base} name="My Coldcard" />);
    expect(screen.getByText("My Coldcard")).toBeTruthy();
    expect(screen.getByTestId("wallet-bar").textContent).not.toContain("p2wpkh");
  });

  it("a locked wallet shows the lock glyph and nothing about the wallet", () => {
    render(<WalletBar {...base} scriptType={null} locked />);
    expect(screen.getByTestId("wallet-bar-locked")).toBeTruthy();
    expect(screen.getByTestId("wallet-bar").textContent).not.toContain("p2wpkh");
  });

  it("the actions call their handlers", () => {
    const onSend = vi.fn(), onCoins = vi.fn(), onLabels = vi.fn();
    render(<WalletBar {...base} onSend={onSend} onCoins={onCoins} onLabels={onLabels} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Coins" }));
    fireEvent.click(screen.getByRole("button", { name: "Labels" }));
    expect([onSend, onCoins, onLabels].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("the backend chip opens the read-only connection view without Continue", async () => {
    render(<WalletBar {...base} />);
    fireEvent.click(screen.getByRole("button", { name: /mempool\.space/ }));
    const dialog = screen.getByRole("dialog", { name: "Who sees this wallet" });
    expect(within(dialog).getByText("Exposed")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /Continue/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Receive only for a wallet that can receive (single-sig), first among the actions", () => {
    const { rerender } = render(<WalletBar {...base} />);
    expect(screen.queryByRole("button", { name: "Receive" })).toBeNull();
    const onReceive = vi.fn();
    rerender(<WalletBar {...base} onReceive={onReceive} />);
    const receive = screen.getByRole("button", { name: "Receive" });
    expect(receive.nextElementSibling?.textContent).toBe("Send");
    fireEvent.click(receive);
    expect(onReceive).toHaveBeenCalledTimes(1);
  });

  it("publishes its height as --wallet-bar-h, and the scroll targets clear it", () => {
    const { unmount } = render(<WalletBar {...base} />);
    expect(document.documentElement.style.getPropertyValue("--wallet-bar-h")).toBe("0px");
    unmount();
    expect(document.documentElement.style.getPropertyValue("--wallet-bar-h")).toBe("");
    // The bar's targets (#wallet-verdict, #wallet-advisor, #wallet-labels, #wallet-addresses) take the [id] scroll margin
    const css = readFileSync("src/app/globals.css", "utf8");
    expect(css).toMatch(/\[id\] \{[^}]*scroll-margin-top:[^;]*var\(--wallet-bar-h/);
  });

  it("on phones the sync area sits below the sticky bar, wider screens keep it inside", () => {
    const props = { ...base, saved: { scannedAt: Date.now(), status: "saved" as const, newTxs: 0 } };
    wide = false;
    render(<WalletBar {...props} />);
    expect(screen.getByTestId("wallet-bar").contains(screen.getByTestId("wallet-bar-sync"))).toBe(false);
    cleanup();
    wide = true;
    render(<WalletBar {...props} />);
    expect(screen.getByTestId("wallet-bar").contains(screen.getByTestId("wallet-bar-sync"))).toBe(true);
  });

  it("the bookmark's remove prompt opens below the sticky bar", () => {
    bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "B", score: 70, savedAt: 1, scriptType: "p2wpkh", network: "mainnet" }]);
    render(<WalletBar {...base} bookmark={{ input: ZPUB, scriptType: "p2wpkh", grade: "B", score: 70, snapshotKey: null }} />);
    fireEvent.click(screen.getByTestId("wallet-bookmark"));
    const prompt = screen.getByRole("group", { name: "Remove this wallet bookmark?" });
    expect(screen.getByTestId("wallet-bar").contains(prompt)).toBe(false);
  });
});
