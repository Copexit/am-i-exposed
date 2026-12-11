// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within, configure } from "@testing-library/react";
import * as btc from "@scure/btc-signer";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { HDKey } from "@scure/bip32";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { PaymentRequest } from "@/lib/payjoin/bip21";
import type { PjEvent } from "@/lib/payjoin/machine";
import type { SendOptions } from "@/lib/payjoin/types";
import { createFakeEngine } from "@/lib/payjoin/__tests__/fake-engine";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
const netEnv = vi.hoisted(() => ({ network: "signet" as string, switched: [] as string[] }));
vi.mock("@/context/NetworkContext", () => {
  const configFor = (n: string) => ({ mempoolBaseUrl: `https://mempool.space/${n}/api` });
  return { useNetwork: () => ({ network: netEnv.network, setNetwork: (n: string) => netEnv.switched.push(n), config: configFor(netEnv.network), configFor, apiReady: true }) };
});

// Test-only keys: the sender's signer and the recipient's wallet.
const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
const RMASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(5));
const FP = MASTER.fingerprint.toString(16).padStart(8, "0");
const ACCOUNT = MASTER.derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: ACCOUNT.publicKey!, chainCode: ACCOUNT.chainCode!, depth: 3, index: ACCOUNT.index, parentFingerprint: ACCOUNT.parentFingerprint }).publicExtendedKey;
const QUERY = `wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`;
const NET = btc.TEST_NETWORK;
const RAW_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;
type Signer = Parameters<btc.Transaction["sign"]>[0];
const addr = (chain: number, i: number) => btc.p2wpkh(ACCOUNT.deriveChild(chain).deriveChild(i).publicKey!, NET).address!;

function funding(address: string, value: number, salt: number) {
  const tx = new btc.Transaction({ allowUnknownInputs: true });
  tx.addOutputAddress(address, BigInt(value), NET);
  tx.addInput({ txid: new Uint8Array(32).fill(salt), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  const raw = tx.toBytes(true, false);
  return { hex: bytesToHex(raw), id: btc.Transaction.fromRaw(raw, { allowUnknownInputs: true }).id };
}
const FUND = funding(addr(0, 0), 100_000, 1);

const fees = { getRecommendedFees: vi.fn(async () => ({ fastestFee: 10 })) };
const api = vi.hoisted(() => ({ bases: [] as string[], txHexFails: false }));
vi.mock("@/lib/api/client", () => ({
  createApiClient: (config: { mempoolBaseUrl: string }) => (api.bases.push(config.mempoolBaseUrl), {
    getRecommendedFees: fees.getRecommendedFees,
    getAddressUtxos: async () => [{ txid: FUND.id, vout: 0, value: 100_000, status: { confirmed: true } }],
    getTxHex: async (txid: string) => { if (api.txHexFails || txid !== FUND.id) throw new Error("unknown tx"); return FUND.hex; },
    getAddress: async () => ({ chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } }),
  }),
}));
vi.mock("@/hooks/useWalletAnalysis", () => ({ fetchTipHeight: async () => 250_000 }));

const env = vi.hoisted(() => ({
  engine: null as unknown,
  persistent: true,
  calls: [] as string[],
}));
vi.mock("@/lib/payjoin/engine", async (orig) => ({
  ...(await orig<typeof import("@/lib/payjoin/engine")>()),
  loadPayjoinEngine: async () => env.engine,
}));
vi.mock("@/lib/payjoin/store", async (orig) => ({
  ...(await orig<typeof import("@/lib/payjoin/store")>()),
  storageIsPersistent: async () => env.persistent,
}));

/** usePayjoinSessions over the real store: act applies the machine with the store's compare-and-set, like the provider. */
const pj = vi.hoisted(() => ({
  views: new Map<string, unknown>(),
  subs: new Set<() => void>(),
  failAct: null as null | ((e: PjEvent) => boolean),
  register: null as unknown as (id: string) => void,
}));
vi.mock("@/hooks/usePayjoinSessions", async () => {
  const React = await import("react");
  const { payjoinStore } = await import("@/lib/payjoin/store");
  const { applyEvent, loadRecord, sessionView } = await import("@/lib/payjoin/runner");
  let snap: unknown[] = [];
  const set = (id: string, v: unknown) => { pj.views.set(id, v); snap = [...pj.views.values()]; for (const s of pj.subs) s(); };
  const sub = (cb: () => void) => { pj.subs.add(cb); return () => pj.subs.delete(cb); };
  pj.register = (id: string) => {
    env.calls.push("register");
    void loadRecord(payjoinStore(), id).then(r => { if (r) set(id, sessionView(r)); });
  };
  const act = async (id: string, e: PjEvent) => {
    if (pj.failAct?.(e)) throw new Error("payjoin-transition-contended");
    const out = await applyEvent(payjoinStore(), id, e, Date.now());
    if (!out) return null;
    const v = { lock: out.lock, screen: out.screen };
    set(id, v);
    return v;
  };
  const value = () => ({
    sessions: snap, openCount: snap.length, status: "ok", corrupt: [],
    register: (id: string) => pj.register(id), act, markSeen: async () => {}, discard: async () => {},
  });
  return {
    usePayjoinSessions: () => { React.useSyncExternalStore(sub, () => snap); return value(); },
    __set: set,
  };
});

import { PayjoinDialog } from "../payjoin/PayjoinDialog";
import { StopScreen } from "../payjoin/StopScreen";
import { payjoinStore, type PayjoinLock } from "@/lib/payjoin/store";
import { applyEvent, loadRecord, sessionView } from "@/lib/payjoin/runner";
import { originalFeeRate } from "@/lib/payjoin/psbt";
import * as sessionsMod from "@/hooks/usePayjoinSessions";
import { bookmarkStore } from "@/hooks/useBookmarks";
import { enableLock, lockNow } from "@/hooks/walletVault";

// Full flows sign and verify real PSBTs: give async queries room under a loaded test run
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 30_000 });

