// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { useEffect } from "react";
import { render, screen, cleanup, fireEvent, within, waitFor, act, renderHook } from "@testing-library/react";
import { HDKey } from "@scure/bip32";
import * as btc from "@scure/btc-signer";
import type { CoinSelectionInput } from "@/lib/analysis/coin-selection";
import type { PayjoinSessionsValue } from "@/hooks/usePayjoinSessions";
import type { PayjoinLock } from "@/lib/payjoin/store";
import type { ParsedUri } from "@/lib/payjoin/types";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { PayjoinEngine } from "@/lib/payjoin/engine";
import { createFakeEngine } from "@/lib/payjoin/__tests__/fake-engine";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
vi.mock("@/lib/api/mempool", () => ({ createMempoolClient: () => ({ getAddress: vi.fn() }) }));
vi.mock("@/context/NetworkContext", () => ({
  useNetwork: () => ({ network: "testnet4", config: { mempoolBaseUrl: "https://mempool.space/testnet4/api" }, apiReady: true }),
}));

const h = vi.hoisted(() => ({
  engine: null as PayjoinEngine | null,
  loads: 0,
  mailboxUsed: (async () => false) as (hash: string) => Promise<boolean>,
  sessions: [] as { lock: PayjoinLock; screen: string }[],
  receives: [] as { lock: Record<string, unknown>; screen: string }[],
  qrText: "",
  /** Size limit, lowered in the oversize test */
  limit: 5200,
}));
vi.mock("@/lib/payjoin/engine", () => ({
  loadPayjoinEngine: async () => { h.loads++; return h.engine!; },
}));
vi.mock("@/lib/payjoin/store", () => {
  class StoreUnavailable extends Error {}
  return { StoreUnavailable, payjoinStore: () => ({ isMailboxUsed: (x: string) => h.mailboxUsed(x) }) };
});
vi.mock("@/lib/payjoin/psbt", async (orig) => {
  const m = await orig<typeof import("@/lib/payjoin/psbt")>();
  return { ...m, get PJ_MAX_ORIGINAL_BYTES() { return h.limit; } };
});
vi.mock("@/hooks/usePayjoinSessions", async (orig) => ({
  ...(await orig<typeof import("@/hooks/usePayjoinSessions")>()),
  usePayjoinSessions: (): Partial<PayjoinSessionsValue> => ({
    sessions: h.sessions as PayjoinSessionsValue["sessions"], receives: h.receives as unknown as PayjoinSessionsValue["receives"], openCount: h.sessions.length, status: "ok",
  }),
}));
vi.mock("../CreateTxDialog", () => ({ CreateTxDialog: () => <div data-testid="create-tx-dialog" /> }));
vi.mock("@/components/QrScanner", () => ({
  QrScanner: ({ onResult, onClose }: { onResult: (t: string) => void; onClose: () => void }) => (
    <button type="button" onClick={() => { onResult(h.qrText); onClose(); }}>fake-scan</button>
  ),
}));

import { CoinSelector } from "../CoinSelector";
import { useCoinControl, type CoinControl } from "../useCoinControl";
import { setSigner, getSigner } from "@/lib/payjoin/signer";
import { walletId, walletKey } from "@/lib/wallet/psbt-builder";

// Test-only key: a watch-only testnet wallet
const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(5));
const ACCOUNT = MASTER.derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: ACCOUNT.publicKey!, chainCode: ACCOUNT.chainCode!, depth: 3, index: ACCOUNT.index, parentFingerprint: ACCOUNT.parentFingerprint }).publicExtendedKey;
const addr = (i: number) => btc.p2wpkh(ACCOUNT.deriveChild(0).deriveChild(i).publicKey!, btc.TEST_NETWORK).address!;
const WID = walletId(walletKey(TPUB, "p2wpkh"));

const RECIPIENT = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const PJ = "HTTPS://PAYJO.IN/TXJCGKTKXLUUZ%23RK1Q0DJS3VVDXWQQTLQ8022QGXSX7ML9PHZ6EDSF6AKEWQG758JPS2EVQ-OH1QYPM5JXYNS754Y4R45QWE336QFX6ZR8DQGVQCULVZTV20TFVEYDMFQC-EX1C4UC6ES";
const URI = `bitcoin:${RECIPIENT}?amount=0.0005&label=Shop&pj=${PJ}`;

