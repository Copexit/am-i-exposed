// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, within, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) => {
    const key = o.count !== undefined && o.count !== 1 && en[`${k}_other`] ? `${k}_other` : k;
    return (en[key] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  };
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
vi.mock("@/hooks/useChainTip", () => ({ useChainTip: () => 900_000 }));
const pj = vi.hoisted(() => ({ sessions: [] as unknown[], receives: [] as unknown[], stop: vi.fn(async (_id: string) => {}), confirm: vi.fn(async (_m: string, _t: string) => true) }));
vi.mock("@/hooks/usePayjoinSessions", () => ({ usePayjoinSessions: () => ({ sessions: pj.sessions, receives: pj.receives, stopReceive: pj.stop }) }));
vi.mock("@/lib/platform", async (orig) => ({ ...(await orig<typeof import("@/lib/platform")>()), confirmDialog: pj.confirm }));

import { WalletUtxoList } from "../WalletUtxoList";
import { useCoinControl } from "../useCoinControl";
import { buildCoinInputs } from "@/lib/analysis/coin-selection";
import { History, testerHistory, recv, chg, ext, walletAddrs } from "@/lib/analysis/__tests__/fixtures/wallet-history";

afterEach(cleanup);

const TXID = (c: string) => c.repeat(64);
type U = { txid: string; vout?: number; value: number; height?: number };

function info(address: string, path: string, utxos: U[], funded = utxos.length): WalletAddressInfo {
  return {
    derived: { address, path, isChange: path.startsWith("1/"), index: Number(path.split("/")[1]) },
    addressData: { chain_stats: { funded_txo_count: funded }, mempool_stats: { funded_txo_count: 0 } },
    txs: [],
    utxos: utxos.map(u => ({
      txid: u.txid, vout: u.vout ?? 0, value: u.value,
      status: u.height ? { confirmed: true, block_height: u.height } : { confirmed: false },
    })),
  } as unknown as WalletAddressInfo;
}

const amounts = () => screen.getAllByTestId("utxo-amount").map(a => a.textContent!.replace(" sats", ""));