const setView = (sessionsMod as unknown as { __set: (id: string, v: unknown) => void }).__set;

const RECIPIENT = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const PAY_SCRIPT = btc.OutScript.encode(btc.Address(NET).decode(RECIPIENT));
const MAILBOX = "ab".repeat(32);
const PJ_URL = "https://payjo.in/ABCDEF#RK1Q";
const URI = `bitcoin:${RECIPIENT}?amount=0.0006&pj=${encodeURIComponent(PJ_URL)}`;
const request: PaymentRequest = { address: RECIPIENT, amountSat: 60_000, label: "Coffee", message: null, pj: PJ_URL, pjos: null, uri: URI };

const coin = { utxo: { txid: FUND.id, vout: 0, value: 100_000, status: { confirmed: true } }, address: addr(0, 0), hints: [] };
const plan = { selected: [coin], inputTotal: 100_000, paymentAmount: 60_000, fee: 1_410, change: 38_590, absorbed: 0, absorbsChange: false } as unknown as CoinSelectionPlan;
const noChangePlan = { ...plan, fee: 40_000, change: 0 } as unknown as CoinSelectionPlan;
const info = (chain: 0 | 1, index: number, txs: number) => ({
  derived: { path: `${chain}/${index}`, address: addr(chain, index), isChange: chain === 1, index },
  addressData: { chain_stats: { tx_count: txs }, mempool_stats: { tx_count: 0 } }, txs: [], utxos: [],
}) as unknown as WalletAddressInfo;
const infos = [info(0, 0, 1), info(1, 0, 0)];

const R_VALUE = 30_000;
const EXTRA_FEE = 140;

function engine(over: Parameters<typeof createFakeEngine>[0] = {}) {
  const startArgs: { id: string; psbt: string; uri: string; o: SendOptions }[] = [];
  const checkArgs: { psbt: string; o: SendOptions }[] = [];
  env.engine = createFakeEngine({
    parseUri: async () => ({ address: RECIPIENT, amountSat: 60_000, label: "Coffee", message: null, pj: { version: "v2", expiresAt: Math.floor(Date.now() / 1000) + 86_400, mailboxIdHash: MAILBOX, outputSubstitution: true } }),
    check: async (psbt, _uri, o) => { checkArgs.push({ psbt, o }); },
    start: async (id, psbt, uri, o) => { env.calls.push("start"); startArgs.push({ id, psbt, uri, o }); return ["ev-start"]; },
    ...over,
  });
  return { startArgs, checkArgs };
}

function open(p: Partial<Parameters<typeof PayjoinDialog>[0]> = {}) {
  const onSigned = vi.fn();
  const onClose = vi.fn();
  const r = render(<PayjoinDialog plan={plan} request={request} feeRate={10} query={QUERY} scriptType="p2wpkh" infos={infos} onSigned={onSigned} onClose={onClose} {...p} />);
  return { onSigned, onClose, ...r };
}

const b64ToBytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const fromB64 = (s: string) => btc.Transaction.fromPSBT(b64ToBytes(s), RAW_OPTS);
const toB64 = (b: Uint8Array) => btoa(Array.from(b, x => String.fromCharCode(x)).join(""));

async function exportedPsbt(): Promise<string> {
  fireEvent.click(await screen.findByTestId("psbt-tab-copy"));
  return (screen.getByLabelText("PSBT (base64)") as HTMLTextAreaElement).value;
}

/** Plays the signer: signs the exported PSBT and returns it (raw tx hex when `raw`). */
async function signOnDevice(raw = false): Promise<string> {
  const t = fromB64(await exportedPsbt());
  t.sign(MASTER as unknown as Signer);
  t.finalize();
  return raw ? bytesToHex(t.extract()) : toB64(t.toPSBT());
}

async function bringBack(payload: string) {
  fireEvent.change(screen.getByTestId("psbt-signed-input"), { target: { value: payload } });
  fireEvent.click(screen.getByTestId("psbt-check"));
  fireEvent.click(await screen.findByTestId("psbt-continue"));
}

async function review() {
  const build = await screen.findByTestId("pj-build") as HTMLButtonElement;
  await waitFor(() => expect(build.disabled).toBe(false));
  fireEvent.click(build);
}

/** Review and Sign 1: returns the new session id. */
async function throughSign1(raw = false): Promise<string> {
  await review();
  await bringBack(await signOnDevice(raw));
  await screen.findByTestId("pj-waiting");
  const { records } = await payjoinStore().open();
  return records.at(-1)!.lock.id;
}

