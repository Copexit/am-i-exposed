// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, act, waitFor } from "@testing-library/react";
import * as btc from "@scure/btc-signer";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { HDKey } from "@scure/bip32";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { RBF_SEQUENCE, toBase64, walletKey } from "@/lib/wallet/psbt-builder";
import type { ReceiveLock } from "@/lib/payjoin/store";
import type { ReceiveSignInput, ReceiveView } from "@/hooks/usePayjoinSessions";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { OriginalInfo } from "@/lib/payjoin/receive/types";
import { receiveScreenOf } from "@/lib/payjoin/receive/machine";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
vi.mock("qrcode.react", () => ({ QRCodeSVG: () => <div data-testid="qr" /> }));
vi.mock("@/components/InputExtras", () => ({ InputExtras: () => null }));
vi.mock("@/lib/platform", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform")>()),
  storage: {
    getItem: (k: string) => localStorage.getItem(k),
    setItem: (k: string, v: string) => localStorage.setItem(k, v),
    removeItem: (k: string) => localStorage.removeItem(k),
  },
}));
const net = vi.hoisted(() => ({ configFor: () => ({ mempoolBaseUrl: "https://mempool.example/signet/api" }) }));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => net }));
// Own coin's parent transaction (non-taproot signers need it): the only backend call
const api = vi.hoisted(() => ({ txHex: new Map<string, string>(), asked: [] as string[] }));
vi.mock("@/lib/api/client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api/client")>()),
  createApiClient: () => ({ getTxHex: async (txid: string) => { api.asked.push(txid); return api.txHex.get(txid)!; } }),
}));
// Spies over the real PSBT functions: the order of the checks is part of the contract
vi.mock("@/lib/payjoin/receive/psbt", async (orig) => {
  const m = await orig<typeof import("@/lib/payjoin/receive/psbt")>();
  return { ...m, preSignCheck: vi.fn(m.preSignCheck), rebuildForReceive: vi.fn(m.rebuildForReceive) };
});
/** The sessions provider: receives and loaded wallets as tiny external stores, actions recorded */
const pj = vi.hoisted(() => ({
  receives: [] as ReceiveView[],
  listeners: new Set<() => void>(),
  loaded: new Set<string>(),
  walletListeners: new Set<() => void>(),
  input: vi.fn<(id: string) => Promise<ReceiveSignInput | null>>(),
  submit: vi.fn<(id: string, b64: string) => Promise<void>>(),
  stop: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/hooks/usePayjoinSessions", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (l: () => void) => { pj.listeners.add(l); return () => { pj.listeners.delete(l); }; };
  return {
    usePayjoinSessions: () => ({ receives: useSyncExternalStore(subscribe, () => pj.receives), receiveSignInput: pj.input, submitSigned: pj.submit, stopReceive: pj.stop }),
    hasReceiveWallet: (w: string) => pj.loaded.has(w),
    receiveWalletsChanged: { subscribe: (l: () => void) => { pj.walletListeners.add(l); return () => { pj.walletListeners.delete(l); }; } },
  };
});

import { checkReceiveSign, compatibilityCopy, preSignCheck, rebuildForReceive } from "@/lib/payjoin/receive/psbt";
import { b64ToBytes, fromB64, RAW_OPTS } from "@/lib/payjoin/psbt";
import { ReceiveSign } from "../payjoin/receive/ReceiveSign";
import { SignStep, type Built } from "../sign/SignStep";

// Test-only master keys: the receiver's wallet (signs its own input) and the sender (signs the Original)
const RMASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
const SMASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(7));
const FP = RMASTER.fingerprint.toString(16).padStart(8, "0");
const NET = btc.TEST_NETWORK;
const account = RMASTER.derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode!, depth: 3, index: account.index, parentFingerprint: account.parentFingerprint }).publicExtendedKey;
const KEY = walletKey(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`, "p2wpkh");
const pay = (chain: 0 | 1, i: number) => btc.p2wpkh(KEY.hdKey.deriveChild(chain).deriveChild(i).publicKey!, NET);

const SESSION_INDEX = 5, COIN_INDEX = 2, COIN = 30_000, SHARE = 100, HELP = 200, PAYMENT = 80_000, MAX_FEE_RATE = 10;
const T0 = 1_700_000_000_000;

function funding(script: Uint8Array, value: number, salt: number) {
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  tx.addOutput({ script, amount: BigInt(value) });
  tx.addInput({ txid: new Uint8Array(32).fill(salt), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  const raw = tx.toBytes(true, false);
  return { txid: btc.Transaction.fromRaw(raw, RAW_OPTS).id, hex: bytesToHex(raw) };
}

/** The sender's signed Original paying the session address, and the engine's to_sign with the receiver's coin at index 0. */
function scenario(o: { lockTime?: number } = {}) {
  const session = pay(0, SESSION_INDEX);
  const spub = SMASTER.derive("m/84'/1'/0'/0/0");
  const spay = btc.p2wpkh(spub.publicKey!, NET);
  const sf = funding(spay.script, 110_000, 1);
  const schange = btc.p2wpkh(SMASTER.derive("m/84'/1'/0'/1/0").publicKey!, NET).script;
  const orig = new btc.Transaction({ version: 2, lockTime: 200_000, ...RAW_OPTS });
  orig.addInput({ txid: sf.txid, index: 0, sequence: RBF_SEQUENCE, witnessUtxo: { script: spay.script, amount: 110_000n } });
  orig.addOutput({ script: session.script, amount: BigInt(PAYMENT) });
  orig.addOutput({ script: schange, amount: 28_000n });
  orig.signIdx(spub.privateKey!, 0);
  orig.finalizeIdx(0);

  const cpay = pay(0, COIN_INDEX);
  const cf = funding(cpay.script, COIN, 2);
  const t = new btc.Transaction({ version: 2, lockTime: o.lockTime ?? 200_000, ...RAW_OPTS });
  t.addInput({ txid: cf.txid, index: 0, sequence: RBF_SEQUENCE, witnessUtxo: { script: cpay.script, amount: BigInt(COIN) } });
  t.addInput({ txid: sf.txid, index: 0, sequence: RBF_SEQUENCE, witnessUtxo: { script: spay.script, amount: 110_000n } });
  t.addOutput({ script: session.script, amount: BigInt(PAYMENT + COIN - SHARE) });
  t.addOutput({ script: schange, amount: BigInt(28_000 - HELP) });

  const original: OriginalInfo = {
    originalPsbtB64: toBase64(orig.toPSBT(0)), fallbackTxHex: bytesToHex(orig.extract()), feeRateSatVb: 18, version: 2,
    inputs: [{ outpoint: `${sf.txid}:0`, scriptHex: bytesToHex(spay.script), value: 110_000, scriptType: "p2wpkh" }],
    outputs: [{ scriptHex: bytesToHex(session.script), value: PAYMENT }, { scriptHex: bytesToHex(schange), value: 28_000 }],
    params: { minFeeRateSatVb: 1, maxAdditionalFeeSat: 300, feeOutputIndex: 1, outputSubstitution: false },
  };
  return { toSign: toBase64(t.toPSBT(0)), original, address: session.address!, cf, ownOutpoint: `${cf.txid}:0` };
}

const info = (chain: 0 | 1, index: number, utxos: { txid: string; vout: number; value: number }[] = []) => ({
  derived: { path: `${chain}/${index}`, address: pay(chain, index).address!, isChange: chain === 1, index }, addressData: null, txs: [],
  utxos: utxos.map((u) => ({ ...u, status: { confirmed: true } })),
}) as unknown as WalletAddressInfo;

function input(s: ReturnType<typeof scenario>, coinValue = COIN, o: { maxFeeRate?: number; sessionScanned?: boolean } = {}): ReceiveSignInput {
  const infos = [info(0, COIN_INDEX, [{ txid: s.cf.txid, vout: 0, value: coinValue }]), ...(o.sessionScanned === false ? [] : [info(0, SESSION_INDEX)])];
  return { toSign: s.toSign, original: s.original, wallet: { infos, utxos: infos.flatMap((i) => i.utxos), key: KEY, frozen: new Set() }, maxFeeRate: o.maxFeeRate ?? MAX_FEE_RATE };
}

const lock = (s: ReturnType<typeof scenario>, over: Partial<ReceiveLock> = {}): ReceiveLock => ({
  role: "receive", id: "r1", network: "signet", walletId: "w1", address: s.address, directory: "https://pj.example",
  uri: `bitcoin:${s.address}?pj=https://pj.example/M1`, mailboxHash: "ab".repeat(32), state: "sign",
  reservedOutpoint: s.ownOutpoint, signDeadline: Date.now() + 754_000, createdAt: T0, expiresAt: Date.now() + 86_400_000, updatedAt: T0, ...over,
});
const setReceives = (l: ReceiveLock[]) => act(() => { pj.receives = l.map((x) => ({ lock: x, screen: receiveScreenOf(x) })); for (const f of pj.listeners) f(); });