const coin = (value: number, n: number, address = addr(n)): CoinSelectionInput => ({
  utxo: { txid: n.toString(16).padStart(64, "a"), vout: 0, value, status: { confirmed: true } },
  address,
});
const UTXOS = [coin(200_000, 1), coin(30_000, 2), coin(30_000, 3)];
const op = (c: CoinSelectionInput) => `${c.utxo.txid}:${c.utxo.vout}`;

const parsed = (pj: Partial<NonNullable<ParsedUri["pj"]>> | null = {}): ParsedUri => ({
  address: RECIPIENT, amountSat: 50_000, label: "Shop", message: null,
  pj: pj && { version: "v2", expiresAt: Math.floor(Date.now() / 1000) + 3600, mailboxIdHash: "ab".repeat(32), outputSubstitution: false, ...pj },
});

const lock = (over: Partial<PayjoinLock>): { lock: PayjoinLock; screen: string } => ({
  lock: {
    id: "s1", network: "testnet4", outpoints: [], recipient: { address: "tb1qother", amount: 1 }, mailboxHash: "cd", originalTx: "", originalTxid: "",
    state: "waiting", createdAt: 1, expiresAt: 2, updatedAt: 1, ...over,
  },
  screen: "waiting",
});

const control: { current: CoinControl | null } = { current: null };
function Harness({ scriptType = "p2wpkh", onPayjoin, onOpenSession }: { scriptType?: ScriptType; onPayjoin: () => void; onOpenSession: (id: string) => void }) {
  const c = useCoinControl(TPUB, UTXOS);
  useEffect(() => { control.current = c; });
  return <CoinSelector utxos={UTXOS} control={c} history={[]} spend={{ query: TPUB, scriptType, onSigned: () => {} }} onPayjoin={onPayjoin} onOpenSession={onOpenSession} />;
}

function setup(scriptType?: ScriptType) {
  const onPayjoin = vi.fn(), onOpenSession = vi.fn();
  const r = render(<Harness scriptType={scriptType} onPayjoin={onPayjoin} onOpenSession={onOpenSession} />);
  return {
    onPayjoin, onOpenSession, field: screen.getByLabelText(/Recipient address/) as HTMLInputElement,
    rerender: () => r.rerender(<Harness scriptType={scriptType} onPayjoin={onPayjoin} onOpenSession={onOpenSession} />),
  };
}

/** A URI is pasted (parsed at once); a plain address goes through change, as typing or a default paste does. */
const paste = (field: HTMLInputElement, text: string) => /^bitcoin:/i.test(text)
  ? fireEvent.paste(field, { clipboardData: { getData: () => text } })
  : fireEvent.change(field, { target: { value: text } });
const type = (field: HTMLInputElement, text: string) => fireEvent.change(field, { target: { value: text } });
function suggest(fee = "2") {
  fireEvent.change(screen.getByLabelText("Fee (sat/vB)"), { target: { value: fee } });
  fireEvent.click(screen.getByRole("button", { name: "Suggest selection" }));
}
const banner = () => screen.findByText("This recipient accepts Payjoin.");

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", `/#xpub=${TPUB}`);
  h.engine = createFakeEngine({ parseUri: async () => parsed() });
  h.loads = 0;
  h.mailboxUsed = async () => false;
  h.sessions = [];
  h.receives = [];
  h.limit = 5200;
  setSigner(WID, "ledger");
});
afterEach(cleanup);