/** The recipient's proposal for the stored Original: their coin at input 1, payment +R, change -EXTRA_FEE (or paid to `payTo`). */
function proposalFor(originalHex: string, payTo?: string, d: { pay?: number; change?: number } = {}): string {
  const payDelta = BigInt(d.pay ?? R_VALUE), changeDelta = BigInt(d.change ?? -EXTRA_FEE);
  const orig = btc.Transaction.fromRaw(hexToBytes(originalHex), RAW_OPTS);
  const rk = RMASTER.derive("m/84'/1'/0'/0/0");
  const rpay = btc.p2wpkh(rk.publicKey!, NET);
  const rf = funding(rpay.address!, R_VALUE, 50);
  const p = new btc.Transaction({ version: orig.version, lockTime: orig.lockTime, ...RAW_OPTS });
  const own = orig.getInput(0);
  p.addInput({ txid: own.txid!, index: own.index!, sequence: own.sequence!, witnessUtxo: { script: btc.OutScript.encode(btc.Address(NET).decode(addr(0, 0))), amount: 100_000n } });
  p.addInput({ txid: rf.id, index: 0, sequence: own.sequence!, witnessUtxo: { script: rpay.script, amount: BigInt(R_VALUE) } });
  for (let i = 0; i < orig.outputsLength; i++) {
    const o = orig.getOutput(i);
    const pay = bytesToHex(o.script!) === bytesToHex(PAY_SCRIPT);
    const script = pay && payTo ? btc.OutScript.encode(btc.Address(NET).decode(payTo)) : o.script!;
    p.addOutput({ script, amount: pay ? o.amount! + payDelta : o.amount! + changeDelta });
  }
  p.signIdx(rk.privateKey!, 1);
  p.finalizeIdx(1);
  return toB64(p.toPSBT(0));
}

async function receiveProposal(id: string, payTo?: string, d?: { pay?: number; change?: number }) {
  const rec = await loadRecord(payjoinStore(), id);
  await applyEvent(payjoinStore(), id, { t: "proposal", psbt: proposalFor(rec!.lock.originalTx, payTo, d) }, Date.now());
  setView(id, sessionView((await loadRecord(payjoinStore(), id))!));
}

function expectWitnessUtxoEverywhere(payload: string) {
  expect(payload.startsWith("cHNidP")).toBe(true);
  const raw = RawPSBTV0.decode(b64ToBytes(payload));
  expect(raw.inputs.length).toBeGreaterThan(0);
  for (const i of raw.inputs) expect(i.witnessUtxo).toBeDefined();
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  env.calls = [];
  env.persistent = true;
  netEnv.network = "signet";
  api.bases = [];
  api.txHexFails = false;
  pj.failAct = null;
  pj.views.clear();
  localStorage.clear();
  engine();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("PayjoinDialog: remembered fingerprint", () => {
  it("prefills a bare xpub's remembered fingerprint read-only, as Create transaction does", async () => {
    const { fingerprintStorageKey } = await import("@/lib/wallet/fingerprint-memory");
    localStorage.setItem(fingerprintStorageKey(TPUB), FP);
    open({ query: TPUB });
    await screen.findByTestId("pj-review");
    expect(screen.queryByTestId("create-tx-fingerprint")).toBeNull();
    expect(screen.getByTestId("create-tx-fingerprint-known").textContent).toBe(FP);
  });
});

describe("PayjoinDialog: fingerprint remembered after the build", () => {
  it("stores a typed fingerprint of a bare xpub only once Create PSBT succeeded", async () => {
    const { fingerprintStorageKey } = await import("@/lib/wallet/fingerprint-memory");
    open({ query: TPUB });
    fireEvent.change(await screen.findByTestId("create-tx-fingerprint"), { target: { value: FP } });
    expect(localStorage.getItem(fingerprintStorageKey(TPUB))).toBeNull();
    await review();
    await screen.findByTestId("psbt-tab-copy");
    expect(localStorage.getItem(fingerprintStorageKey(TPUB))).toBe(FP);
  });
});

describe("PayjoinDialog: experimental", () => {
  it("shows the Experimental badge; signet has no warning or checkbox", async () => {
    open();
    await screen.findByTestId("pj-review");
    expect(screen.getByTestId("pj-experimental").textContent).toBe("Experimental");
    expect(screen.queryByTestId("pj-confirm-experimental")).toBeNull();
    expect(screen.queryByTestId("pj-experimental-warning")).toBeNull();
    expect(screen.getByTestId("spending-warning-low")).toBeTruthy();
  });

  it("mainnet: warns and keeps Create PSBT disabled until the box is ticked (unticked on every open)", async () => {
    netEnv.network = "mainnet";
    open();
    const build = await screen.findByTestId("pj-build") as HTMLButtonElement;
    expect(screen.getByTestId("pj-experimental-warning").textContent).toContain("Payjoin sending is experimental. Try it on testnet4 or signet first, and start with a small amount.");
    const box = screen.getByTestId("pj-confirm-experimental") as HTMLInputElement;
    expect(box.checked).toBe(false);
    await new Promise(r => setTimeout(r, 50));
    expect(build.disabled).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(build.disabled).toBe(false));
    fireEvent.click(box);
    expect(build.disabled).toBe(true);
  });
});

