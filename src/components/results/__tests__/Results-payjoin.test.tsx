// @vitest-environment jsdom
import { describe, it, expect, beforeAll, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { analyzeTransactionSync } from "@/lib/analysis/analyze-sync";
import type { MempoolTransaction } from "@/lib/api/types";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }), initReactI18next: { type: "3rdParty", init: () => {} } };
});
// Only EvidencePanel is under test: the other sections render nothing
const stub = vi.hoisted(() => (name: string) => () => ({ [name]: () => null }));
vi.mock("@/components/results/InlineSearchBar", stub("InlineSearchBar"));
vi.mock("@/components/results/ResultsFooter", stub("ResultsFooter"));
vi.mock("../VerdictBand", stub("VerdictBand"));
vi.mock("../ResultActions", stub("ResultActions"));
vi.mock("../SectionNav", stub("SectionNav"));
vi.mock("../TipRow", stub("TipRow"));
vi.mock("../FindingsList", stub("FindingsList"));
vi.mock("../ExplainRail", stub("ExplainRail"));
vi.mock("../AnalystWorkspace", stub("AnalystWorkspace"));
vi.mock("../ContextSection", stub("ContextSection"));
vi.mock("@/components/services/ServiceCheck", stub("ServiceCheck"));
vi.mock("@/components/stage/TxStage", stub("TxStage"));
const pj = vi.hoisted(() => ({ sessions: [] as { lock: { payjoinTxid?: string } }[] }));
vi.mock("@/hooks/usePayjoinSessions", () => ({ usePayjoinSessions: () => ({ sessions: pj.sessions }) }));

import { Results } from "../Results";

const P2WPKH = ["bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l", "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"];
function tx(txid: string): MempoolTransaction {
  return {
    txid, version: 2, locktime: 0, size: 222, weight: 561, fee: 1_000,
    status: { confirmed: false },
    vin: [60_000, 40_000].map((value, i) => ({
      txid: `${i}`.repeat(64), vout: 0, scriptsig: "", scriptsig_asm: "", is_coinbase: false, sequence: 0xfffffffd, witness: ["30", "02"],
      prevout: { scriptpubkey: "", scriptpubkey_asm: "", scriptpubkey_type: "v0_p2wpkh", scriptpubkey_address: P2WPKH[i]!, value },
    })),
    vout: [70_000, 29_000].map((value, i) => ({ scriptpubkey: "", scriptpubkey_asm: "", scriptpubkey_type: "v0_p2wpkh", scriptpubkey_address: P2WPKH[i + 2]!, value })),
  };
}
const props = (t: MempoolTransaction) => ({
  query: t.txid, inputType: "txid" as const, result: analyzeTransactionSync(t), txData: t, addressData: null,
  addressTxs: null, txBreakdown: null, onScan: () => {}, onBack: () => {}, reveal: false,
});

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

describe("Results with a Payjoin claim", () => {
  it("a new txid opens in the Clear view", () => {
    const a = tx("a".repeat(64)), b = tx("b".repeat(64));
    history.replaceState(null, "", `#tx=${a.txid}&pj=1:sr:rs`);
    const { rerender } = render(<Results {...props(a)} />);
    fireEvent.click(screen.getByRole("tab", { name: "Everyone else's view" }));
    expect(screen.getByRole("tab", { name: "Everyone else's view" }).getAttribute("aria-selected")).toBe("true");
    history.replaceState(null, "", `#tx=${b.txid}&pj=1:sr:rs`);
    rerender(<Results {...props(b)} />);
    expect(screen.getByRole("tab", { name: "Clear view" }).getAttribute("aria-selected")).toBe("true");
    history.replaceState(null, "", "/");
  });
});

describe("Results: the user's own Payjoin", () => {
  it("#tx=<payjoinTxid>&pj=.. says You when a session on this device sent it", () => {
    const a = tx("a".repeat(64));
    pj.sessions = [{ lock: { payjoinTxid: a.txid } }];
    history.replaceState(null, "", `#tx=${a.txid}&pj=1:sr:rs`);
    render(<Results {...props(a)} />);
    expect(screen.getByText("You paid")).toBeTruthy();
    history.replaceState(null, "", "/");
    pj.sessions = [];
  });

  it("the same link without a matching session names the sender", () => {
    const a = tx("a".repeat(64));
    pj.sessions = [{ lock: { payjoinTxid: "e".repeat(64) } }];
    history.replaceState(null, "", `#tx=${a.txid}&pj=1:sr:rs`);
    render(<Results {...props(a)} />);
    expect(screen.getByText("Sender paid")).toBeTruthy();
    history.replaceState(null, "", "/");
    pj.sessions = [];
  });

  it("a local Payjoin from the dialog shows the card with You, without any hash", () => {
    const a = tx("a".repeat(64));
    history.replaceState(null, "", "/");
    const local = { source: "psbt" as const, status: "signed" as const, tx: a, missingPrevouts: [], signedHex: "02", psbt: null };
    render(<Results {...props(a)} local={local} localPayjoin={{ claim: { inputs: ["s", "r"], outputs: ["r", "s"] }, sessionId: "s1", sent: "payjoin" }} />);
    expect(screen.getByText("You paid")).toBeTruthy();
  });

  it("the original sent from a session is a normal payment: no card", () => {
    const a = tx("a".repeat(64));
    history.replaceState(null, "", "/");
    const local = { source: "psbt" as const, status: "signed" as const, tx: a, missingPrevouts: [], signedHex: "02", psbt: null };
    render(<Results {...props(a)} local={local} localPayjoin={{ claim: { inputs: ["s", "r"], outputs: ["r", "s"] }, sessionId: "s1", sent: "original" }} />);
    expect(screen.queryByText("You paid")).toBeNull();
  });
});
