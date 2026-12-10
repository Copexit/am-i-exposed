// @vitest-environment jsdom
import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { analyzeTransactionSync } from "@/lib/analysis/analyze-sync";
import { TX_BASE_SCORE } from "@/lib/scoring/score";
import { buildResultViewModel } from "@/lib/view/tx-view-model";
import type { MempoolTransaction } from "@/lib/api/types";
import type { Party, PayjoinClaim, PayjoinView } from "@/lib/view/payjoin-claim";
import { TxStage } from "../TxStage";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});

const FIXTURES = join(__dirname, "../../../lib/analysis/heuristics/__tests__/fixtures/api-responses");
const load = (f: string) => JSON.parse(readFileSync(join(FIXTURES, f), "utf-8")) as MempoolTransaction;

/** A fixture with a second input from a different address (a claim needs both parties among the inputs). */
function twoInputs(tx: MempoolTransaction, nOut = tx.vout.length): MempoolTransaction {
  const a = tx.vin[0]!;
  const b = { ...a, txid: "ab".repeat(32), vout: 1, prevout: a.prevout && { ...a.prevout, scriptpubkey_address: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT" } };
  return { ...tx, vin: [a, b], vout: tx.vout.slice(0, nOut) };
}
const vmOf = (tx: MempoolTransaction) => buildResultViewModel({ result: analyzeTransactionSync(tx), baseScore: TX_BASE_SCORE, tx });

const tx2x2 = twoInputs(load("simple-legacy-p2pkh.json"));
const vm = vmOf(tx2x2);
const claim: PayjoinClaim = { inputs: ["s", "r"], outputs: ["r", "s"] };
const pj = (view: PayjoinView, c: PayjoinClaim = claim, onViewChange = vi.fn()) => ({ claim: c, view, onViewChange });

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.getBoundingClientRect = () => ({ width: 1200, height: 800, top: 0, left: 0, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
});

describe("TxStage with a Payjoin claim", () => {
  it("clear view: chips and party tones, no analyst toggle", () => {
    render(<TxStage tx={tx2x2} vm={vm} payjoin={pj("clear")} />);
    expect(screen.queryByRole("button", { name: "Analyst view" })).toBeNull();
    expect(screen.getAllByText("Sender")).toHaveLength(2); // 1 input + 1 output for 1:sr:rs
    expect(screen.getAllByText("Recipient")).toHaveLength(2);
    const stage = screen.getByTestId("tx-stage");
    const accents = [...stage.querySelectorAll<HTMLElement>("[data-party]")].map((el) => el.dataset.party);
    expect(accents.sort()).toEqual(["r", "r", "s", "s"]);
  });

  it("you: the user's party is labelled You", () => {
    render(<TxStage tx={tx2x2} vm={vm} payjoin={{ ...pj("clear"), you: "s" }} />);
    expect(screen.getAllByText("You")).toHaveLength(2);
    expect(screen.queryByText("Sender")).toBeNull();
    expect(screen.getAllByText("Recipient")).toHaveLength(2);
  });

  it("outsider view: analyst summary shown, no party chips", () => {
    render(<TxStage tx={tx2x2} vm={vm} payjoin={pj("outsider")} />);
    expect(screen.queryByText("Sender")).toBeNull();
    expect(screen.queryByText("Recipient")).toBeNull();
    expect(screen.getByText(/Read as one owner: 2 inputs/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Analyst view" })).toBeNull();
  });

  it("no payjoin prop: unchanged (analyst toggle present)", () => {
    render(<TxStage tx={tx2x2} vm={vm} />);
    expect(screen.getByRole("button", { name: "Analyst view" })).toBeTruthy();
    expect(screen.queryByText("Sender")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("13 outputs with a claim: renders, the more row has no chip", () => {
    const tx13 = twoInputs(load("batch-withdrawal-143.json"), 13);
    const outputs: Party[] = Array.from({ length: 13 }, (_, i) => (i === 0 ? "r" : "s"));
    render(<TxStage tx={tx13} vm={vmOf(tx13)} payjoin={pj("clear", { inputs: ["s", "r"], outputs })} />);
    const more = screen.getByText(/^\+\d+ more$/).closest("[data-port]") as HTMLElement;
    expect(within(more).queryByText(/Sender|Recipient/)).toBeNull();
    const shown = screen.getByTestId("tx-stage").querySelectorAll('[data-port^="output-"]:not([data-port="output-more"])').length;
    expect(screen.getAllByText("Recipient")).toHaveLength(2); // input 1 + output 0
    expect(screen.getAllByText("Sender")).toHaveLength(1 + shown - 1);
  });

  it("an OP_RETURN output gets its chip", () => {
    const txOp = twoInputs(load("op-return-charley.json"));
    expect(txOp.vout.some((o) => o.scriptpubkey_type === "op_return")).toBe(true);
    render(<TxStage tx={txOp} vm={vmOf(txOp)} payjoin={pj("clear", { inputs: ["s", "r"], outputs: ["s", "s"] })} />);
    expect(screen.getAllByText("Sender")).toHaveLength(3);
    expect(screen.getAllByText("Recipient")).toHaveLength(1);
  });

  it("fullscreen shows the view switch and calls onViewChange", () => {
    const onViewChange = vi.fn();
    render(<TxStage tx={tx2x2} vm={vm} payjoin={pj("clear", claim, onViewChange)} />);
    expect(screen.queryByRole("tablist")).toBeNull(); // inline: the card holds the switch
    fireEvent.click(screen.getByRole("button", { name: "Open fullscreen" }));
    const dialog = screen.getByRole("dialog");
    // no panels to control there, so a radio group rather than tabs
    const clear = within(dialog).getByRole("radio", { name: "Clear view" });
    expect(clear.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Everyone else's view" }));
    expect(onViewChange).toHaveBeenCalledWith("outsider");
  });

  it("a tier with mixed parties gets no chip", () => {
    const cj = load("wabisabi-coinjoin.json");
    const alt = (n: number): Party[] => Array.from({ length: n }, (_, i) => (i % 2 ? "r" : "s"));
    render(<TxStage tx={cj} vm={vmOf(cj)} payjoin={pj("clear", { inputs: alt(cj.vin.length), outputs: alt(cj.vout.length) })} />);
    const tier = screen.getAllByText(/^\d+ × /)[0]!.closest("[data-port]") as HTMLElement;
    expect(within(tier).queryByText(/Sender|Recipient/)).toBeNull();
  });

  it("party overlay elements are hidden in print", () => {
    render(<TxStage tx={tx2x2} vm={vm} payjoin={pj("clear")} />);
    const chip = screen.getAllByText("Sender")[0]!.closest("[data-party-chip]") as HTMLElement;
    expect(chip.className).toContain("print:hidden");
    for (const el of screen.getByTestId("tx-stage").querySelectorAll("[data-party], [data-party-ribbon]")) expect(el.getAttribute("class")).toContain("print:hidden");
  });
});
