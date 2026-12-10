// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent, within, act, waitFor } from "@testing-library/react";
import { analyzeTransactionSync } from "@/lib/analysis/analyze-sync";
import { TX_BASE_SCORE } from "@/lib/scoring/score";
import { buildResultViewModel } from "@/lib/view/tx-view-model";
import type { MempoolTransaction } from "@/lib/api/types";
import type { PayjoinClaim, PayjoinView } from "@/lib/view/payjoin-claim";

const reduced = vi.hoisted(() => ({ on: false }));
vi.mock("motion/react", async (orig) => ({ ...(await orig<typeof import("motion/react")>()), useReducedMotion: () => reduced.on }));
const clip = vi.hoisted(() => ({ copyToClipboard: vi.fn(async () => true) }));
vi.mock("@/lib/clipboard", () => clip);
vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }), initReactI18next: { type: "3rdParty", init: () => {} } };
});

import { PayjoinCard } from "../PayjoinCard";
import { EvidencePanel } from "../EvidencePanel";

const P2WPKH = ["bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l", "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"];
function tx(ins: number[], outs: number[], fee: number): MempoolTransaction {
  return {
    txid: "c".repeat(64), version: 2, locktime: 0, size: 222, weight: 561, fee,
    status: { confirmed: false },
    vin: ins.map((value, i) => ({
      txid: `${i}`.repeat(64), vout: 0, scriptsig: "", scriptsig_asm: "", is_coinbase: false, sequence: 0xfffffffd, witness: ["30", "02"],
      prevout: { scriptpubkey: "", scriptpubkey_asm: "", scriptpubkey_type: "v0_p2wpkh", scriptpubkey_address: P2WPKH[i]!, value },
    })),
    vout: outs.map((value, i) => ({ scriptpubkey: "", scriptpubkey_asm: "", scriptpubkey_type: "v0_p2wpkh", scriptpubkey_address: P2WPKH[i + 2]!, value })),
  };
}
const vmOf = (t: MempoolTransaction) => buildResultViewModel({ result: analyzeTransactionSync(t), baseScore: TX_BASE_SCORE, tx: t });

const tx2x2 = tx([60_000, 40_000], [70_000, 29_000], 1_000);
const vm = vmOf(tx2x2);
const claim: PayjoinClaim = { inputs: ["s", "r"], outputs: ["r", "s"] };

function card(over: Partial<Parameters<typeof PayjoinCard>[0]> = {}) {
  const props = { tx: tx2x2, vm, claim, view: "clear" as PayjoinView, onViewChange: vi.fn(), network: "mainnet" as const, onHide: vi.fn(), ...over };
  return { ...render(<PayjoinCard {...props} />), props };
}
/** The card with its own view state, as EvidencePanel holds it. */
function Stateful() {
  const [view, setView] = useState<PayjoinView>("clear");
  return <PayjoinCard tx={tx2x2} vm={vm} claim={claim} view={view} onViewChange={setView} network="mainnet" onHide={() => {}} />;
}

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.getBoundingClientRect = () => ({ width: 1200, height: 800, top: 0, left: 0, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
});
beforeEach(() => { reduced.on = false; clip.copyToClipboard.mockClear(); });

