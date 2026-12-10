// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, act, waitFor } from "@testing-library/react";
import * as btc from "@scure/btc-signer";
import { HDKey } from "@scure/bip32";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { toBase64 } from "@/lib/wallet/psbt-builder";
import type { FallbackWhy, ReceiveLock, ReceiveRecord } from "@/lib/payjoin/store";
import type { ReceiveView } from "@/hooks/usePayjoinSessions";
import { receiveScreenOf } from "@/lib/payjoin/receive/machine";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "signet" }) }));
/** The sessions provider: receives as a tiny external store, actions recorded in order */
const pj = vi.hoisted(() => ({
  receives: [] as ReceiveView[],
  listeners: new Set<() => void>(),
  calls: [] as string[],
  record: null as ReceiveRecord | null,
  /** Set by a test: the record read waits for it */
  slow: null as Promise<ReceiveRecord | null> | null,
  stop: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/hooks/usePayjoinSessions", async (orig) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (l: () => void) => { pj.listeners.add(l); return () => { pj.listeners.delete(l); }; };
  const receiveRecord = async (id: string) => { pj.calls.push(`record:${id}`); return pj.slow ? pj.slow : pj.record; };
  const markReceiveSeen = async (id: string) => { pj.calls.push(`seen:${id}`); };
  return {
    ...(await orig<typeof import("@/hooks/usePayjoinSessions")>()),
    usePayjoinSessions: () => ({ receives: useSyncExternalStore(subscribe, () => pj.receives), receiveRecord, markReceiveSeen, stopReceive: pj.stop }),
  };
});

import { ReceiveBanners, ReceiveOutcome, receivedSummary } from "../payjoin/receive/ReceiveOutcome";
import { registerReceiveWallet } from "@/hooks/usePayjoinSessions";

const NET = btc.TEST_NETWORK;
const M = HDKey.fromMasterSeed(new Uint8Array(32).fill(5));
const p2 = (path: string) => btc.p2wpkh(M.derive(path).publicKey!, NET);
const SESSION = p2("m/84'/1'/0'/0/4"), COIN_ADDR = p2("m/84'/1'/0'/0/1"), SENDER = p2("m/84'/1'/9'/0/0"), CHANGE = p2("m/84'/1'/9'/1/0");
const PAYMENT = 80_000, COIN = 30_000, SHARE = 150, T0 = 1_700_000_000_000;
const COIN_OP = `${"c".repeat(64)}:1`, PAID_BY = "e".repeat(64);
const RAW = { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true } as const;

/** The sender's Original (paying the session address) and the engine's proposal with the own coin first. */
function txs() {
  const orig = new btc.Transaction({ version: 2, ...RAW });
  orig.addOutput({ script: SESSION.script, amount: BigInt(PAYMENT) });
  orig.addOutput({ script: CHANGE.script, amount: 20_000n });
  orig.addInput({ txid: "a".repeat(64), index: 0, finalScriptWitness: [new Uint8Array(72), new Uint8Array(33)] });
  const prop = new btc.Transaction({ version: 2, ...RAW });
  prop.addInput({ txid: "c".repeat(64), index: 1, witnessUtxo: { script: COIN_ADDR.script, amount: BigInt(COIN) } });
  prop.addInput({ txid: "a".repeat(64), index: 0, witnessUtxo: { script: SENDER.script, amount: 101_000n } });
  prop.addOutput({ script: SESSION.script, amount: BigInt(PAYMENT + COIN - SHARE) });
  prop.addOutput({ script: CHANGE.script, amount: 20_000n });
  return { originalTx: bytesToHex(orig.toBytes(true, true)), toSign: toBase64(prop.toPSBT(0)) };
}

const lock = (over: Partial<ReceiveLock> = {}): ReceiveLock => ({
  role: "receive", id: "r1", network: "signet", walletId: "w1", address: SESSION.address!, directory: "https://pj.example",
  uri: `bitcoin:${SESSION.address}?pj=https://pj.example/M1`, mailboxHash: "ab".repeat(32), state: "open",
  createdAt: T0, expiresAt: T0 + 86_400_000, updatedAt: T0, ...over,
});
const view = (l: ReceiveLock): ReceiveView => ({ lock: l, screen: receiveScreenOf(l) });
const setReceives = (r: ReceiveView[]) => act(() => { pj.receives = r; for (const l of pj.listeners) l(); });

beforeEach(() => {
  pj.calls.length = 0;
  pj.record = null;
  pj.stop.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); pj.receives = []; vi.useRealTimers(); });