async function show(s = scenario(), o: { coinValue?: number; loaded?: boolean; maxFeeRate?: number; sessionScanned?: boolean; lock?: Partial<ReceiveLock> } = {}) {
  if (o.loaded !== false) pj.loaded.add("w1");
  api.txHex.set(s.cf.txid, s.cf.hex);
  pj.input.mockResolvedValue(input(s, o.coinValue, o));
  pj.receives = [{ lock: lock(s, o.lock), screen: "sign" }];
  render(<ReceiveSign id="r1" />);
  return s;
}
const ready = () => waitFor(() => expect(screen.getByTestId("pj-receive-amounts")).toBeTruthy());
const raw = (b64: string) => RawPSBTV0.decode(b64ToBytes(b64));
const keysOf = (m: object) => Object.keys(m).filter((k) => (m as Record<string, unknown>)[k] !== undefined).sort();

beforeEach(() => {
  pj.input.mockReset();
  pj.submit.mockReset().mockResolvedValue(undefined);
  pj.stop.mockReset().mockResolvedValue(undefined);
  vi.mocked(preSignCheck).mockClear();
  vi.mocked(rebuildForReceive).mockClear();
  api.asked.length = 0;
  // The Copy tab shows the exported PSBT as text
  localStorage.setItem("ami-psbt-export", "copy");
});
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); pj.receives = []; pj.loaded.clear(); });