describe("PayjoinDialog: Review", () => {
  it("shows the stepper, the two-signature line, the backend line, the persistence line, endpoint host and expiry", async () => {
    open();
    expect(await screen.findByText(/You will sign twice\. First a normal payment the recipient can use as a fallback, then the Payjoin version\. Only one of them can ever confirm\./)).toBeTruthy();
    expect(screen.getByText(/Your backend \(mempool.space or your own\) already knows these coins from the wallet scan\. Payjoin hides who owns what from everyone else\./)).toBeTruthy();
    expect(screen.getByText("This payment is kept on this device until it finishes.")).toBeTruthy();
    expect(screen.getByText("payjo.in")).toBeTruthy();
    expect(await screen.findByTestId("pj-expiry")).toBeTruthy();
    const steps = within(screen.getByRole("list", { name: "Steps" })).getAllByRole("listitem").map(li => li.textContent);
    expect(steps.join("|")).toMatch(/Review.*Sign 1.*Recipient.*Check.*Sign 2.*Send/);
    expect(screen.queryByText(/Closing this window loses track of this payment/)).toBeNull();
  });

  it("bounds the fee at the plan fee plus the fee help limit, and notes the recipient's coin", async () => {
    open();
    const help = (await screen.findByText(/may take up to [\d,]+ sats from your change/)).textContent!;
    const limit = Number(/up to ([\d,]+) sats/.exec(help)![1]!.replace(/,/g, ""));
    expect(limit).toBeGreaterThan(0);
    expect(screen.getByTestId("pj-fee-bound").textContent).toBe(`Fee: up to ${(1_410 + limit).toLocaleString("en-US")} sats`);
    expect(screen.getByTestId("pj-recipient-coin").textContent).toMatch(/add one of their own coins as an input/);
    fireEvent.click(screen.getByTestId("pj-fee-help"));
    expect(screen.getByTestId("pj-fee-bound").textContent).toBe("Fee: up to 1,410 sats");
  });

  it("What is Payjoin? opens and closes the explainer", async () => {
    open();
    const toggle = await screen.findByTestId("pj-about-toggle");
    expect(screen.queryByTestId("pj-about")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(screen.getByTestId("pj-about")).getAllByRole("listitem")).toHaveLength(6);
    expect(screen.getByText(/A Payjoin is not a CoinJoin/)).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByTestId("pj-about")).toBeNull();
  });

  it("warns when the browser storage is not persistent", async () => {
    env.persistent = false;
    open();
    expect(await screen.findByText("Closing this window loses track of this payment. The recipient can still complete it with the original.")).toBeTruthy();
  });

  it("defaults: fee help on with change, fixed address on; fee help off without change", async () => {
    open();
    expect((await screen.findByTestId("pj-fee-help") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("pj-lock-output") as HTMLInputElement).checked).toBe(true);
    cleanup();
    open({ plan: noChangePlan });
    const help = await screen.findByTestId("pj-fee-help") as HTMLInputElement;
    expect(help.checked).toBe(false);
    expect(help.disabled).toBe(true);
  });

  it("runs the dry run on the stripped unsigned PSBT with the options, and shows its error before signing", async () => {
    const { checkArgs } = engine({ check: async () => { throw new Error("payee output missing"); } });
    open();
    await review();
    expect(await screen.findByText(/payee output missing/)).toBeTruthy();
    expect(screen.queryByTestId("psbt-tab-copy")).toBeNull();
    expect(checkArgs).toHaveLength(0);
  });

  it("passes the fee contribution, change index, fee rate and fixed-address option to the dry run", async () => {
    const { checkArgs } = engine();
    open();
    await review();
    await screen.findByTestId("psbt-tab-copy");
    const { psbt, o } = checkArgs[0]!;
    expect(o).toMatchObject({ feeContributionSat: 680, minFeeRate: 10, lockOutput: true });
    const tx = fromB64(psbt);
    expect(tx.getOutput(o.changeIndex!).amount).toBe(38_590n);
    const raw = RawPSBTV0.decode(b64ToBytes(psbt));
    expect(raw.global.xpub).toBeUndefined();
    for (const i of raw.inputs) { expect(i.bip32Derivation).toBeUndefined(); expect(i.nonWitnessUtxo).toBeUndefined(); }
  });

  it("refuses an amount other than the request's fixed amount", async () => {
    const edited = { ...plan, paymentAmount: 59_000, change: 39_590 } as unknown as CoinSelectionPlan;
    open({ plan: edited });
    await review();
    expect(await screen.findByText(/The request asks for 60,000 sats/)).toBeTruthy();
    expect(screen.queryByTestId("psbt-tab-copy")).toBeNull();
  });

  it("refuses a request that expired since it was entered", async () => {
    engine({ parseUri: async () => ({ address: RECIPIENT, amountSat: 60_000, label: null, message: null, pj: { version: "v2", expiresAt: Math.floor(Date.now() / 1000) - 5, mailboxIdHash: MAILBOX, outputSubstitution: true } }) });
    open();
    await review();
    expect(await screen.findByText("This Payjoin request has expired; you can pay normally.")).toBeTruthy();
    expect(screen.queryByTestId("psbt-tab-copy")).toBeNull();
  });

  it("refuses a payment request that was already used", async () => {
    vi.spyOn(payjoinStore(), "isMailboxUsed").mockResolvedValue(true);
    open();
    await review();
    expect(await screen.findByText("This payment request was already used. Ask the recipient for a new one.")).toBeTruthy();
    expect(screen.queryByTestId("psbt-tab-copy")).toBeNull();
  });
});

