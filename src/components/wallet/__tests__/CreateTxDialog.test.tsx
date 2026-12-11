// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import * as btc from "@scure/btc-signer";
import { HDKey } from "@scure/bip32";
import { bytesToHex } from "@/lib/bitcoin/hex";
import type { CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
vi.mock("@/context/NetworkContext", () => ({
  useNetwork: () => ({ network: "signet", config: { mempoolBaseUrl: "https://mempool.space/signet/api" }, apiReady: true }),
}));

// Test-only master key: plays the hardware signer.
const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
const FP = MASTER.fingerprint.toString(16).padStart(8, "0");
const ACCOUNT = MASTER.derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: ACCOUNT.publicKey!, chainCode: ACCOUNT.chainCode!, depth: 3, index: ACCOUNT.index, parentFingerprint: ACCOUNT.parentFingerprint }).publicExtendedKey;
const NET = btc.TEST_NETWORK;
const addr = (chain: number, i: number) => btc.p2wpkh(ACCOUNT.deriveChild(chain).deriveChild(i).publicKey!, NET).address!;

const fundTx = new btc.Transaction({ allowUnknownInputs: true });
fundTx.addOutputAddress(addr(0, 0), 100_000n, NET);
fundTx.addInput({ txid: new Uint8Array(32).fill(1), index: 0, finalScriptSig: new Uint8Array([0x51]) });
const FUND_HEX = bytesToHex(fundTx.toBytes(true, false));
const FUND_ID = btc.Transaction.fromRaw(fundTx.toBytes(true, false), { allowUnknownInputs: true }).id;

const getAddressUtxos = vi.fn(async () => [{ txid: FUND_ID, vout: 0, value: 100_000, status: { confirmed: true } }]);
const getRecommendedFees = vi.fn(async () => ({ fastestFee: 10 }));
/** Change address #1 was used by another wallet since the scan */
const getAddress = vi.fn(async (a: string) => ({ chain_stats: { tx_count: a === addr(1, 1) ? 1 : 0 }, mempool_stats: { tx_count: 0 } }));
vi.mock("@/lib/api/client", () => ({
  createApiClient: () => ({ getRecommendedFees, getAddressUtxos, getTxHex: async () => FUND_HEX, getAddress }),
}));
vi.mock("@/hooks/useWalletAnalysis", () => ({ fetchTipHeight: async () => 250_000 }));
/** Open Payjoin sessions (none unless a test sets some) */
const pjSessions = vi.hoisted(() => ({ list: [] as { lock: Record<string, unknown>; screen: string }[], receives: [] as { lock: Record<string, unknown>; screen: string }[] }));
vi.mock("@/hooks/usePayjoinSessions", () => ({ usePayjoinSessions: () => ({ sessions: pjSessions.list, receives: pjSessions.receives }) }));

/** The wallet lock's state, as fingerprint-memory and the bookmarks see it */
const lock = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/backup/wallet-vault", async (orig) => ({ ...(await orig<typeof import("@/lib/backup/wallet-vault")>()), isLockOn: () => lock.on }));

import { CreateTxDialog } from "../CreateTxDialog";
import { placeholderFor } from "@/lib/backup/wallet-vault";
import { fingerprintStorageKey, forgetFingerprint } from "@/lib/wallet/fingerprint-memory";

afterEach(() => { cleanup(); localStorage.clear(); forgetFingerprint(TPUB); lock.on = false; });

const RECIPIENT = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const plan = {
  selected: [{ utxo: { txid: FUND_ID, vout: 0, value: 100_000, status: { confirmed: true } }, address: addr(0, 0), hints: [] }],
  inputTotal: 100_000, paymentAmount: 60_000, fee: 1_410, change: 38_590, absorbed: 0, absorbsChange: false, vsize: 141,
} as unknown as CoinSelectionPlan;
const info = (chain: 0 | 1, index: number, txs: number) => ({
  derived: { path: `${chain}/${index}`, address: addr(chain, index), isChange: chain === 1, index },
  addressData: { chain_stats: { tx_count: txs }, mempool_stats: { tx_count: 0 } }, txs: [], utxos: [],
}) as unknown as WalletAddressInfo;
const infos = [info(0, 0, 1), info(1, 0, 2), info(1, 1, 0)];