describe("SignStep with a deadline", () => {
  const built = { psbt: new btc.Transaction().toPSBT(), draft: { fee: 0, outputs: [{ address: "tb1qx", value: 1 }] }, changeIndex: null, changeAddr: null } as unknown as Built;

  it("counts down from a fake clock, amber under 2 minutes; at zero the export area disables and onDeadline fires once", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const onDeadline = vi.fn();
    render(<SignStep built={built} amount={1} network="signet" onExported={() => {}} onSigned={() => {}} check={() => ({ ok: false, diffs: [] })} deviceLines={<p />} deadline={T0 + 125_000} onDeadline={onDeadline} />);
    const timer = () => screen.getByTestId("sign-countdown");
    expect(timer().textContent).toBe("Sign within 2:05");
    expect(timer().className).not.toContain("text-severity-medium");
    act(() => { vi.advanceTimersByTime(6_000); });
    expect(timer().textContent).toBe("Sign within 1:59");
    expect(timer().className).toContain("text-severity-medium");
    expect((screen.getByTestId("sign-step") as HTMLFieldSetElement).disabled).toBe(false);
    expect(onDeadline).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(119_000); });
    expect(timer().textContent).toBe("Sign within 0:00");
    expect((screen.getByTestId("sign-step") as HTMLFieldSetElement).disabled).toBe(true);
    expect(screen.getByTestId("psbt-copy").matches(":disabled")).toBe(true);
    expect(screen.getByTestId("psbt-signed-input").matches(":disabled")).toBe(true);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(onDeadline).toHaveBeenCalledTimes(1);
  });

  it("without a deadline (Create transaction): no countdown and no wrapper, as before", () => {
    render(<SignStep built={built} amount={1} network="signet" onExported={() => {}} onSigned={() => {}} check={() => ({ ok: false, diffs: [] })} deviceLines={<p />} />);
    expect(screen.queryByTestId("sign-countdown")).toBeNull();
    expect(screen.queryByTestId("sign-step")).toBeNull();
    expect(screen.getByTestId("psbt-copy").matches(":disabled")).toBe(false);
  });
});