describe("PayjoinDialog: Sign 1", () => {
  it("accepts a raw signed tx, then start, create and register in that order, before any request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const store = payjoinStore();
    const realCreate = store.create.bind(store);
    vi.spyOn(store, "create").mockImplementation(async (s) => { env.calls.push("create"); return realCreate(s); });
    const { startArgs } = engine();
    open();
    const id = await throughSign1(true);
    expect(env.calls).toEqual(["start", "create", "register"]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(startArgs[0]!.id).toBe(id);
    const raw = RawPSBTV0.decode(b64ToBytes(startArgs[0]!.psbt));
    for (const i of raw.inputs) { expect(i.finalScriptWitness).toBeDefined(); expect(i.bip32Derivation).toBeUndefined(); expect(i.nonWitnessUtxo).toBeUndefined(); }
    // The signed tx pays a little more than the plan's 10 sat/vB: the plan's rate goes
    expect(originalFeeRate(startArgs[0]!.psbt)).toBeGreaterThan(10);
    expect(startArgs[0]!.o.minFeeRate).toBe(10);
    const rec = await loadRecord(payjoinStore(), id);
    expect(rec!.lock).toMatchObject({ state: "waiting", mailboxHash: MAILBOX, recipient: { address: RECIPIENT, amount: 60_000, label: "Coffee" } });
    expect(rec!.progress).toMatchObject({ uri: URI, events: ["ev-start"], inputs: [{ outpoint: `${FUND.id}:0`, chain: 0, index: 0, value: 100_000 }] });
  });

  it("a plan rate above what the signed Original pays: start gets the Original's own rate (the recipient checks that one)", async () => {
    const { startArgs } = engine();
    open({ feeRate: 11 });
    await throughSign1(true);
    const own = originalFeeRate(startArgs[0]!.psbt);
    expect(own).toBeLessThan(11);
    expect(startArgs[0]!.o.minFeeRate).toBe(own);
  });

  it("when the session cannot be saved: no register, the pay-normally message, and the original through the normal path", async () => {
    vi.spyOn(payjoinStore(), "create").mockRejectedValue(new Error("QuotaExceededError"));
    const { onSigned } = open();
    await review();
    await bringBack(await signOnDevice());
    expect(await screen.findByText("This payment could not be saved on this device. Pay normally instead.")).toBeTruthy();
    expect(env.calls).not.toContain("register");
    fireEvent.click(screen.getByTestId("pj-pay-normally"));
    expect(onSigned).toHaveBeenCalledTimes(1);
    expect(onSigned.mock.calls[0]![1]).toBeUndefined();
    expectWitnessUtxoEverywhere(onSigned.mock.calls[0]![0] as string);
  });

  it("a request used meanwhile (create refuses the mailbox) says so", async () => {
    vi.spyOn(payjoinStore(), "create").mockRejectedValue(new Error("mailbox-used"));
    open();
    await review();
    await bringBack(await signOnDevice());
    expect(await screen.findByText("This payment request was already used. Ask the recipient for a new one.")).toBeTruthy();
    expect(env.calls).not.toContain("register");
  });
});