describe("PayjoinCard", () => {
  it("compact renders only the shown view; default keeps both panels", () => {
    const { container, rerender, props } = card({ compact: true });
    expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
    rerender(<PayjoinCard {...props} compact view="outsider" />);
    expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
    expect(container.querySelector('[id$="-panel-clear"]')).toBeNull();
    rerender(<PayjoinCard {...props} compact={false} />);
    expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(2);
  });

  it("shows chip and detail line", () => {
    card();
    expect(screen.getByText("Payjoin, claimed by this link")).toBeTruthy();
    expect(screen.getByText("Only visible to you")).toBeTruthy();
    expect(screen.getByText(/From the # part of this link\. It is never sent to any server\./)).toBeTruthy();
  });

  it("clear view figures", () => {
    card();
    const panel = screen.getByRole("tabpanel");
    expect(within(panel).getByText("Sender paid").nextSibling?.textContent).toBe("31,000 sats");
    expect(within(panel).getByText("Recipient received").nextSibling?.textContent).toBe("30,000 sats");
    expect(within(panel).getByText("Fee").nextSibling?.textContent).toBe("1,000 sats");
    expect(within(panel).getByText("Claimed by this link, not proof of payment.")).toBeTruthy();
  });

  it("no totals line when payjoinNet is null", () => {
    card({ tx: tx([10_000, 50_000], [5_000, 54_000], 1_000) });
    const panel = screen.getByRole("tabpanel");
    expect(within(panel).getByText("The amounts in this claim don't add up, so no totals are shown.")).toBeTruthy();
    expect(within(panel).queryByText("Sender paid")).toBeNull();
  });

  it("everyone else's view lists wrong readings struck through", () => {
    card({ view: "outsider" });
    const panel = screen.getByRole("tabpanel");
    expect(within(panel).getByText(/^One wallet paid 70,000 sats and kept 29,000 sats as change$/)).toBeTruthy();
    const struck = within(panel).getByText("One wallet paid with all 2 inputs");
    expect(struck.className).toMatch(/line-through/);
    expect(within(panel).getByText("Two wallets: the recipient owns 1 of the 2 inputs")).toBeTruthy();
    expect(within(panel).getByText("Wallet spent 71,000 sats").className).toMatch(/line-through/);
    expect(within(panel).getByText("Sender paid 31,000 sats")).toBeTruthy();
  });

  it("double click on the toggle ends on the last clicked view", () => {
    render(<Stateful />);
    const [clear, outsider] = screen.getAllByRole("tab");
    fireEvent.click(outsider!);
    fireEvent.click(clear!);
    fireEvent.click(outsider!);
    expect(outsider!.getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByRole("tabpanel")).queryByText("Sender paid")).toBeNull();
    expect(screen.getByRole("tabpanel", { name: "Everyone else's view" })).toBeTruthy();
  });

  it("tabs follow the keyboard pattern: roving tabindex, arrows wrap, Home/End", () => {
    render(<Stateful />);
    const [clear, outsider] = screen.getAllByRole("tab");
    expect(clear!.tabIndex).toBe(0);
    expect(outsider!.tabIndex).toBe(-1);
    clear!.focus();
    fireEvent.keyDown(clear!, { key: "ArrowRight" });
    expect(outsider!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(outsider);
    expect([clear!.tabIndex, outsider!.tabIndex]).toEqual([-1, 0]);
    fireEvent.keyDown(outsider!, { key: "ArrowRight" }); // wraps
    expect(document.activeElement).toBe(clear);
    expect(clear!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(clear!, { key: "ArrowLeft" }); // wraps back
    expect(document.activeElement).toBe(outsider);
    fireEvent.keyDown(outsider!, { key: "Home" });
    expect(document.activeElement).toBe(clear);
    fireEvent.keyDown(clear!, { key: "End" });
    expect(document.activeElement).toBe(outsider);
    expect(outsider!.getAttribute("aria-selected")).toBe("true");
  });

  it("focus moves to the confirm's Copy, and back to the trigger after Cancel or Copy", async () => {
    card();
    const trigger = screen.getByRole("button", { name: "Copy link with Payjoin view" });
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy link with Payjoin view" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy link with Payjoin view" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy" })); });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy link with Payjoin view" }));
  });

  it("copy with view asks first, then copies a link with &pj=", async () => {
    card();
    fireEvent.click(screen.getByRole("button", { name: "Copy link with Payjoin view" }));
    expect(clip.copyToClipboard).not.toHaveBeenCalled();
    expect(screen.getByText("Anyone with this link sees which coins are whose.")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy" })); });
    expect(clip.copyToClipboard).toHaveBeenCalledWith(`https://am-i.exposed/#tx=${"c".repeat(64)}&pj=1:sr:rs`);
    expect(await screen.findByText("Copied")).toBeTruthy();
  });

  it("hide calls onHide", () => {
    const { props } = card();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(props.onHide).toHaveBeenCalledTimes(1);
  });

  it("root has print:hidden", () => {
    const { container } = card();
    expect((container.firstElementChild as HTMLElement).className).toMatch(/print:hidden/);
  });

  it("reduced motion renders without motion transforms", () => {
    const moved = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("[style]")].filter((el) => /translate/.test(el.style.transform));
    const full = render(<Stateful />);
    expect(moved(full.container).length).toBeGreaterThan(0); // the resting hidden view sits offset
    full.unmount();
    reduced.on = true;
    const { container } = render(<Stateful />);
    fireEvent.click(screen.getAllByRole("tab")[1]!);
    expect(moved(container)).toHaveLength(0);
  });
});

describe("EvidencePanel with a Payjoin claim", () => {
  it("hides the stage's Analyst view button and the card drives the stage", async () => {
    const real = tx2x2;
    history.replaceState(null, "", `#tx=${real.txid}&pj=1:sr:rs`);
    render(
      <EvidencePanel inputType="txid" vm={vm} result={analyzeTransactionSync(real)} txData={real} addressData={null}
        onScan={() => {}} onFindingClick={() => {}} highlightId={null} reveal={{ isRevealed: () => true, playing: false } as never} />,
    );
    const stage = await screen.findByTestId("tx-stage");
    expect(screen.queryByRole("button", { name: "Analyst view" })).toBeNull();
    expect(within(stage).getAllByText("Sender").length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole("tab")[1]!);
    await waitFor(() => expect(within(stage).queryAllByText("Sender")).toHaveLength(0));
    history.replaceState(null, "", "/");
  });

  it("Hide moves focus to the evidence heading", async () => {
    history.replaceState(null, "", `#tx=${tx2x2.txid}&pj=1:sr:rs`);
    render(
      <EvidencePanel inputType="txid" vm={vm} result={analyzeTransactionSync(tx2x2)} txData={tx2x2} addressData={null}
        onScan={() => {}} onFindingClick={() => {}} highlightId={null} reveal={{ isRevealed: () => true, playing: false } as never} />,
    );
    await screen.findByTestId("tx-stage");
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByTestId("payjoin-card")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
    history.replaceState(null, "", "/");
  });

  it("an invalid claim shows the notice and no card", () => {
    history.replaceState(null, "", `#tx=${tx2x2.txid}&pj=1:srs:rs`);
    render(
      <EvidencePanel inputType="txid" vm={vm} result={analyzeTransactionSync(tx2x2)} txData={tx2x2} addressData={null}
        onScan={() => {}} onFindingClick={() => {}} highlightId={null} reveal={{ isRevealed: () => true, playing: false } as never} />,
    );
    expect(screen.getByText("This link's Payjoin details don't match this transaction")).toBeTruthy();
    expect(screen.queryByText("Only visible to you")).toBeNull();
    history.replaceState(null, "", "/");
  });
});