describe("Payjoin entry", () => {
  it("a pasted URI fills address, amount and label, then shows the banner; the engine loads only then", async () => {
    const { field } = setup();
    paste(field, RECIPIENT);
    expect(h.loads).toBe(0);
    paste(field, URI);
    expect(field.value).toBe(RECIPIENT);
    expect((screen.getByLabelText("Amount (sats)") as HTMLInputElement).value).toBe("50000");
    expect(screen.getByText("Label: Shop")).toBeTruthy();
    expect(await banner()).toBeTruthy();
    expect(screen.getByTestId("pj-experimental").textContent).toBe("Experimental");
    expect(h.loads).toBe(1);
  });

  it("an uppercase QR code works, and a plain address QR fills the field", async () => {
    const { field } = setup();
    h.qrText = `BITCOIN:${RECIPIENT.toUpperCase()}?AMOUNT=0.0005&PJ=${PJ}`;
    fireEvent.click(screen.getByTestId("scan-qr"));
    fireEvent.click(await screen.findByText("fake-scan"));
    expect(field.value).toBe(RECIPIENT);
    expect(await banner()).toBeTruthy();
    expect(screen.queryByTestId("open-file")).toBeNull();

    h.qrText = addr(9).toUpperCase();
    fireEvent.click(screen.getByTestId("scan-qr"));
    fireEvent.click(await screen.findByText("fake-scan"));
    expect(field.value).toBe(addr(9));
    expect(screen.queryByText("This recipient accepts Payjoin.")).toBeNull();
  });

  it("a scanned plain BIP21 URI fills the address and the amount, with no Payjoin banner", async () => {
    const { field } = setup();
    h.qrText = `bitcoin:${addr(9)}?amount=0.0007`;
    fireEvent.click(screen.getByTestId("scan-qr"));
    fireEvent.click(await screen.findByText("fake-scan"));
    expect(field.value).toBe(addr(9));
    expect((screen.getByLabelText("Amount (sats)") as HTMLInputElement).value).toBe("70000");
    expect(screen.queryByText("This recipient accepts Payjoin.")).toBeNull();
  });

  it.each([
    ["v1-only", () => { h.engine = createFakeEngine({ parseUri: async () => parsed({ version: "v1", expiresAt: null, mailboxIdHash: null }) }); }, "p2wpkh", "This Payjoin version is not supported; you can pay normally."],
    ["expired", () => { h.engine = createFakeEngine({ parseUri: async () => parsed({ expiresAt: Math.floor(Date.now() / 1000) - 10 }) }); }, "p2wpkh", "This Payjoin request has expired; you can pay normally."],
    ["P2PKH wallet", () => {}, "p2pkh", "Legacy (P2PKH) wallets cannot pay with Payjoin; you can pay normally."],
    ["Trezor", () => setSigner(WID, "trezor"), "p2wpkh", "This device cannot sign Payjoin transactions."],
  ] as const)("%s shows its reason and stays normal", async (_, arrange, scriptType, reason) => {
    arrange();
    if (scriptType === "p2pkh") setSigner(walletId(walletKey(TPUB, "p2pkh")), "ledger");
    const { field, onPayjoin } = setup(scriptType);
    paste(field, URI);
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(screen.queryByText("This recipient accepts Payjoin.")).toBeNull();
    suggest();
    const create = screen.getAllByTestId("plan-create-tx")[0]!;
    expect(create.textContent).toBe("Create transaction");
    expect(onPayjoin).not.toHaveBeenCalled();
  });

  it("a used payment request is refused at entry, and an unreadable store refuses Payjoin", async () => {
    h.mailboxUsed = async () => true;
    const { field } = setup();
    paste(field, URI);
    expect(await screen.findByText("This payment request was already used. Ask the recipient for a new one.")).toBeTruthy();
    cleanup();

    const { StoreUnavailable } = await import("@/lib/payjoin/store");
    h.mailboxUsed = async () => { throw new StoreUnavailable("locked"); };
    const s = setup();
    paste(s.field, URI);
    expect(await screen.findByText("Payjoin payments cannot be saved on this device right now; you can pay normally.")).toBeTruthy();
    expect(screen.queryByText("This recipient accepts Payjoin.")).toBeNull();
  });

  it("a used request blocks Create; Pay this address anyway opens the normal payment only after the confirm", async () => {
    h.mailboxUsed = async () => true;
    const { field } = setup();
    paste(field, URI);
    await screen.findAllByText("This payment request was already used. Ask the recipient for a new one.");
    suggest();
    const create = screen.getAllByTestId("plan-create-tx")[0] as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const anyway = screen.getAllByRole("button", { name: "Pay this address anyway" })[0]!;
    fireEvent.click(anyway);
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("You may have paid this request already. Pay again?"));
    expect(screen.queryByTestId("create-tx-dialog")).toBeNull();
    confirm.mockReturnValue(true);
    fireEvent.click(anyway);
    expect(await screen.findByTestId("create-tx-dialog")).toBeTruthy();
    confirm.mockRestore();
  });

  it("asks which device signs once per wallet, and the answer is editable from the banner", async () => {
    localStorage.clear();
    const { field } = setup();
    paste(field, URI);
    const q = await screen.findByRole("group", { name: "Which device signs for this wallet?" });
    fireEvent.click(within(q).getByRole("button", { name: "Coldcard" }));
    expect(getSigner(WID)).toBe("coldcard");
    expect(await banner()).toBeTruthy();
    cleanup();

    const s = setup();
    paste(s.field, URI);
    expect(await banner()).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Which device signs for this wallet?" })).toBeNull();
    expect(screen.getByText("Signs with Coldcard.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change device" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Which device signs for this wallet?" })).getByRole("button", { name: "Trezor" }));
    expect(await screen.findByText("This device cannot sign Payjoin transactions.")).toBeTruthy();
    // Still editable from the reason line
    expect(screen.getByRole("button", { name: "Change device" })).toBeTruthy();
  });

  it("an unverified device is allowed with a note", async () => {
    setSigner(WID, "passport");
    const { field } = setup();
    paste(field, URI);
    expect(await banner()).toBeTruthy();
    expect(screen.getByText(/Payjoin has not been tested with this device yet/)).toBeTruthy();
  });

  it("an edited fixed amount shows what the request asks for", async () => {
    const { field } = setup();
    paste(field, URI);
    expect(screen.queryByTestId("request-amount")).toBeNull();
    fireEvent.change(screen.getByLabelText("Amount (sats)"), { target: { value: "40000" } });
    expect(screen.getByTestId("request-amount").textContent).toBe("The request asks for 50,000 sats.");
  });

  it("Payjoin mode: plans get fit chips and the create button hands plan and request over; Pay normally instead keeps address and amount", async () => {
    const { field, onPayjoin } = setup();
    paste(field, URI);
    await banner();
    suggest();
    const first = screen.getAllByTestId(/^coin-plan-/)[0]!;
    expect(within(first).getByTestId("payjoin-fit").textContent).toContain("Same address type as the recipient");
    const create = within(first).getByTestId("plan-create-tx");
    expect(create.textContent).toBe("Pay with Payjoin");
    fireEvent.click(create);
    expect(onPayjoin).toHaveBeenCalledWith(expect.objectContaining({ paymentAmount: 50_000 }), expect.objectContaining({ address: RECIPIENT, uri: URI, amountSat: 50_000 }), 2);

    fireEvent.click(screen.getByRole("button", { name: "Pay normally instead" }));
    expect(screen.queryByText("This recipient accepts Payjoin.")).toBeNull();
    expect(field.value).toBe(RECIPIENT);
    expect((screen.getByLabelText("Amount (sats)") as HTMLInputElement).value).toBe("50000");
    expect(screen.queryByTestId("payjoin-fit")).toBeNull();
    expect(screen.getAllByTestId("plan-create-tx")[0]!.textContent).toBe("Create transaction");
  });

  it("hides plans over the size limit in Payjoin mode", async () => {
    h.limit = 400; // one P2WPKH input fits, two do not
    const { field } = setup();
    paste(field, `bitcoin:${RECIPIENT}?amount=0.0005&pj=${PJ}`);
    fireEvent.change(screen.getByLabelText("Amount (sats)"), { target: { value: "50000" } });
    await banner();
    suggest();
    const counts = screen.getAllByTestId("plan-coins").map(l => within(l).getAllByRole("listitem").length);
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.every(n => n === 1)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Pay normally instead" }));
    await waitFor(() => expect(screen.getAllByTestId("plan-coins").some(l => within(l).getAllByRole("listitem").length > 1)).toBe(true));
  });

  it("the URI never reaches location.hash", async () => {
    const { field } = setup();
    paste(field, URI);
    await banner();
    await waitFor(() => expect(window.location.hash).toContain(`to=${RECIPIENT}`));
    const hash = decodeURIComponent(window.location.hash).toLowerCase();
    for (const bit of ["pj=", "bitcoin:", "payjo.in", "rk1q", "amount=", "label="]) expect(hash).not.toContain(bit);
  });
});

describe("Payjoin sessions and this wallet", () => {
  it("an open session to the same address blocks the payment with Open it", async () => {
    h.sessions = [lock({ id: "s9", recipient: { address: RECIPIENT, amount: 50_000 } })];
    const { field, onOpenSession } = setup();
    paste(field, URI);
    const line = screen.getByText("A Payjoin payment to this address is in progress.").closest("p")!;
    fireEvent.click(within(line).getByRole("button", { name: "Open it" }));
    expect(onOpenSession).toHaveBeenCalledWith("s9");
    suggest();
    for (const b of screen.getAllByTestId("plan-create-tx")) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(h.loads).toBe(0);
  });

  it("shows the resume banner for the matching wallet only", () => {
    h.sessions = [lock({ id: "other", outpoints: ["f".repeat(64) + ":0"] })];
    setup();
    expect(screen.queryByText("A Payjoin payment from this wallet is in progress")).toBeNull();
    cleanup();

    h.sessions = [lock({ id: "mine", outpoints: [op(UTXOS[1]!)] })];
    const { onOpenSession } = setup();
    const b = screen.getByTestId("payjoin-resume");
    expect(b.textContent).toContain("A Payjoin payment from this wallet is in progress");
    fireEvent.click(within(b).getByRole("button", { name: "Open it" }));
    expect(onOpenSession).toHaveBeenCalledWith("mine");
  });

  it("coins locked by an open session are absent from the plans", () => {
    h.sessions = [lock({ outpoints: [op(UTXOS[0]!)] })];
    const { field } = setup();
    paste(field, RECIPIENT);
    fireEvent.change(screen.getByLabelText("Amount (sats)"), { target: { value: "20000" } });
    suggest();
    const shown = screen.getAllByTestId("plan-coins").flatMap(l => within(l).getAllByRole("listitem").map(li => li.textContent ?? ""));
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.some(s => s.includes(UTXOS[0]!.utxo.txid.slice(0, 8)) && s.includes("200,000"))).toBe(false);
  });

  it("a coin a Payjoin receive reserved is absent from the plans, yet manual coin control may tick it", () => {
    h.receives = [{ lock: { role: "receive", state: "sign", reservedOutpoint: op(UTXOS[0]!) }, screen: "sign" }];
    const { field } = setup();
    paste(field, RECIPIENT);
    fireEvent.change(screen.getByLabelText("Amount (sats)"), { target: { value: "20000" } });
    suggest();
    const shown = screen.getAllByTestId("plan-coins").flatMap(l => within(l).getAllByRole("listitem").map(li => li.textContent ?? ""));
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.some(s => s.includes(UTXOS[0]!.utxo.txid.slice(0, 8)) && s.includes("200,000"))).toBe(false);
    cleanup();
    const { result } = renderHook(() => useCoinControl(TPUB, UTXOS));
    act(() => result.current.toggle(op(UTXOS[0]!), true));
    expect([...result.current.selected]).toEqual([op(UTXOS[0]!)]);
  });

  it("a locked coin cannot be ticked in manual coin control", () => {
    h.sessions = [lock({ outpoints: [op(UTXOS[0]!)] })];
    const { result } = renderHook(() => useCoinControl(TPUB, UTXOS));
    act(() => result.current.toggle(op(UTXOS[0]!), true));
    expect(result.current.selected.size).toBe(0);
    act(() => result.current.toggle(op(UTXOS[1]!), true));
    expect([...result.current.selected]).toEqual([op(UTXOS[1]!)]);
  });

  it("the lock is keyed by outpoint: the same coins scanned as another wallet key (other backend, descriptor form) stay locked", () => {
    h.sessions = [lock({ outpoints: [op(UTXOS[0]!)] })];
    const { result } = renderHook(() => useCoinControl(`wpkh(${TPUB}/<0;1>/*)`, UTXOS));
    act(() => result.current.toggle(op(UTXOS[0]!), true));
    expect(result.current.selected.size).toBe(0);
  });
});