describe("PayjoinDialog: waiting and stop", () => {
  it("waiting shows elapsed time, expiry, relay host and the wallet-app line in a live region", async () => {
    open();
    await throughSign1();
    const live = screen.getByRole("status");
    await waitFor(() => expect(live.textContent).toContain("Waiting for the recipient's wallet. Bull Bitcoin and Cake Wallet answer when the recipient's app is open."));
    expect(screen.getByTestId("pj-elapsed").textContent).toMatch(/0:0\d/);
    expect(screen.getByTestId("pj-expiry")).toBeTruthy();
    expect(await screen.findByTestId("pj-relay")).toBeTruthy();
    expect(screen.getByTestId("pj-relay").textContent).toMatch(/pj\.bobspacebkk\.com|pj\.pow\.plan-b\.foundation|payjoin\.lab\.vinteum\.org/);
  });

  it("after a fatal engine error (lock.closed) the stop screen hides Keep waiting", () => {
    const base: PayjoinLock = {
      id: "s1", network: "signet", outpoints: [], recipient: { address: "tb1q", amount: 1 }, mailboxHash: "ab", originalTx: "", originalTxid: "",
      state: "stopped", stopKind: "stop", createdAt: 1, expiresAt: Date.now() + 3_600_000, updatedAt: 1,
    };
    const noop = () => {};
    const props = { busy: false, onSendOriginal: noop, onKeepWaiting: noop, onCancelInWallet: noop, onClose: noop };
    const r = render(<StopScreen lock={base} {...props} />);
    expect(screen.queryByTestId("pj-keep-waiting")).toBeTruthy();
    r.rerender(<StopScreen lock={{ ...base, closed: true }} {...props} />);
    expect(screen.queryByTestId("pj-keep-waiting")).toBeNull();
    r.rerender(<StopScreen lock={{ ...base, stopKind: "watching", closed: true }} {...props} />);
    expect(screen.getByTestId("pj-watching")).toBeTruthy();
    expect(screen.queryByTestId("pj-keep-waiting")).toBeNull();
  });

  it("Stop leads to the stop screen with three choices; keep waiting and cancel-in-wallet work", async () => {
    open();
    await throughSign1();
    fireEvent.click(screen.getByTestId("pj-stop"));
    await screen.findByTestId("pj-stop-screen");
    expect(screen.getByTestId("pj-send-original")).toBeTruthy();
    fireEvent.click(screen.getByTestId("pj-keep-waiting"));
    await screen.findByTestId("pj-waiting");
    fireEvent.click(screen.getByTestId("pj-stop"));
    fireEvent.click(await screen.findByTestId("pj-cancel-in-wallet", undefined, { timeout: 5_000 }));
    expect(await screen.findByTestId("pj-watching")).toBeTruthy();
  });

  it("Send the original now hands the original over as a finalized PSBT, then the session shows Sent normally, confirming", async () => {
    const { onSigned, onClose } = open();
    const id = await throughSign1();
    fireEvent.click(screen.getByTestId("pj-stop"));
    await screen.findByTestId("pj-stop-screen");
    fireEvent.click(screen.getByTestId("pj-send-original"));
    await waitFor(() => expect(onSigned).toHaveBeenCalledTimes(1));
    const [payload, opts] = onSigned.mock.calls[0]! as [string, { payjoin: { sessionId: string; sent: string; claim: { inputs: string[]; outputs: string[] } } }];
    expectWitnessUtxoEverywhere(payload);
    expect(opts.payjoin).toMatchObject({ sessionId: id, sent: "original" });
    expect(opts.payjoin.claim.inputs).toEqual(["s"]);
    expect(onClose).toHaveBeenCalled();
    // The broadcast succeeded (the send path reports it): the session confirms, never the stop screen again
    const rec = await loadRecord(payjoinStore(), id);
    await applyEvent(payjoinStore(), id, { t: "broadcast", txid: rec!.lock.originalTxid }, Date.now());
    cleanup();
    setView(id, sessionView((await loadRecord(payjoinStore(), id))!));
    open({ sessionId: id, plan: undefined, request: undefined, feeRate: undefined, query: undefined, scriptType: undefined, infos: undefined });
    expect(await screen.findByText("Sent normally, confirming")).toBeTruthy();
    expect(screen.queryByTestId("pj-stop-screen")).toBeNull();
  });
});