function open(query: string, onSigned = vi.fn(), p = plan) {
  render(<CreateTxDialog plan={p} recipient={RECIPIENT} amount={60_000} query={query} scriptType="p2wpkh" infos={infos} onSigned={onSigned} onClose={() => {}} />);
  return onSigned;
}

async function clickBuild() {
  const build = screen.getByTestId("create-tx-build") as HTMLButtonElement;
  await waitFor(() => expect(build.disabled).toBe(false));
  fireEvent.click(build);
}

async function buildAndCopy(): Promise<string> {
  await clickBuild();
  await screen.findByTestId("psbt-tab-copy");
  fireEvent.click(screen.getByTestId("psbt-tab-copy"));
  return (screen.getByLabelText("PSBT (base64)") as HTMLTextAreaElement).value;
}

describe("CreateTxDialog", () => {
  it("refuses a plan holding a coin locked by an open Payjoin session", async () => {
    pjSessions.list = [{ lock: { state: "waiting", outpoints: [`${FUND_ID}:0`] }, screen: "waiting" }];
    try {
      open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`);
      expect(screen.getByTestId("create-tx-locked").textContent).toMatch(/in a Payjoin payment in progress/);
      expect((screen.getByTestId("create-tx-build") as HTMLButtonElement).disabled).toBe(true);
    } finally {
      pjSessions.list = [];
    }
  });

  it("a coin a Payjoin receive reserved (picked by hand) is allowed, with the warning: Create stays available", async () => {
    pjSessions.receives = [{ lock: { role: "receive", state: "sign", reservedOutpoint: `${FUND_ID}:0` }, screen: "sign" }];
    try {
      open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`);
      expect(screen.getByTestId("create-tx-receive-coin").textContent).toBe("Spending this coin ends the Payjoin. The sender's normal payment can still arrive.");
      expect(screen.queryByTestId("create-tx-locked")).toBeNull();
      await waitFor(() => expect((screen.getByTestId("create-tx-build") as HTMLButtonElement).disabled).toBe(false));
    } finally {
      pjSessions.receives = [];
    }
  });

  it("warns when the fee pays below 1 sat/vB", async () => {
    const low = { ...plan, fee: 71, change: 39_929 } as CoinSelectionPlan;
    getRecommendedFees.mockResolvedValueOnce({ fastestFee: 4 });
    open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`, vi.fn(), low);
    expect(screen.getByText("Below 1 sat/vB: the broadcast may be rejected, and some nodes will not relay it.")).toBeTruthy();
    cleanup();
    open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`);
    expect(screen.queryByText("Below 1 sat/vB: the broadcast may be rejected, and some nodes will not relay it.")).toBeNull();
  });

  it("shows the rate the fee actually pays: a changeless plan's leftover included, and warns on that rate", async () => {
    // Asked 5 sat/vB on 141 vB (705 sats); no change, so 1,305 sats of leftover go to miners too.
    const changeless = { ...plan, fee: 2_010, change: 0, absorbed: 1_305, absorbsChange: true, vsize: 141 - 31 } as CoinSelectionPlan;
    getRecommendedFees.mockResolvedValueOnce({ fastestFee: 4 });
    open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`, vi.fn(), changeless);
    expect(screen.getByText("2,010 sats (18.3 sat/vB)")).toBeTruthy();
    expect(await screen.findByText(/The fee rate \(18.3 sat\/vB\) is 4.6x the fastest estimate/)).toBeTruthy();
  });

  it("shows the spending warning without blocking the primary button", async () => {
    open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`);
    expect(screen.getByTestId("spending-warning-low")).toBeTruthy();
    const build = screen.getByTestId("create-tx-build") as HTMLButtonElement;
    await waitFor(() => expect(build.disabled).toBe(false));
  });

  it("reviews, builds, and accepts only the signed copy of the same transaction", async () => {
    const onSigned = open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`);
    expect(screen.getByTestId("create-tx-recipient").textContent).toBe(RECIPIENT);
    // Change goes to the first unused change address (#0 is used)
    expect(screen.getByText("38,590 sats to change address #1")).toBeTruthy();
    // Known from the descriptor: shown read-only, editable on request
    expect(screen.queryByTestId("create-tx-fingerprint")).toBeNull();
    expect(screen.getByTestId("create-tx-fingerprint-known").textContent).toBe(FP);

    const b64 = await buildAndCopy();
    const unsigned = btc.Transaction.fromPSBT(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
    expect(unsigned.fee).toBe(1_410n);
    // #1 turned out used on the backend: change goes to #2
    const outs = Array.from({ length: unsigned.outputsLength }, (_, i) => unsigned.getOutput(i));
    expect(outs.some(o => bytesToHex(o.script!) === bytesToHex(btc.p2wpkh(ACCOUNT.deriveChild(1).deriveChild(2).publicKey!, NET).script))).toBe(true);

    // The unsigned copy: not signed yet
    fireEvent.change(screen.getByTestId("psbt-signed-input"), { target: { value: b64 } });
    fireEvent.click(screen.getByTestId("psbt-check"));
    expect(await screen.findByText(/not fully signed yet/)).toBeTruthy();

    // Signed by the "device": matches, and goes on to the normal analysis and broadcast
    const signed = btc.Transaction.fromPSBT(unsigned.toPSBT());
    signed.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0]);
    const signedB64 = btoa(String.fromCharCode(...signed.toPSBT()));
    fireEvent.change(screen.getByTestId("psbt-signed-input"), { target: { value: signedB64 } });
    fireEvent.click(screen.getByTestId("psbt-check"));
    fireEvent.click(await screen.findByTestId("psbt-continue"));
    expect(onSigned).toHaveBeenCalledWith(signedB64);
  });

  it("asks for the master fingerprint of a bare xpub, with the guessed path editable", async () => {
    open(TPUB);
    expect((screen.getByTestId("create-tx-path") as HTMLInputElement).value).toBe("m/84'/1'/0'");
    const build = screen.getByTestId("create-tx-build") as HTMLButtonElement;
    expect(build.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("create-tx-fingerprint"), { target: { value: FP } });
    await waitFor(() => expect(build.disabled).toBe(false));
    const b64 = await buildAndCopy();
    const signed = btc.Transaction.fromPSBT(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
    expect(signed.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0])).toBe(1);
  });

  it("makes the fingerprint of a bare xpub a labelled required step, validated to 8 hex characters", async () => {
    open(TPUB);
    const input = screen.getByTestId("create-tx-fingerprint") as HTMLInputElement;
    const build = screen.getByTestId("create-tx-build") as HTMLButtonElement;
    expect(screen.getByLabelText("Master fingerprint (required)")).toBe(input);
    expect(input.getAttribute("aria-required")).toBe("true");
    expect(screen.getByText(/Your signing device needs it to recognize its own coins/)).toBeTruthy();
    expect(screen.getByText(/Coldcard: Advanced > View Identity/)).toBeTruthy();
    // The field says why the button is disabled
    const hint = document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(hint.textContent).toMatch(/8 characters, 0-9 and a-f/);
    fireEvent.change(input, { target: { value: "a1b2c3dz" } });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(hint.className).toMatch(/severity-critical/);
    expect(build.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "a1b2c3d" } });
    expect(build.disabled).toBe(true);
    fireEvent.change(input, { target: { value: FP.toUpperCase() } });
    expect(input.getAttribute("aria-invalid")).toBe("false");
    await waitFor(() => expect(build.disabled).toBe(false));
  });

  it("shows a fingerprint known from the descriptor read-only, with Edit opening the field prefilled", async () => {
    open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`);
    expect(screen.getByTestId("create-tx-fingerprint-known").textContent).toBe(FP);
    fireEvent.click(screen.getByTestId("create-tx-fingerprint-edit"));
    const input = screen.getByTestId("create-tx-fingerprint") as HTMLInputElement;
    expect(input.value).toBe(FP);
    fireEvent.change(input, { target: { value: "" } });
    expect((screen.getByTestId("create-tx-build") as HTMLButtonElement).disabled).toBe(true);
  });

  /** Fingerprint of every input's BIP32 derivation in an exported PSBT */
  const derivationFps = (b64: string) => {
    const tx = btc.Transaction.fromPSBT(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
    return Array.from({ length: tx.inputsLength }, (_, i) => tx.getInput(i).bip32Derivation!.map(([, d]) => d.fingerprint)).flat();
  };

  it("remembers a bare xpub's fingerprint under a hash only once the PSBT is built, and uses it next time", async () => {
    open(TPUB);
    fireEvent.change(screen.getByTestId("create-tx-fingerprint"), { target: { value: FP.toUpperCase() } });
    // Not on each keystroke
    expect(Object.keys(localStorage)).toEqual([]);
    await clickBuild();
    await screen.findByTestId("psbt-tab-copy");
    const keys = Object.keys(localStorage);
    expect(keys).toEqual([fingerprintStorageKey(TPUB)]);
    expect(keys[0]).toMatch(/^ami-fingerprint-[0-9a-f]{16}$/);
    // Never the raw xpub, as key or value
    expect(keys.some(k => k.includes(TPUB) || localStorage.getItem(k)!.includes(TPUB))).toBe(false);
    expect(localStorage.getItem(keys[0]!)).toBe(FP);
    cleanup();
    open(TPUB);
    expect(screen.queryByTestId("create-tx-fingerprint")).toBeNull();
    expect(screen.getByTestId("create-tx-fingerprint-known").textContent).toBe(FP);
    // The built PSBT carries the remembered fingerprint
    expect(derivationFps(await buildAndCopy())).toEqual([parseInt(FP, 16)]);
  });

  it("a descriptor's fingerprint wins over one remembered for the same xpub", () => {
    const desc = `wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`;
    localStorage.setItem(fingerprintStorageKey(TPUB), "deadbeef");
    localStorage.setItem(fingerprintStorageKey(desc), "deadbeef");
    open(desc);
    expect(screen.getByTestId("create-tx-fingerprint-known").textContent).toBe(FP);
  });

  it("keeps the fingerprint on the wallet bookmark when one exists, and drops the fallback entry", async () => {
    const bookmark = { input: TPUB, type: "wallet", grade: "B", score: 70, savedAt: 1, scriptType: "p2wpkh", network: "signet" };
    localStorage.setItem("bookmarks", JSON.stringify([bookmark]));
    localStorage.setItem(fingerprintStorageKey(TPUB), "deadbeef");
    open(TPUB);
    fireEvent.click(screen.getByTestId("create-tx-fingerprint-edit"));
    fireEvent.change(screen.getByTestId("create-tx-fingerprint"), { target: { value: FP } });
    await clickBuild();
    await screen.findByTestId("psbt-tab-copy");
    expect(JSON.parse(localStorage.getItem("bookmarks")!)[0].fingerprint).toBe(FP);
    expect(localStorage.getItem(fingerprintStorageKey(TPUB))).toBeNull();
    cleanup();
    open(TPUB);
    expect(screen.getByTestId("create-tx-fingerprint-known").textContent).toBe(FP);
  });

  it("with the wallet lock on, keeps the fingerprint in memory only, even for a locked bookmark", async () => {
    lock.on = true;
    const bookmark = { input: placeholderFor(TPUB), locked: true, type: "wallet", grade: "B", score: 70, savedAt: 1, scriptType: "p2wpkh", network: "signet" };
    localStorage.setItem("bookmarks", JSON.stringify([bookmark]));
    const before = localStorage.getItem("bookmarks");
    open(TPUB);
    fireEvent.change(screen.getByTestId("create-tx-fingerprint"), { target: { value: FP } });
    await clickBuild();
    await screen.findByTestId("psbt-tab-copy");
    expect(localStorage.getItem("bookmarks")).toBe(before);
    expect(Object.keys(localStorage).some(k => k.startsWith("ami-fingerprint-"))).toBe(false);
    cleanup();
    open(TPUB);
    expect(screen.getByTestId("create-tx-fingerprint-known").textContent).toBe(FP);
  });

  it("stops when a coin was spent since the scan", async () => {
    getAddressUtxos.mockResolvedValueOnce([]);
    open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`);
    await clickBuild();
    expect(await screen.findByText(/was spent or changed since the scan/)).toBeTruthy();
  });

  it("needs a confirm when the fee rate cannot be compared, and again when the warnings change", async () => {
    getRecommendedFees.mockRejectedValueOnce(new Error("offline"));
    open(`wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`);
    expect(await screen.findByText(/could not be compared/)).toBeTruthy();
    const build = screen.getByTestId("create-tx-build") as HTMLButtonElement;
    expect(build.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("create-tx-confirm"));
    expect(build.disabled).toBe(false);
  });
});