describe("WalletUtxoList", () => {
  const wallet = [
    info("bc1qreceiveaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "0/12", [
      { txid: TXID("a"), value: 50_000, height: 899_000 },
      { txid: TXID("b"), vout: 1, value: 300, height: 899_990 },
    ]),
    info("bc1qchangebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "1/3", [
      { txid: TXID("a"), vout: 2, value: 120_000, height: 899_000 },
      { txid: "not-a-txid", value: 1_000 },
    ]),
  ];

  it("lists every coin by amount, with badges, ages, hints and a total", () => {
    render(<WalletUtxoList addressInfos={wallet} onScan={() => {}} />);
    expect(amounts()).toEqual(["120,000", "50,000", "1,000", "300"]);
    const [top, second, third, last] = screen.getAllByTestId("utxo-row");
    expect(within(top!).getByText("change")).toBeTruthy();
    expect(within(top!).getByText("1/3")).toBeTruthy();
    expect(within(top!).getByText("1,001 confirmations")).toBeTruthy();
    expect(within(top!).getByText("Same tx as #2")).toBeTruthy();
    expect(within(second!).getByText("receive")).toBeTruthy();
    expect(within(second!).getByText("0/12")).toBeTruthy();
    expect(within(third!).getByText("Unconfirmed")).toBeTruthy();
    expect(within(third!).getByText("Uneconomical at 20 sat/vB")).toBeTruthy();
    expect(within(last!).getByText("Dust")).toBeTruthy();
    expect(within(last!).getByText("Same address as #2")).toBeTruthy();
    expect(screen.getByTestId("utxo-total").textContent).toContain("171,300 sats");
    expect(screen.getByTestId("utxo-total").textContent).toContain("4 UTXOs");
  });

  it("scans only valid txids through onScan, with the full outpoint on title, and labels the copy button", () => {
    const onScan = vi.fn();
    render(<WalletUtxoList addressInfos={wallet} onScan={onScan} />);
    const scans = screen.getAllByRole("button", { name: /^Scan the funding transaction of / });
    expect(scans).toHaveLength(3);
    expect(scans[0]!.getAttribute("title")).toBe(`${TXID("a")}:2`);
    expect(scans[0]!.textContent).toBe("aaaaaaaa...aaaa:2");
    fireEvent.click(scans[0]!);
    expect(onScan).toHaveBeenCalledWith(TXID("a"));
    const third = screen.getAllByTestId("utxo-row")[2]!;
    expect(within(third).queryByRole("button", { name: /^Scan/ })).toBeNull();
    expect(within(third).getByRole("button", { name: "Copy not-a-txid:0" }).getAttribute("type")).toBe("button");
  });

  it("exposes column labels to screen readers as a table", () => {
    render(<WalletUtxoList addressInfos={wallet} onScan={() => {}} />);
    const table = screen.getByRole("table", { name: "Coins (UTXOs)" });
    expect(within(table).getAllByRole("columnheader").map(h => h.textContent)).toEqual(["#", "Coin", "Amount", "Path", "Address", "Age", "On-chain links"]);
    expect(within(within(table).getAllByRole("row")[1]!).getAllByRole("cell")).toHaveLength(7);
  });

  it("sorts by amount both ways and by age", () => {
    render(<WalletUtxoList addressInfos={wallet} onScan={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Amount, largest first" }));
    expect(amounts()).toEqual(["300", "1,000", "50,000", "120,000"]);
    expect(screen.getByRole("button", { name: "Amount, smallest first" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Age" }));
    // Oldest first, ties by amount; unconfirmed last
    expect(amounts()).toEqual(["120,000", "50,000", "300", "1,000"]);
    fireEvent.click(screen.getByRole("button", { name: "Age, oldest first" }));
    expect(amounts()).toEqual(["1,000", "300", "120,000", "50,000"]);
  });

  it("collapses to 20 rows with Show all N", () => {
    const many = [info("bc1qmanyaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "0/0", Array.from({ length: 25 }, (_, i) => ({ txid: TXID("c"), vout: i, value: 10_000 + i, height: 899_500 })))];
    render(<WalletUtxoList addressInfos={many} onScan={() => {}} />);
    expect(screen.getAllByTestId("utxo-row")).toHaveLength(20);
    fireEvent.click(screen.getByRole("button", { name: "Show all 25" }));
    expect(screen.getAllByTestId("utxo-row")).toHaveLength(25);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.getAllByTestId("utxo-row")).toHaveLength(20);
    expect(screen.getByTestId("utxo-total").textContent).toContain(`${(25 * 10_000 + 300).toLocaleString("en-US")} sats`);
  });

  it("titles the path with the chain, index and full derivation, and shows each coin's origin class", () => {
    render(<WalletUtxoList addressInfos={wallet} onScan={() => {}} accountPath="m/84'/0'/0'" />);
    const top = screen.getAllByTestId("utxo-row")[0]!;
    expect(within(top).getByTitle("Change chain, index 3 (m/84'/0'/0'/1/3)")).toBeTruthy();
    expect(within(top).getByText("Unknown origin")).toBeTruthy();
  });

  it("labels CoinJoin change as CoinJoin change, never as mixed (tester wallet)", () => {
    const { h, addresses } = testerHistory();
    render(<WalletUtxoList addressInfos={h.infos(addresses)} onScan={() => {}} />);
    const cj = screen.getAllByTestId("utxo-row").find(r => r.textContent!.includes("15,240,920"))!;
    expect(within(cj).getByText("CoinJoin change")).toBeTruthy();
    expect(within(cj).queryByText("Mixed (CoinJoin)")).toBeNull();
    // Change on the change chain: the chain chip already says it
    expect(screen.queryAllByText("Change")).toHaveLength(0);
    // One (inferred) cluster for the whole wallet: said once, no per-row link chips
    expect(screen.getByTestId("utxo-all-linked").textContent).toMatch(/^All 11 coins are probably linked by this wallet's history/);
    expect(screen.queryByText(/^Group /)).toBeNull();
    expect(screen.queryByText(/^Linked to/)).toBeNull();
  });

  it("letters each linked group, dashed with a ? when only probably linked", () => {
    const h = new History();
    h.receive(recv(0), 50_000, 100);
    h.receive(recv(0), 60_000, 101); // same address: certain
    const r = h.receive(recv(1), 1_000_000, 102);
    h.tx([r], [{ address: ext(1), value: 100_007 }, { address: chg(0), value: 400_000 }, { address: recv(2), value: 498_000 }], 103); // two wallet outputs: inferred
    h.receive(recv(3), 70_000, 104); // alone
    render(<WalletUtxoList addressInfos={h.infos(walletAddrs(4))} onScan={() => {}} />);
    expect(screen.queryByTestId("utxo-all-linked")).toBeNull();
    const probable = screen.getAllByText("Group A?");
    expect(probable).toHaveLength(2);
    expect(probable[0]!.className).toContain("border-dashed");
    expect(screen.getAllByText("Group B")).toHaveLength(2);
    expect(screen.getAllByText("Group B")[0]!.className).not.toContain("border-dashed");
  });

  it("explains the on-chain link chips in a legend, and keeps label tags out of that column", () => {
    render(<WalletUtxoList addressInfos={wallet} onScan={() => {}} />);
    const legend = screen.getByTestId("links-legend");
    expect(within(legend).queryByText("Self-transfer")).toBeNull();
    (legend as HTMLDetailsElement).open = true;
    fireEvent(legend, new Event("toggle"));
    expect(within(legend).getByText("Created in the same transaction as coin #3, so an observer can tie them together.")).toBeTruthy();
    expect(within(legend).getByText("This coin came from a payment the wallet made to itself.")).toBeTruthy();
    expect(within(legend).getByText(/^Dashed: probably linked/)).toBeTruthy();
  });
});


describe("WalletUtxoList: coins in a Payjoin payment", () => {
  const coins = [info("bc1qreceiveaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "0/12", [{ txid: TXID("a"), value: 50_000, height: 899_000 }, { txid: TXID("b"), value: 20_000, height: 899_000 }])];
  const lockOf = (outpoints: string[], state = "waiting") => ({
    lock: { id: "s1", network: "mainnet", outpoints, recipient: { address: "bc1qx", amount: 1 }, mailboxHash: "", originalTx: "", originalTxid: "", state, createdAt: 1, expiresAt: 2, updatedAt: 1 },
    screen: "waiting",
  });
  afterEach(() => { pj.sessions = []; });

  it("a locked coin shows the chip and its checkbox is disabled, whatever wallet key scanned it", () => {
    pj.sessions = [lockOf([`${TXID("a")}:0`])];
    function Harness() {
      const control = useCoinControl(null, buildCoinInputs(coins));
      return <WalletUtxoList addressInfos={coins} onScan={() => {}} control={control} />;
    }
    render(<Harness />);
    const rows = screen.getAllByTestId("utxo-row");
    const locked = rows.find(r => r.textContent!.includes("50,000"))!;
    const free = rows.find(r => r.textContent!.includes("20,000"))!;
    expect(within(locked).getByText("In a Payjoin payment")).toBeTruthy();
    expect((within(locked).getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
    expect(within(free).queryByText("In a Payjoin payment")).toBeNull();
    expect((within(free).getByRole("checkbox") as HTMLInputElement).disabled).toBe(false);
  });

  it("a coin ticked before a Payjoin payment took it shows unticked and leaves the selection", () => {
    const sel: { current: ReadonlySet<string> } = { current: new Set() };
    function Harness() {
      const control = useCoinControl(null, buildCoinInputs(coins));
      useEffect(() => { sel.current = control.selected; });
      return <WalletUtxoList addressInfos={coins} onScan={() => {}} control={control} />;
    }
    const { rerender } = render(<Harness />);
    const row = () => screen.getAllByTestId("utxo-row").find(r => r.textContent!.includes("50,000"))!;
    fireEvent.click(within(row()).getByRole("checkbox"));
    expect((within(row()).getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    pj.sessions = [lockOf([`${TXID("a")}:0`])];
    rerender(<Harness />);
    expect((within(row()).getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(sel.current.has(`${TXID("a")}:0`)).toBe(false);
  });

  it("a finished payment releases the coin", () => {
    pj.sessions = [lockOf([`${TXID("a")}:0`], "paid-payjoin")];
    render(<WalletUtxoList addressInfos={coins} onScan={() => {}} />);
    expect(screen.queryByText("In a Payjoin payment")).toBeNull();
  });
});

describe("WalletUtxoList: the coin a Payjoin receive reserved", () => {
  const coins = [info("bc1qreceiveaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "0/12", [{ txid: TXID("a"), value: 50_000, height: 899_000 }, { txid: TXID("b"), value: 20_000, height: 899_000 }])];
  const rx = (over: Record<string, unknown> = {}) => ({
    lock: { role: "receive", id: "r1", network: "mainnet", walletId: "w1", address: "bc1qx", directory: "", uri: "", mailboxHash: "", state: "sign", reservedOutpoint: `${TXID("a")}:0`, createdAt: 1, expiresAt: 2, updatedAt: 1, ...over },
    screen: "sign",
  });
  afterEach(() => { pj.receives = []; pj.stop.mockClear(); pj.confirm.mockReset().mockResolvedValue(true); });
  const row = (amount: string) => screen.getAllByTestId("utxo-row").find(r => r.textContent!.includes(amount))!;

  it("shows \"In Payjoin\" on the reserved coin; Stop asks first, then stops the session", async () => {
    pj.receives = [rx()];
    render(<WalletUtxoList addressInfos={coins} onScan={() => {}} />);
    expect(within(row("50,000")).getByTestId("utxo-in-payjoin").textContent).toContain("In Payjoin");
    expect(within(row("20,000")).queryByTestId("utxo-in-payjoin")).toBeNull();
    pj.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByTestId("utxo-payjoin-stop"));
    await waitFor(() => expect(pj.confirm).toHaveBeenCalledTimes(1));
    expect(pj.confirm.mock.calls[0]![0]).toBe("Stop this Payjoin? The sender's normal payment is broadcast now and this coin is free again.");
    expect(pj.stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("utxo-payjoin-stop"));
    await waitFor(() => expect(pj.stop).toHaveBeenCalledWith("r1"));
  });

  it("manual coin control may still tick the reserved coin: the checkbox stays enabled and the warning shows once ticked", () => {
    pj.receives = [rx()];
    function Harness() {
      const control = useCoinControl(null, buildCoinInputs(coins));
      return <WalletUtxoList addressInfos={coins} onScan={() => {}} control={control} />;
    }
    render(<Harness />);
    const box = within(row("50,000")).getByRole("checkbox") as HTMLInputElement;
    expect(box.disabled).toBe(false);
    expect(screen.queryByTestId("utxo-payjoin-spend-warning")).toBeNull();
    fireEvent.click(box);
    expect((within(row("50,000")).getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    expect(within(row("50,000")).getByTestId("utxo-payjoin-spend-warning").textContent).toBe("Spending this coin ends the Payjoin. The sender's normal payment can still arrive.");
  });

  it("no chip once the coin is released (an outcome, or Stop after the Original went out)", () => {
    pj.receives = [rx({ state: "received-plain" }), rx({ id: "r2", state: "fallback", sent: "original", endKind: "stopped", reservedOutpoint: `${TXID("b")}:0` })];
    render(<WalletUtxoList addressInfos={coins} onScan={() => {}} />);
    expect(screen.queryByTestId("utxo-in-payjoin")).toBeNull();
  });
});