describe("PayjoinDialog: Check, Sign 2, Send", () => {
  it("opened from the pill without the wallet: waiting and stop work, Check asks to open the wallet", async () => {
    open();
    const id = await throughSign1();
    cleanup();
    const bare = { sessionId: id, plan: undefined, request: undefined, feeRate: undefined, query: undefined, scriptType: undefined, infos: undefined };
    open(bare);
    await screen.findByTestId("pj-waiting");
    await receiveProposal(id);
    expect(await screen.findByText(/Open this wallet to continue/)).toBeTruthy();
    expect(screen.getByTestId("pj-send-original")).toBeTruthy();
  });

  it("explains the proposal, shows the card with You, signs it and hands over the Payjoin after payjoinTxid is stored", async () => {
    const { onSigned } = open();
    const id = await throughSign1();
    await receiveProposal(id);
    await screen.findByTestId("pj-check");
    expect(await screen.findByText(/The recipient added 1 coin \(30,000 sats\)/)).toBeTruthy();
    expect(screen.getByText("Your payment: unchanged.")).toBeTruthy();
    expect(screen.getByText(/You pay 140 more sats of fee for their coin \(your limit: 680\)/)).toBeTruthy();
    const card = screen.getByTestId("payjoin-card");
    expect(within(card).getByText("You paid")).toBeTruthy();

    fireEvent.click(screen.getByTestId("pj-continue"));
    await screen.findByTestId("pj-sign2");
    expect(screen.getByTestId("pj-device-lines").textContent).toMatch(/90,000/);
    await bringBack(await (async () => {
      const t = fromB64(await exportedPsbt());
      t.sign(MASTER as unknown as Signer);
      return toB64(t.toPSBT());
    })());
    await screen.findByTestId("pj-send");
    const rec = await loadRecord(payjoinStore(), id);
    expect(rec!.lock.state).toBe("signed");
    expect(rec!.lock.payjoinTxid).toMatch(/^[0-9a-f]{64}$/);
    expect(onSigned).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pj-broadcast"));
    await waitFor(() => expect(onSigned).toHaveBeenCalledTimes(1));
    const [payload, opts] = onSigned.mock.calls[0]! as [string, { payjoin: { sessionId: string; sent: string; claim: { inputs: string[] } } }];
    expectWitnessUtxoEverywhere(payload);
    expect(RawPSBTV0.decode(b64ToBytes(payload)).inputs).toHaveLength(2);
    expect(opts.payjoin).toMatchObject({ sessionId: id, sent: "payjoin", claim: { inputs: ["s", "r"] } });
    expect(btc.Transaction.fromPSBT(b64ToBytes(payload), RAW_OPTS).id).toBe(rec!.lock.payjoinTxid);
  });

  it("does not hand over the Payjoin when storing the signed copy fails", async () => {
    const { onSigned } = open();
    const id = await throughSign1();
    await receiveProposal(id);
    fireEvent.click(await screen.findByTestId("pj-continue"));
    await screen.findByTestId("pj-sign2");
    pj.failAct = (e) => e.t === "signed";
    const t = fromB64(await exportedPsbt());
    t.sign(MASTER as unknown as Signer);
    await bringBack(toB64(t.toPSBT()));
    expect(await screen.findByText(/could not be saved on this device, so it was not sent/)).toBeTruthy();
    expect(screen.queryByTestId("pj-send")).toBeNull();
    expect(onSigned).not.toHaveBeenCalled();
    pj.failAct = null;
    fireEvent.click(screen.getByTestId("pj-retry"));
    await screen.findByTestId("pj-send");
  });

  it("Send the original instead from Check and from Sign 2", async () => {
    let r = open();
    let id = await throughSign1();
    await receiveProposal(id);
    await screen.findByTestId("pj-check");
    fireEvent.click(screen.getByTestId("pj-send-original"));
    await waitFor(() => expect(r.onSigned).toHaveBeenCalledTimes(1));
    expect(r.onSigned.mock.calls[0]![1]).toMatchObject({ payjoin: { sent: "original", sessionId: id } });

    cleanup();
    globalThis.indexedDB = new IDBFactory();
    pj.views.clear();
    r = open();
    id = await throughSign1();
    await receiveProposal(id);
    fireEvent.click(await screen.findByTestId("pj-continue"));
    await screen.findByTestId("pj-sign2");
    fireEvent.click(screen.getByTestId("pj-send-original"));
    await waitFor(() => expect(r.onSigned).toHaveBeenCalledTimes(1));
    expect(r.onSigned.mock.calls[0]![1]).toMatchObject({ payjoin: { sent: "original", sessionId: id } });
  });

  it("a substituted payment address needs a confirm (only when the fixed address was turned off)", async () => {
    open();
    fireEvent.click(await screen.findByTestId("pj-lock-output"));
    const id = await throughSign1();
    const other = btc.p2wpkh(RMASTER.derive("m/84'/1'/0'/0/7").publicKey!, NET).address!;
    await receiveProposal(id, other);
    await screen.findByTestId("pj-check");
    await waitFor(() => expect(screen.getByTestId("pj-check").textContent).toContain(other));
    const next = screen.getByTestId("pj-continue") as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("pj-confirm-sub"));
    expect(next.disabled).toBe(false);
  });

  it("refuses a substituted address when the fixed address was kept", async () => {
    open();
    const id = await throughSign1();
    await receiveProposal(id, btc.p2wpkh(RMASTER.derive("m/84'/1'/0'/0/7").publicKey!, NET).address!);
    await screen.findByTestId("pj-check");
    expect(await screen.findByText(/pays another address/)).toBeTruthy();
    expect(screen.queryByTestId("pj-continue")).toBeNull();
  });
});

describe("PayjoinDialog: resume", () => {
  async function stored(): Promise<string> {
    open();
    const id = await throughSign1();
    cleanup();
    return id;
  }
  const resume = (id: string) => open({ sessionId: id, plan: undefined, request: undefined, feeRate: undefined });

  it("lands on Check for a stored proposal", async () => {
    const id = await stored();
    await receiveProposal(id);
    resume(id);
    expect(await screen.findByTestId("pj-check")).toBeTruthy();
    expect(screen.getByRole("listitem", { current: "step" }).textContent).toContain("Check");
  });

  it("lands on Send for a signed Payjoin, and on the stop screen for a stop", async () => {
    const id = await stored();
    await receiveProposal(id);
    resume(id);
    fireEvent.click(await screen.findByTestId("pj-continue"));
    await screen.findByTestId("pj-sign2");
    const t = fromB64(await exportedPsbt());
    t.sign(MASTER as unknown as Signer);
    await bringBack(toB64(t.toPSBT()));
    await screen.findByTestId("pj-send");
    cleanup();
    resume(id);
    expect(await screen.findByTestId("pj-send")).toBeTruthy();
    cleanup();
    const { lock } = (await loadRecord(payjoinStore(), id))!;
    await payjoinStore().transition(id, lock.updatedAt, { state: "stopped", stopKind: "stop" } satisfies Partial<PayjoinLock>);
    setView(id, sessionView((await loadRecord(payjoinStore(), id))!));
    resume(id);
    expect(await screen.findByTestId("pj-stop-screen")).toBeTruthy();
  });
});