describe("Payjoin entry: review fixes", () => {
  it("keeps keyboard focus on the control that answers each banner change", async () => {
    const { field } = setup();
    paste(field, URI);
    await banner();
    fireEvent.click(screen.getByRole("button", { name: "Change device" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Ledger" }));
    expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Jade" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Change device" }));
    fireEvent.click(screen.getByRole("button", { name: "Pay normally instead" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Use Payjoin" }));
    fireEvent.click(screen.getByRole("button", { name: "Use Payjoin" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Pay normally instead" }));
  });

  it("the first-time question offers Pay normally instead, and focus follows each answer", async () => {
    localStorage.clear();
    const { field } = setup();
    paste(field, URI);
    const q = await screen.findByRole("group", { name: "Which device signs for this wallet?" });
    fireEvent.click(within(q).getByRole("button", { name: "Pay normally instead" }));
    expect(screen.getByText("Paying normally, without Payjoin.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Use Payjoin" }));
    fireEvent.click(screen.getByRole("button", { name: "Use Payjoin" }));
    // Back to the question: focus on its Pay normally instead
    expect(document.activeElement?.textContent).toBe("Pay normally instead");
    fireEvent.click(screen.getByRole("button", { name: "Ledger" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Change device" }));
  });

  it("one always-mounted polite live region holds every banner state", async () => {
    const { field } = setup();
    const live = screen.getByTestId("payjoin-live");
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toBe("");
    paste(field, URI);
    await banner();
    expect(screen.getByTestId("payjoin-live")).toBe(live);
    expect(live.textContent).toContain("This recipient accepts Payjoin.");
    fireEvent.click(screen.getByRole("button", { name: "Pay normally instead" }));
    expect(screen.getByTestId("payjoin-live")).toBe(live);
    expect(within(live).queryAllByRole("status")).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Amount (sats)"), { target: { value: "1" } });
    const region = [...document.querySelectorAll('[aria-live="polite"]')].find(e => e.textContent === "The request asks for 50,000 sats.");
    expect(region).toBeTruthy();
  });

  it("runs the used-mailbox check again when the open sessions change", async () => {
    const s = setup();
    paste(s.field, URI);
    await banner();
    h.mailboxUsed = async () => true;
    h.sessions = [lock({ id: "elsewhere", mailboxHash: "ab".repeat(32) })];
    s.rerender();
    expect(await screen.findByText("This payment request was already used. Ask the recipient for a new one.")).toBeTruthy();
  });

  it("a hand-typed URI is kept as typed, without an error, until blur", async () => {
    const { field } = setup();
    type(field, "bitcoin:tb1q");
    expect(field.value).toBe("bitcoin:tb1q");
    expect(screen.queryByText("This payment request cannot be read.")).toBeNull();
    expect(field.getAttribute("aria-invalid")).toBe("false");
    fireEvent.blur(field);
    expect(screen.getByText("This payment request cannot be read.")).toBeTruthy();

    type(field, URI);
    expect(field.value).toBe(URI);
    expect(screen.queryByText("This payment request cannot be read.")).toBeNull();
    fireEvent.blur(field);
    expect(field.value).toBe(RECIPIENT);
    expect((screen.getByLabelText("Amount (sats)") as HTMLInputElement).value).toBe("50000");
    expect(await banner()).toBeTruthy();
  });

  it("submitting a typed URI parses it first and plans for its address and amount", async () => {
    const { field } = setup();
    type(field, URI);
    suggest();
    expect(field.value).toBe(RECIPIENT);
    expect(screen.getAllByTestId(/^coin-plan-/).length).toBeGreaterThan(0);
    await banner();
    expect(screen.getAllByTestId("plan-create-tx")[0]!.textContent).toBe("Pay with Payjoin");
  });

  it("blocks create while the Payjoin check runs and while the signer question is open", async () => {
    let finish: ((p: ParsedUri) => void) | null = null;
    h.engine = createFakeEngine({ parseUri: () => new Promise(r => { finish = r; }) });
    const { field } = setup();
    paste(field, URI);
    suggest();
    const create = screen.getAllByTestId("plan-create-tx")[0] as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getAllByText("Checking the Payjoin request first.").length).toBeGreaterThan(0);
    localStorage.clear();
    await waitFor(() => expect(finish).not.toBeNull());
    await act(async () => finish!(parsed()));
    await screen.findByRole("group", { name: "Which device signs for this wallet?" });
    expect((screen.getAllByTestId("plan-create-tx")[0] as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText("Choose the device that signs for this wallet above, or pay normally.").length).toBeGreaterThan(0);
  });

  it("keeps an oversize manual selection visible in Payjoin mode, marked too large, without a Payjoin button", async () => {
    h.limit = 400;
    Element.prototype.scrollIntoView = vi.fn();
    const { field } = setup();
    paste(field, URI);
    await banner();
    act(() => {
      control.current!.toggle(op(UTXOS[1]!), true);
      control.current!.toggle(op(UTXOS[2]!), true);
    });
    fireEvent.change(screen.getByLabelText("Fee (sat/vB)"), { target: { value: "2" } });
    act(() => control.current!.compare());
    const mine = await screen.findByTestId("coin-plan-manual");
    expect(within(mine).getByTestId("payjoin-too-large")).toBeTruthy();
    expect(within(mine).queryByTestId("plan-create-tx")).toBeNull();
    // The summary counts the suggestions shown, not the advisor's full list
    const shown = screen.getAllByTestId(/^coin-plan-(?!manual)/).length;
    expect(screen.getByText(new RegExp(`^Options found: ${shown}\\.`))).toBeTruthy();
  });
});