describe("ReceiveOutcome", () => {
  const { originalTx, toSign } = txs();
  const paidPj = lock({ state: "received-payjoin", originalTx, reservedOutpoint: COIN_OP, paidBy: PAID_BY, sent: undefined });

  it("received with Payjoin: amounts, coin that joined, fee share, and \"See it as others see it\" opening the Payjoin view with the claim", async () => {
    pj.record = { lock: paidPj, progress: { id: "r1", events: [], engineVersion: "1", toSign } };
    pj.receives = [view(paidPj)];
    render(<ReceiveOutcome id="r1" />);
    expect(screen.getByText("Received with Payjoin.")).toBeTruthy();
    const amounts = await screen.findByTestId("pj-receive-outcome-amounts");
    expect(amounts.textContent).toContain("80,000 sats");
    expect(amounts.textContent).toContain("30,000 sats");
    expect(amounts.textContent).toContain(`${SHARE} sats`);
    // Own coin first and the session output are the receiver's ("r"); the sender's input and change are "s"
    expect(screen.getByTestId("pj-receive-view").getAttribute("href")).toBe(`/#tx=${PAID_BY}&pj=1:rs:rs`);
    expect(screen.getByText("See it as others see it")).toBeTruthy();
    // The amounts are read before the record is marked seen (which removes it)
    await waitFor(() => expect(pj.calls).toEqual(["record:r1", "seen:r1"]));
  });

  it("without the record (already removed) or on another network: the outcome line, no amounts and no link", async () => {
    pj.receives = [view(paidPj)];
    render(<ReceiveOutcome id="r1" />);
    await waitFor(() => expect(pj.calls).toEqual(["record:r1", "seen:r1"]));
    expect(screen.getByText("Received with Payjoin.")).toBeTruthy();
    expect(screen.queryByTestId("pj-receive-outcome-amounts")).toBeNull();
    expect(screen.queryByTestId("pj-receive-view")).toBeNull();
    cleanup();
    const mainnet = { ...paidPj, network: "mainnet" as const };
    pj.record = { lock: mainnet, progress: { id: "r1", events: [], engineVersion: "1", toSign } };
    pj.receives = [view(mainnet)];
    render(<ReceiveOutcome id="r1" />);
    await screen.findByTestId("pj-receive-outcome-amounts");
    expect(screen.queryByTestId("pj-receive-view")).toBeNull();
  });

  it.each([
    ["the sender ignored pj", {}, "The sender sent a normal payment, without Payjoin."],
    ["the sender broadcast the Original", { originalTx }, "The sender broadcast their normal payment."],
    ["Stop", { fallbackWhy: "stopped", endKind: "stopped" }, "Payjoin was stopped, so the sender's normal payment was broadcast."],
    ["the sign screen refused the proposal (not the user's Stop)", { fallbackWhy: "refused", endKind: "stopped" }, "The Payjoin did not match the payment that was checked, so it was not signed and the sender's normal payment was broadcast."],
    ["no coin could join", { fallbackWhy: "no-coin", reservedOutpoint: undefined }, "No coin can join right now (it needs a confirmed coin that is not frozen). The payment was received without Payjoin."],
    ["the coin was spent elsewhere", { fallbackWhy: "coin-spent", reservedOutpoint: undefined }, "The coin that was to join was spent elsewhere, so the sender's normal payment was broadcast."],
    ["the wallet refresh failed", { fallbackWhy: "refresh-failed", reservedOutpoint: undefined }, "This wallet's coins could not be refreshed in time, so the sender's normal payment was broadcast."],
    ["another address type", { fallbackWhy: "script-type", reservedOutpoint: undefined }, "The sender pays from a different address type than this wallet uses, so no coin joined and the sender's normal payment was broadcast."],
    ["the signature window passed", { fallbackWhy: "sign-window" }, "The signature window passed. The sender's normal payment was broadcast."],
    ["the proposal window passed", { fallbackWhy: "proposal-window", postedAt: T0 }, "The sender did not complete the Payjoin in time, so their normal payment was broadcast."],
    ["the post failed", { fallbackWhy: "post-failed" }, "The signed Payjoin could not be handed to the sender, so their normal payment was broadcast."],
    ["servers unreachable", { fallbackWhy: "unreachable" }, "Payjoin servers could not be reached, so the sender's normal payment was broadcast."],
    ["the request expired holding the Original", { fallbackWhy: "expired" }, "The request reached its 24 hours, so the sender's normal payment was broadcast."],
    ["a record older than the cause", {}, "The Payjoin could not be completed, so the sender's normal payment was broadcast."],
    // A cause written by a newer version (or a corrupt row) falls back to the generic line, never a crash
    ["a cause this version does not know", { fallbackWhy: "from-a-newer-version" as FallbackWhy }, "The Payjoin could not be completed, so the sender's normal payment was broadcast."],
    ["a cause named like an Object property", { fallbackWhy: "toString" as FallbackWhy }, "The Payjoin could not be completed, so the sender's normal payment was broadcast."],
  ] as const)("received without Payjoin says why in one line: %s", async (name, over, why) => {
    // The Original went out from here (sent) with a reserved coin, unless the case says otherwise
    const base = name.startsWith("the sender") ? {} : { originalTx, sent: "original" as const, reservedOutpoint: COIN_OP };
    const l = lock({ state: "received-plain", paidBy: PAID_BY, ...base, ...over });
    pj.receives = [view(l)];
    render(<ReceiveOutcome id="r1" />);
    expect(screen.getByText("Received without Payjoin.")).toBeTruthy();
    const line = screen.getByTestId("pj-receive-why").textContent!;
    expect(line).toContain(why);
    // A coin still reserved is free again
    expect(line.includes("Your coin that would have joined is free again.")).toBe(l.reservedOutpoint !== undefined);
    await waitFor(() => expect(pj.calls).toContain("seen:r1"));
  });

  it("unmounted before the record was read: not marked seen (it was never shown)", async () => {
    let resolve: (r: ReceiveRecord | null) => void = () => {};
    pj.record = null;
    pj.receives = [view(paidPj)];
    const slow = new Promise<ReceiveRecord | null>((r) => { resolve = r; });
    pj.slow = slow;
    const { unmount } = render(<ReceiveOutcome id="r1" />);
    unmount();
    resolve(null);
    await new Promise((r) => setTimeout(r, 10));
    expect(pj.calls).toEqual(["record:r1"]);
    pj.slow = null;
  });

  it("ended and expired: nothing received, the address still accepts payments", () => {
    pj.receives = [view(lock({ state: "ended", endKind: "check-failed", originalTx }))];
    render(<ReceiveOutcome id="r1" />);
    expect(screen.getByText("Payjoin request ended.")).toBeTruthy();
    expect(screen.getByTestId("pj-receive-why").textContent).toBe(
      "The sender's payment did not pass the checks, so it was not broadcast. Nothing was received. The address stays in this wallet and still accepts payments.",
    );
    cleanup();
    pj.receives = [view(lock({ state: "expired" }))];
    render(<ReceiveOutcome id="r1" />);
    expect(screen.getByText("Payjoin request expired.")).toBeTruthy();
    expect(screen.getByTestId("pj-receive-why").textContent).toContain("still accepts payments");
  });

  it("while the session runs: its status line, nothing marked seen", async () => {
    pj.receives = [view(lock({ state: "confirming", originalTx, sent: "original", watching: PAID_BY }))];
    render(<ReceiveOutcome id="r1" />);
    expect(screen.getByTestId("pj-receive-status").textContent).toBe("Payment seen. Waiting for 1 confirmation.");
    await setReceives([view(lock({ state: "fallback", originalTx, sent: "original", endKind: "stopped" }))]);
    expect(screen.getByTestId("pj-receive-status").textContent).toBe("Broadcasting the sender's normal payment...");
    await new Promise((r) => setTimeout(r, 10));
    expect(pj.calls).toEqual([]);
  });

  it("Review Focus 2: checks waiting for a wallet that is not open say so; once it opens, the usual line", () => {
    const checking = view(lock({ state: "checking", originalTx, originalAt: T0, signDeadline: T0 + 900_000 }));
    pj.receives = [checking];
    render(<ReceiveOutcome id="r1" />);
    expect(screen.getByTestId("pj-receive-status").textContent).toBe("Payment arriving. Open this wallet so it can be checked.");
    let off = () => {};
    act(() => { off = registerReceiveWallet("w1", async () => null); });
    expect(screen.getByTestId("pj-receive-status").textContent).toBe("Payment arriving. Preparing the Payjoin...");
    act(() => off());
    cleanup();
    render(<ReceiveBanners walletId="w1" network="signet" onOpen={() => {}} />);
    expect(screen.getByTestId("pj-receive-banner").textContent).toContain("Open this wallet so it can be checked.");
  });

  it("receivedSummary reads amounts from the record alone; null when the record cannot tell", () => {
    expect(receivedSummary({ lock: paidPj, progress: { id: "r1", events: [], engineVersion: "1", toSign } }))
      .toEqual({ payment: PAYMENT, coin: COIN, feeShare: SHARE, claim: "1:rs:rs" });
    expect(receivedSummary({ lock: paidPj, progress: null })).toBeNull();
    expect(receivedSummary({ lock: { ...paidPj, reservedOutpoint: `${"d".repeat(64)}:0` }, progress: { id: "r1", events: [], engineVersion: "1", toSign } })).toBeNull();
    expect(receivedSummary({ lock: { ...paidPj, originalTx: "zz" }, progress: { id: "r1", events: [], engineVersion: "1", toSign } })).toBeNull();
  });
});