describe("PayjoinDialog: review fixes", () => {
  const bare = { plan: undefined, request: undefined, feeRate: undefined, query: undefined, scriptType: undefined, infos: undefined };

  it("without change and fee help: the recipient may pay its coin's fee from the payment, and it says so", async () => {
    open({ plan: noChangePlan });
    expect((await screen.findByTestId("pj-fee-help") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(await screen.findByTestId("pj-confirm-warnings"));
    const id = await throughSign1();
    await receiveProposal(id, undefined, { pay: R_VALUE - 200 });
    expect(await screen.findByText("The recipient pays 200 sats of fee for their coin.")).toBeTruthy();
    expect(screen.queryByText("Your payment: unchanged.")).toBeNull();
    expect(screen.getByTestId("pj-continue")).toBeTruthy();
  });

  it("refuses a proposal where the recipient gets more than the amount", async () => {
    open();
    const id = await throughSign1();
    await receiveProposal(id, undefined, { pay: R_VALUE + 100, change: -EXTRA_FEE - 100 });
    expect(await screen.findByText(/changes the amount paid/)).toBeTruthy();
    expect(screen.queryByTestId("pj-continue")).toBeNull();
  });

  it("a failed Send the original instead at Sign 2 shows its error, not the saving spinner", async () => {
    open();
    const id = await throughSign1();
    await receiveProposal(id);
    fireEvent.click(await screen.findByTestId("pj-continue"));
    await screen.findByTestId("pj-sign2");
    api.txHexFails = true;
    fireEvent.click(screen.getByTestId("pj-send-original"));
    expect(await screen.findByText("The coins of the original payment could not be loaded from the backend. Try again.")).toBeTruthy();
    expect(screen.queryByText(/Saving the signed Payjoin/)).toBeNull();
    expect(screen.getByTestId("psbt-tab-copy")).toBeTruthy();
  });

  it("uses the session's network backend, not the one the app shows now", async () => {
    open();
    const id = await throughSign1();
    cleanup();
    netEnv.network = "testnet4";
    api.bases = [];
    open({ sessionId: id, plan: undefined, request: undefined, feeRate: undefined });
    await receiveProposal(id);
    await screen.findByTestId("pj-continue");
    fireEvent.click(screen.getByTestId("pj-send-original"));
    await waitFor(() => expect(api.bases.length).toBeGreaterThanOrEqual(2));
    expect(api.bases.every(b => b.includes("/signet/"))).toBe(true);
  });

  it("a session on another network: opens without switching, says so with a switch button, and hands nothing over", async () => {
    open();
    const id = await throughSign1();
    cleanup();
    netEnv.network = "testnet4";
    netEnv.switched = [];
    const { onSigned } = open({ sessionId: id, plan: undefined, request: undefined, feeRate: undefined, query: undefined, scriptType: undefined, infos: undefined });
    await screen.findByTestId("pj-waiting");
    expect(netEnv.switched).toEqual([]);
    expect(screen.getByTestId("pj-other-network").textContent).toContain("This payment is on Signet.");
    fireEvent.click(screen.getByRole("button", { name: "Switch to Signet" }));
    expect(netEnv.switched).toEqual(["signet"]);
    fireEvent.click(screen.getByTestId("pj-send-original"));
    expect(await screen.findByText("This payment is on Signet. Switch to Signet to continue.")).toBeTruthy();
    expect(onSigned).not.toHaveBeenCalled();
  });

  it("the relay comes from the custom relay setting when set", async () => {
    localStorage.setItem("ami-payjoin-relay", "https://relay.example.org");
    open();
    const id = await throughSign1();
    expect((await loadRecord(payjoinStore(), id))!.progress!.relay).toBe("https://relay.example.org");
  });

  it("without a custom relay: a built-in relay, never the directory", async () => {
    open();
    const id = await throughSign1();
    const relay = (await loadRecord(payjoinStore(), id))!.progress!.relay;
    expect(["https://pj.bobspacebkk.com", "https://pj.pow.plan-b.foundation", "https://payjoin.lab.vinteum.org"]).toContain(relay);
  });

  it("names the saved wallet that made the payment when asking to open it", async () => {
    open();
    const id = await throughSign1();
    cleanup();
    bookmarkStore.set([{ input: QUERY, type: "wallet", grade: "B", score: 70, label: "Daily", savedAt: 1, scriptType: "p2wpkh", network: "signet" }]);
    open({ sessionId: id, ...bare });
    await receiveProposal(id);
    expect(await screen.findByText(/Open the wallet "Daily" to continue/)).toBeTruthy();
  });

  it("Payjoin check names a locked wallet from its vault entry", async () => {
    open();
    const id = await throughSign1();
    cleanup();
    bookmarkStore.set([{ input: QUERY, type: "wallet", grade: "B", score: 70, label: "Daily", savedAt: 1, scriptType: "p2wpkh", network: "signet" }]);
    expect(await enableLock("correct horse")).toBe(true);
    // The name, script type and network are on the vault entry only
    expect(bookmarkStore.getSnapshot()[0]).not.toHaveProperty("label");
    try {
      open({ sessionId: id, ...bare });
      await receiveProposal(id);
      expect(await screen.findByText(/Open the wallet "Daily" to continue/)).toBeTruthy();
    } finally { lockNow(); }
  });

  it("a resumed session shows loading and no step until its lock is known", async () => {
    open({ sessionId: "unknown-session", ...bare });
    expect(screen.getByTestId("pj-loading")).toBeTruthy();
    expect(screen.queryByRole("listitem", { current: "step" })).toBeNull();
  });

  it("warns when the recipient is an address of this wallet", async () => {
    open({ request: { ...request, address: addr(1, 0) } });
    expect(await screen.findByText("The recipient is an address of this wallet.")).toBeTruthy();
  });
});
