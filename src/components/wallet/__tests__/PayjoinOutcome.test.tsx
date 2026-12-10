// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { PayjoinRecord } from "@/lib/payjoin/store";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
const clip = vi.hoisted(() => ({ copyToClipboard: vi.fn(async () => true) }));
vi.mock("@/lib/clipboard", () => clip);
const nav = vi.hoisted(() => ({ setHash: vi.fn() }));
vi.mock("@/lib/hash-nav", () => nav);
vi.mock("@/lib/payjoin/psbt", () => ({ prevoutsOfPsbt: () => new Map() }));

import { Outcome } from "../payjoin/Outcome";

const PJ = "ab".repeat(32), ORIG = "cd".repeat(32);
const rec = (state: PayjoinRecord["lock"]["state"]): PayjoinRecord => ({
  lock: {
    id: "s", network: "signet", outpoints: [], recipient: { address: "tb1q", amount: 60_000 }, mailboxHash: "", originalTx: "00", originalTxid: ORIG, state,
    payjoinTxid: PJ, createdAt: 0, expiresAt: 0, updatedAt: 0,
  },
  progress: null,
});
const show = (screen: "paid-payjoin" | "paid-fallback" | "spent-elsewhere", state: PayjoinRecord["lock"]["state"], net: "signet" | "mainnet" = "signet") => {
  const onClose = vi.fn();
  render(<Outcome screen={screen} rec={rec(state)} appNetwork={net} onClose={onClose} />);
  return onClose;
};
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Outcome", () => {
  it("paid with Payjoin: summary, state, short txid, copy and View transaction", async () => {
    const onClose = show("paid-payjoin", "paid-payjoin");
    // The fee cannot be read from this record: the summary says so by leaving it out
    expect(screen.getByTestId("pj-paid-summary").textContent).toBe("You paid 60,000 sats to the recipient.");
    expect(screen.getByText("Confirmed")).toBeTruthy();
    expect(screen.getByText(`${PJ.slice(0, 8)}...${PJ.slice(-4)}`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy transaction ID" }));
    await waitFor(() => expect(clip.copyToClipboard).toHaveBeenCalledWith(PJ));
    fireEvent.click(screen.getByTestId("pj-view-tx"));
    expect(nav.setHash).toHaveBeenCalledWith(`tx=${PJ}`);
    expect(onClose).toHaveBeenCalled();
  });

  it("the fee-bump note shows only while the Payjoin is confirming", () => {
    show("paid-payjoin", "confirming");
    expect(screen.getByTestId("pj-rbf-note").textContent).toMatch(/cannot be fee-bumped by the sender alone/);
    cleanup();
    show("paid-payjoin", "paid-payjoin");
    expect(screen.queryByTestId("pj-rbf-note")).toBeNull();
    cleanup();
    show("paid-fallback", "confirming");
    expect(screen.queryByTestId("pj-rbf-note")).toBeNull();
  });

  it("paid normally while confirming shows the original txid and waiting state", () => {
    show("paid-fallback", "confirming");
    expect(screen.getByText("Waiting for confirmation")).toBeTruthy();
    expect(screen.getByText(`${ORIG.slice(0, 8)}...${ORIG.slice(-4)}`)).toBeTruthy();
  });

  it("no View transaction on another network, none on a stopped session", () => {
    show("paid-payjoin", "paid-payjoin", "mainnet");
    expect(screen.queryByTestId("pj-view-tx")).toBeNull();
    cleanup();
    show("spent-elsewhere", "stopped");
    expect(screen.queryByTestId("pj-paid-summary")).toBeNull();
    expect(screen.getByText("Close")).toBeTruthy();
  });
});