describe("ReceiveSign", () => {
  it("shows the amounts block (coin joining, back to your address, fee share and limit) and the device lines", async () => {
    const s = await show();
    await ready();
    expect(pj.input).toHaveBeenCalledWith("r1");
    const amounts = screen.getByTestId("pj-receive-amounts").textContent!;
    expect(screen.getByTestId("pj-receive-sign").textContent).toContain("80,000 sats from the sender");
    expect(amounts).toContain("One coin from this wallet joins:");
    expect(amounts).toContain("30,000 sats");
    expect(amounts).toContain(`Back to your address ${s.address.slice(0, 8)}...${s.address.slice(-6)}:`);
    expect(amounts).toContain(`${(PAYMENT + COIN - SHARE).toLocaleString("en-US")} sats`);
    // Fee share: the coin plus the payment minus what comes back; limit: one p2wpkh input at the fee ceiling
    expect(amounts).toContain(`Your share of the fee:${SHARE} sats (limit ${68 * MAX_FEE_RATE})`);
    expect(screen.getByTestId("pj-receive-device-lines").textContent).toBe(
      `Your device may show an amount leaving to an address you do not know: that is the sender's change, paid from the sender's coins, not yours. Check instead that 109,900 sats come back to your address ${s.address}: your coin of 30,000 sats plus the payment, minus your fee share.`,
    );
    expect(screen.getByTestId("sign-countdown").textContent).toBe("Sign within 12:34");
    // Own coin's parent only (the signer needs it); nothing about the sender
    expect(api.asked).toEqual([s.cf.txid]);
  });

  it("checks with preSignCheck (the wallet's value of the reserved coin) before rebuildForReceive", async () => {
    const s = await show();
    await ready();
    expect(preSignCheck).toHaveBeenCalledWith(s.toSign, s.original, { outpoint: s.ownOutpoint, value: COIN }, expect.any(String), 68 * MAX_FEE_RATE);
    expect(vi.mocked(preSignCheck).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(rebuildForReceive).mock.invocationCallOrder[0]!);
  });

  it("a refused proposal (locktime changed) shows the reason, is never rebuilt or offered to the signer, and ends the session once on its own", async () => {
    const s = await show(scenario({ lockTime: 200_001 }));
    await waitFor(() => expect(screen.getByTestId("pj-receive-refused")).toBeTruthy());
    expect(screen.getByTestId("pj-receive-refused").textContent).toContain("so it was not signed. The sender's normal payment is broadcast instead.");
    expect(screen.getByTestId("pj-receive-refused").textContent).toContain("The transaction version, locktime or sequences differ from the sender's payment.");
    expect(rebuildForReceive).not.toHaveBeenCalled();
    expect(screen.queryByTestId("psbt-tab-copy")).toBeNull();
    expect(api.asked).toEqual([]);
    // Stop (the machine moves sign to fallback and broadcasts the Original), once
    expect(pj.stop).toHaveBeenCalledTimes(1);
    expect(pj.stop).toHaveBeenCalledWith("r1", "refused");
    // The session moved on: the reason stays, the sign controls go
    setReceives([lock(s, { state: "fallback", sent: "original", endKind: "stopped" })]);
    expect(screen.getByTestId("pj-receive-refused")).toBeTruthy();
    expect(screen.queryByTestId("pj-receive-without")).toBeNull();
    expect(screen.queryByTestId("sign-countdown")).toBeNull();
    expect(pj.stop).toHaveBeenCalledTimes(1);
  });

  it("the fee-share limit is the contribute-time rate: a rate that fell since does not refuse a valid proposal", async () => {
    // Share 100 sats: within one p2wpkh input at the stored 2 sat/vB (136), above it at today's 1 sat/vB (68)
    await show(scenario(), { maxFeeRate: 2 });
    await ready();
    expect(screen.getByTestId("pj-receive-amounts").textContent).toContain("100 sats (limit 136)");
    expect(pj.stop).not.toHaveBeenCalled();
    cleanup();
    await show(scenario(), { maxFeeRate: 1 });
    await waitFor(() => expect(screen.getByTestId("pj-receive-refused").textContent).toContain("Your share of the fee is above the limit."));
  });

  it("a session address past the scanned range is derived from the index stored at start", async () => {
    await show(scenario(), { sessionScanned: false, lock: { addressIndex: SESSION_INDEX } });
    await ready();
    const exported = (screen.getByLabelText("PSBT (base64)") as HTMLTextAreaElement).value;
    expect(raw(exported).outputs[0]!.bip32Derivation![0]![1].path.slice(-2)).toEqual([0, SESSION_INDEX]);
    cleanup();
    // A stored index that does not derive to the address (or is not a whole non-hardened index, as a corrupt record may hold) is ignored: the scan's is used
    for (const bad of [SESSION_INDEX + 1, -1, 2.5, 0x80000000, 2 ** 40]) {
      await show(scenario(), { lock: { addressIndex: bad } });
      await ready();
      const out = raw((screen.getByLabelText("PSBT (base64)") as HTMLTextAreaElement).value).outputs[0]!;
      expect(out.bip32Derivation![0]![1].path.slice(-2)).toEqual([0, SESSION_INDEX]);
      cleanup();
    }
    // Neither stored nor scanned: not signable here, never a wrong derivation
    await show(scenario(), { sessionScanned: false });
    await waitFor(() => expect(screen.getByTestId("pj-receive-sign-error")).toBeTruthy());
    expect(screen.getByTestId("pj-receive-sign-retry")).toBeTruthy();
  });

  it("a missing master fingerprint says so, with no Try again", async () => {
    const s = scenario();
    pj.loaded.add("w1");
    const i = input(s);
    pj.input.mockResolvedValue({ ...i, wallet: { ...i.wallet!, key: { ...KEY, fingerprint: null } } });
    pj.receives = [{ lock: lock(s), screen: "sign" }];
    render(<ReceiveSign id="r1" />);
    await waitFor(() => expect(screen.getByTestId("pj-receive-sign-error").textContent).toContain("master fingerprint"));
    expect(screen.queryByTestId("pj-receive-sign-retry")).toBeNull();
    // No retry can help: the session ends once, the message stays
    expect(pj.stop).toHaveBeenCalledTimes(1);
    expect(pj.stop).toHaveBeenCalledWith("r1", "other");
    setReceives([lock(s, { state: "fallback", sent: "original", endKind: "stopped" })]);
    expect(screen.getByTestId("pj-receive-sign-error")).toBeTruthy();
    expect(pj.stop).toHaveBeenCalledTimes(1);
  });

  it("a fractional fee rate (Electrum backends give one decimal) still checks: the limit is whole sats, rounded up like the library's fee", async () => {
    // 68 vB x 12.3 = 836.4: the library charges 837, a floor of 836 would refuse its own proposal
    await show(scenario(), { maxFeeRate: 12.3 });
    await ready();
    expect(preSignCheck).toHaveBeenCalledWith(expect.any(String), expect.anything(), expect.anything(), expect.any(String), 837);
    expect(screen.getByTestId("pj-receive-amounts").textContent).toContain("100 sats (limit 837)");
    expect(pj.stop).not.toHaveBeenCalled();
  });

  it("a coin whose value in the wallet differs is refused as inputs", async () => {
    await show(scenario(), { coinValue: COIN - 1 });
    await waitFor(() => expect(screen.getByTestId("pj-receive-refused").textContent).toContain("The coins spent are different."));
    expect(rebuildForReceive).not.toHaveBeenCalled();
  });

  it("\"My device refused this\" switches to the compatibility copy and remembers it with the wallet's signer answer", async () => {
    const s = await show();
    await ready();
    const exported = () => (screen.getByLabelText("PSBT (base64)") as HTMLTextAreaElement).value;
    const plain = exported();
    expect(keysOf(raw(plain).inputs[1]!)).toEqual(["witnessUtxo"]);
    fireEvent.click(screen.getByTestId("pj-receive-refused-link"));
    expect(screen.getByTestId("pj-receive-compat").textContent).toBe("Some devices refuse a transaction with inputs from another wallet. Try the compatibility copy, or receive without Payjoin.");
    expect(exported()).toBe(compatibilityCopy(plain, s.original.originalPsbtB64));
    expect(raw(exported()).inputs[1]!.finalScriptWitness).toBeDefined();
    expect(localStorage.getItem("ami-signer-compat-w1")).toBe("1");
    // Next time: the compatibility copy from the start
    cleanup();
    render(<ReceiveSign id="r1" />);
    await ready();
    expect(exported()).toBe(compatibilityCopy(plain, s.original.originalPsbtB64));
    expect(screen.queryByTestId("pj-receive-refused-link")).toBeNull();
  });

  it("a valid signed copy goes to submitSigned (the engine's recvFinalize) as to_sign plus the own finals, sender inputs bare", async () => {
    const s = await show();
    await ready();
    const exported = (screen.getByLabelText("PSBT (base64)") as HTMLTextAreaElement).value;
    // The device's answer: the own input signed; a placeholder final left on the sender's input must not go on
    const signed = fromB64(compatibilityCopy(exported, s.original.originalPsbtB64));
    expect(signed.sign(RMASTER as unknown as Parameters<btc.Transaction["sign"]>[0])).toBe(1);
    const payload = toBase64(signed.toPSBT(0));
    fireEvent.change(screen.getByTestId("psbt-signed-input"), { target: { value: payload } });
    fireEvent.click(screen.getByTestId("psbt-check"));
    fireEvent.click(screen.getByTestId("psbt-continue"));
    await waitFor(() => expect(pj.submit).toHaveBeenCalledTimes(1));
    const [id, b64] = pj.submit.mock.calls[0]!;
    expect(id).toBe("r1");
    const expected = checkReceiveSign(s.toSign, payload, s.ownOutpoint);
    expect(expected.ok && b64 === expected.finalizedB64).toBe(true);
    const p = raw(b64);
    expect(keysOf(p.inputs[0]!)).toEqual(["finalScriptWitness", "witnessUtxo"]);
    expect(keysOf(p.inputs[1]!)).toEqual(["witnessUtxo"]);
    expect(fromB64(b64).id).toBe(fromB64(s.toSign).id);
  });

  it("a copy that is not the same transaction is refused in plain words, nothing submitted", async () => {
    const s = await show();
    await ready();
    fireEvent.change(screen.getByTestId("psbt-signed-input"), { target: { value: scenario({ lockTime: 1 }).toSign } });
    fireEvent.click(screen.getByTestId("psbt-check"));
    expect(screen.getByTestId("psbt-mismatch").textContent).toContain("The locktime changed.");
    expect(screen.queryByTestId("psbt-continue")).toBeNull();
    expect(pj.submit).not.toHaveBeenCalled();
    void s;
  });

  it("Review Focus 2: wallet not loaded shows \"Open this wallet to sign\" while the countdown keeps running; opening it continues", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(T0);
    const s = await show(scenario(), { loaded: false });
    expect(screen.getByTestId("pj-receive-sign-open").textContent).toBe("Open this wallet to sign");
    expect(screen.getByTestId("sign-countdown").textContent).toBe("Sign within 12:34");
    act(() => { vi.advanceTimersByTime(65_000); });
    expect(screen.getByTestId("sign-countdown").textContent).toBe("Sign within 11:29");
    expect(pj.input).not.toHaveBeenCalled();
    expect(screen.getByTestId("pj-receive-without")).toBeTruthy();
    // The wallet view opens (registerReceiveWallet): the screen prepares the signature
    act(() => { pj.loaded.add("w1"); for (const f of pj.walletListeners) f(); });
    vi.useRealTimers();
    await ready();
    expect(pj.input).toHaveBeenCalledWith("r1");
    void s;
  });

  it("renders nothing once the session moved past sign", async () => {
    const s = await show();
    await ready();
    setReceives([lock(s, { state: "posting" })]);
    expect(screen.queryByTestId("pj-receive-sign")).toBeNull();
  });
});