describe("ReceiveBanners", () => {
  it("one banner per session of this wallet: \"Receiving with Payjoin, 23 h left\", Open and Stop", () => {
    vi.useFakeTimers({ now: T0 + 3_600_000 });
    const onOpen = vi.fn();
    const mine = lock({ openedAt: T0, amount: 120_000 });
    pj.receives = [view(mine), view(lock({ id: "x", walletId: "w2" })), view(lock({ id: "y", network: "mainnet" }))];
    render(<ReceiveBanners walletId="w1" network="signet" onOpen={onOpen} />);
    const banners = screen.getAllByTestId("pj-receive-banner");
    expect(banners).toHaveLength(1);
    expect(banners[0]!.textContent).toContain("Receiving with Payjoin, 23 h left");
    expect(banners[0]!.textContent).toContain("120,000 sats");
    fireEvent.click(screen.getByTestId("pj-receive-banner-open"));
    expect(onOpen).toHaveBeenCalledWith(mine);
    fireEvent.click(screen.getByTestId("pj-receive-banner-stop"));
    expect(pj.stop).toHaveBeenCalledWith("r1");
  });

  it("past open it adds the status line (sign: the countdown; confirming: no Stop); an outcome shows its line and no Stop; one already shown is gone", () => {
    vi.useFakeTimers({ now: T0 });
    pj.receives = [view(lock({ openedAt: T0, state: "sign", originalTx: "00", signDeadline: T0 + 754_000 }))];
    render(<ReceiveBanners walletId="w1" network="signet" onOpen={() => {}} />);
    expect(screen.getByTestId("pj-receive-banner").textContent).toContain("Signature needed. Sign within 12:34");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByTestId("pj-receive-banner").textContent).toContain("Sign within 12:33");
    cleanup();
    // Confirming: the status line, and no Stop (it would only mark the session)
    pj.receives = [view(lock({ openedAt: T0, state: "confirming", originalTx: "00", sent: "original", watching: PAID_BY }))];
    render(<ReceiveBanners walletId="w1" network="signet" onOpen={() => {}} />);
    expect(screen.getByTestId("pj-receive-banner").textContent).toContain("Payment seen. Waiting for 1 confirmation.");
    expect(screen.queryByTestId("pj-receive-banner-stop")).toBeNull();
    cleanup();
    pj.receives = [view(lock({ state: "received-plain", paidBy: PAID_BY }))];
    render(<ReceiveBanners walletId="w1" network="signet" onOpen={() => {}} />);
    expect(screen.getByTestId("pj-receive-banner").textContent).toContain("Received without Payjoin.");
    expect(screen.queryByTestId("pj-receive-banner-stop")).toBeNull();
    cleanup();
    pj.receives = [view(lock({ state: "received-plain", paidBy: PAID_BY, seenAt: T0 }))];
    const { container } = render(<ReceiveBanners walletId="w1" network="signet" onOpen={() => {}} />);
    expect(container.textContent).toBe("");
  });
});
