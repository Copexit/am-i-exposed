// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, act, waitFor } from "@testing-library/react";
import { HDKey } from "@scure/bip32";
import type { ReceiveLock } from "@/lib/payjoin/store";
import type { ReceiveView } from "@/hooks/usePayjoinSessions";
import { receiveScreenOf } from "@/lib/payjoin/receive/machine";
import { walletKey, walletPayment } from "@/lib/wallet/psbt-builder";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
// The QR's value is what a payer's wallet reads
vi.mock("qrcode.react", () => ({ QRCodeSVG: ({ value }: { value: string }) => <div data-testid="qr" data-value={value} /> }));
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: async () => true }));
// The apps keep these keys in the encrypted store; here plain localStorage stands in for it
vi.mock("@/lib/platform", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform")>()),
  storage: {
    getItem: (k: string) => localStorage.getItem(k),
    setItem: (k: string, v: string) => localStorage.setItem(k, v),
    removeItem: (k: string) => localStorage.removeItem(k),
  },
}));
/** The sessions provider: receives as a tiny external store, actions recorded */
const pj = vi.hoisted(() => ({
  receives: [] as ReceiveView[],
  listeners: new Set<() => void>(),
  start: vi.fn<(p: { walletId: string; network: string; address: string; amount?: number }) => Promise<string>>(),
  stop: vi.fn<(id: string) => Promise<void>>(),
  gap: vi.fn<(walletId: string, network: string) => Promise<{ run: number; warn: boolean } | null>>(),
  shown: [] as string[],
}));
vi.mock("@/hooks/usePayjoinSessions", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (l: () => void) => { pj.listeners.add(l); return () => { pj.listeners.delete(l); }; };
  return {
    usePayjoinSessions: () => ({
      receives: useSyncExternalStore(subscribe, () => pj.receives), startReceive: pj.start, stopReceive: pj.stop, receiveGap: pj.gap,
      receiveRecord: async () => null, markReceiveSeen: async () => {},
    }),
    showingReceive: (id: string) => { pj.shown.push(id); return () => {}; },
    isReceiveClosed: () => false,
    // The wallet view is open (the status line reads it)
    hasReceiveWallet: () => true,
    receiveWalletsChanged: { get: () => 0, subscribe: () => () => {} },
  };
});
// receiveWalletRefresh's backend: phase 1 and the coin check, counted
const rf = vi.hoisted(() => ({ quick: vi.fn(), verify: vi.fn(), clients: [] as unknown[] }));
vi.mock("@/lib/wallet/refresh", async (orig) => ({ ...(await orig<typeof import("@/lib/wallet/refresh")>()), quickRefresh: rf.quick, verifyCoins: rf.verify }));
vi.mock("@/lib/api/client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api/client")>()),
  createApiClient: (...a: unknown[]) => { rf.clients.push(a); return {}; },
}));

import { PAYJOIN_USED_KEY, SECURE_LOCAL_PREFIXES } from "@/lib/platform";
import { getReceiveConsent, setReceiveConsent } from "@/lib/payjoin/receive/consent";
import { receiveWalletRefresh } from "@/lib/payjoin/receive/wallet-refresh";
import { NETWORK_CONFIG } from "@/lib/bitcoin/networks";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";

const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
const KEY = walletKey(`wpkh(${TPUB}/<0;1>/*)`, "p2wpkh");
const addr = (i: number) => walletPayment(KEY, 0, i).pay.address!;
const ADDR = addr(2);
const T0 = 1_700_000_000_000;

const lock = (over: Partial<ReceiveLock> = {}): ReceiveLock => ({
  role: "receive", id: "r1", network: "signet", walletId: "w1", address: ADDR, directory: "https://pj.example",
  uri: `bitcoin:${ADDR}?pj=https://pj.example/M1`, mailboxHash: "ab".repeat(32), state: "open",
  createdAt: T0, expiresAt: T0 + 86_400_000, updatedAt: T0, ...over,
});
const view = (l: ReceiveLock): ReceiveView => ({ lock: l, screen: receiveScreenOf(l) });
const setReceives = (r: ReceiveView[]) => act(() => { pj.receives = r; for (const l of pj.listeners) l(); });

async function load(desktop = true) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_DESKTOP", desktop ? "1" : "");
  return (await import("../payjoin/receive/ReceivePayjoin")).ReceivePayjoin;
}
async function show(over: { amount?: number; address?: string } = {}) {
  const ReceivePayjoin = await load();
  const hidePlain = vi.fn();
  render(<ReceivePayjoin walletId="w1" network="signet" address={over.address ?? ADDR} amount={over.amount} hidePlain={hidePlain} />);
  return { hidePlain };
}
const toggle = () => fireEvent.click(screen.getByTestId("pj-receive-switch"));
const ready = (signer = "ledger") => { localStorage.setItem("ami-payjoin-receive-w1", "1"); localStorage.setItem("ami-signer-w1", signer); };

beforeEach(() => {
  pj.start.mockReset().mockResolvedValue("r1");
  pj.stop.mockReset().mockResolvedValue(undefined);
  pj.gap.mockReset().mockResolvedValue({ run: 0, warn: false });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); localStorage.clear(); pj.receives = []; pj.shown = []; });

describe("ReceivePayjoin", () => {
  it("the switch opens the consent once (section 10, with the GitHub line); its answer is kept per wallet", async () => {
    await show({ amount: 120_000 });
    toggle();
    const consent = screen.getByTestId("pj-receive-consent");
    expect(consent.textContent).toContain("Receive with Payjoin");
    expect(consent.textContent).toContain("one coin from this wallet may join the payment");
    expect(consent.textContent).toContain("Freeze any coin you do not want a sender to see.");
    expect(consent.textContent).toContain("never more than spending that coin would cost at today's fast rate");
    expect(consent.textContent).toContain("a relay keeps your IP address from the server that holds the messages");
    expect(consent.textContent).toContain("downloaded from GitHub (raw.githubusercontent.com), which sees your IP address");
    expect(consent.textContent).toContain("Your signing device has 15 minutes to sign");
    expect(consent.textContent).toContain("the payment arrives as a normal payment");
    // Not now: nothing kept, nothing started
    fireEvent.click(screen.getByTestId("pj-receive-decline"));
    expect(getReceiveConsent("w1")).toBe(false);
    toggle();
    fireEvent.click(screen.getByTestId("pj-receive-accept"));
    expect(localStorage.getItem("ami-payjoin-receive-w1")).toBe("1");
    // No signer answer yet: asked, then the session starts
    expect(screen.getByTestId("payjoin-signer")).toBeTruthy();
    expect(screen.getByText("Receive normally instead")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ledger" }));
    expect(pj.start).toHaveBeenCalledWith({ walletId: "w1", network: "signet", address: ADDR, amount: 120_000 });
    cleanup();
    pj.start.mockClear();
    await show();
    toggle();
    expect(screen.queryByTestId("pj-receive-consent")).toBeNull();
    expect(screen.queryByTestId("payjoin-signer")).toBeNull();
    expect(pj.start).toHaveBeenCalledWith({ walletId: "w1", network: "signet", address: ADDR });
  });

  it("Trezor or BitBox02 cannot turn it on", async () => {
    ready("trezor");
    await show();
    toggle();
    expect(screen.getByTestId("pj-receive-notice").textContent).toBe("This device cannot sign Payjoin transactions.");
    expect(screen.getByTestId("pj-receive-switch").getAttribute("aria-checked")).toBe("false");
    cleanup();
    localStorage.removeItem("ami-signer-w1");
    await show();
    toggle();
    fireEvent.click(screen.getByRole("button", { name: "BitBox02" }));
    expect(screen.getByTestId("pj-receive-notice").textContent).toBe("This device cannot sign Payjoin transactions.");
    expect(pj.start).not.toHaveBeenCalled();
  });

  it("\"Connecting to a Payjoin server...\" and no QR until openedAt; then the QR is the session's URI and the plain QR stays hidden", async () => {
    ready();
    const { hidePlain } = await show();
    toggle();
    expect(screen.getByTestId("pj-receive-connecting").textContent).toBe("Connecting to a Payjoin server...");
    expect(screen.queryByTestId("qr")).toBeNull();
    expect(hidePlain).toHaveBeenLastCalledWith(true);
    await waitFor(() => expect(pj.start).toHaveBeenCalled());
    await setReceives([view(lock())]);
    expect(screen.getByTestId("pj-receive-connecting")).toBeTruthy();
    expect(screen.queryByTestId("qr")).toBeNull();
    await setReceives([view(lock({ openedAt: T0 + 5000 }))]);
    expect(screen.queryByTestId("pj-receive-connecting")).toBeNull();
    expect(screen.getByTestId("qr").getAttribute("data-value")).toBe(`bitcoin:${ADDR}?pj=https://pj.example/M1`);
    expect(screen.getByText(/^Payjoin on\. Valid until /)).toBeTruthy();
    expect(screen.getByText("Waiting for the sender. Keep am-i.exposed open while they pay.")).toBeTruthy();
    expect(hidePlain).toHaveBeenLastCalledWith(true);
    // The screen is up: no OS notification for this session
    expect(pj.shown).toContain("r1");
    fireEvent.click(screen.getByTestId("pj-receive-stop"));
    expect(pj.stop).toHaveBeenCalledWith("r1");
  });

  it("the sixth session is refused with the cap copy (before the runner, and when the runner refuses)", async () => {
    ready();
    pj.receives = [3, 4, 5, 6, 7].map((i) => view(lock({ id: `o${i}`, address: addr(i), openedAt: T0 })));
    // An ended session does not count
    pj.receives.push(view(lock({ id: "e", address: addr(8), state: "ended", endKind: "stopped" })));
    await show();
    toggle();
    expect(screen.getByTestId("pj-receive-notice").textContent).toBe("5 Payjoin requests are already open for this wallet. Stop one or wait for a payment.");
    expect(pj.start).not.toHaveBeenCalled();
    cleanup();
    pj.receives = [];
    pj.start.mockRejectedValueOnce(new Error("too-many-sessions"));
    await show();
    toggle();
    expect((await screen.findByTestId("pj-receive-notice")).textContent).toContain("5 Payjoin requests are already open");
  });

  it("the gap warning shows at 20, only on a device that used Payjoin", async () => {
    pj.gap.mockResolvedValue({ run: 20, warn: true });
    await show();
    await act(async () => {});
    expect(pj.gap).not.toHaveBeenCalled();
    expect(screen.queryByTestId("pj-receive-gap")).toBeNull();
    cleanup();
    localStorage.setItem(PAYJOIN_USED_KEY, "1");
    await show();
    expect((await screen.findByTestId("pj-receive-gap")).textContent).toBe(
      "20 addresses handed out in a row have not been paid yet. Wallets that scan with a gap of 20 may not find later payments; am-i.exposed scans this wallet with a larger gap.",
    );
    expect(pj.gap).toHaveBeenCalledWith("w1", "signet");
    cleanup();
    pj.gap.mockResolvedValue({ run: 19, warn: false });
    await show();
    await act(async () => {});
    expect(screen.queryByTestId("pj-receive-gap")).toBeNull();
  });

  it("unreachable servers and a changed key fall back to the plain QR", async () => {
    ready();
    pj.receives = [view(lock({ state: "ended", endKind: "unreachable" }))];
    let { hidePlain } = await show();
    expect(screen.getByTestId("pj-receive-notice").textContent).toBe("Payjoin servers cannot be reached right now. This request works as a normal payment.");
    expect(screen.queryByTestId("qr")).toBeNull();
    expect(hidePlain).toHaveBeenLastCalledWith(false);
    // A new request gets a new address: no second session for this one
    expect((screen.getByTestId("pj-receive-switch") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    pj.receives = [view(lock({ state: "ended", endKind: "key-rejected" }))];
    ({ hidePlain } = await show());
    expect(screen.getByTestId("pj-receive-notice").textContent).toBe("The Payjoin server's key changed. Update the app or try again later. This request works as a normal payment.");
    expect(hidePlain).toHaveBeenLastCalledWith(false);
    cleanup();
    // No key source worked: nothing was created, the plain QR is back
    pj.receives = [];
    pj.start.mockRejectedValueOnce(new Error("no-ohttp-keys"));
    ({ hidePlain } = await show());
    toggle();
    expect((await screen.findByTestId("pj-receive-notice")).textContent).toContain("Payjoin servers cannot be reached right now.");
    expect(hidePlain).toHaveBeenLastCalledWith(false);
  });

  it("starting ends once the session showed or the start resolved: a record removed later never brings back \"Connecting...\"", async () => {
    ready();
    // Seen first (the start still pending)
    pj.start.mockReturnValue(new Promise<string>(() => {}));
    let { hidePlain } = await show();
    toggle();
    expect(screen.getByTestId("pj-receive-connecting")).toBeTruthy();
    await setReceives([view(lock())]);
    await setReceives([]);
    expect(screen.queryByTestId("pj-receive-connecting")).toBeNull();
    expect(screen.getByTestId("pj-receive-switch").getAttribute("aria-checked")).toBe("false");
    expect(hidePlain).toHaveBeenLastCalledWith(false);
    cleanup();
    // Resolved first (the record already gone when the list updates)
    pj.start.mockResolvedValue("r1");
    ({ hidePlain } = await show());
    toggle();
    await waitFor(() => expect(screen.queryByTestId("pj-receive-connecting")).toBeNull());
    expect(hidePlain).toHaveBeenLastCalledWith(false);
  });

  it("an address already given out gets its own copy (reopen Receive), not \"unreachable\"", async () => {
    ready();
    pj.start.mockRejectedValueOnce(new Error("address-given"));
    await show();
    toggle();
    expect((await screen.findByTestId("pj-receive-notice")).textContent).toBe(
      "This address was already given out for a Payjoin request. Close Receive and open it again for a new address.",
    );
  });

  it("on the website: the switch shows and the consent also says the session key stays in this browser for up to 24 h", async () => {
    const ReceivePayjoin = await load(false);
    render(<ReceivePayjoin walletId="w1" network="signet" address={ADDR} hidePlain={() => {}} />);
    toggle();
    const consent = screen.getByTestId("pj-receive-consent");
    expect(consent.textContent).toContain("session key is stored unencrypted in this browser until the request ends. It works for at most 24 hours");
    // Not mainnet: no experimental warning, Turn on as in the apps
    expect(screen.queryByTestId("pj-receive-experimental-warning")).toBeNull();
    fireEvent.click(screen.getByTestId("pj-receive-accept"));
    expect(getReceiveConsent("w1")).toBe(true);
  });

  it("on the website on mainnet: the experimental warning as for sending, Turn on only once it is confirmed", async () => {
    const ReceivePayjoin = await load(false);
    localStorage.setItem("ami-signer-w1", "ledger");
    render(<ReceivePayjoin walletId="w1" network="mainnet" address={ADDR} hidePlain={() => {}} />);
    toggle();
    expect(screen.getByTestId("pj-receive-experimental-warning").textContent).toContain("Payjoin receiving on the website is experimental. Try it on testnet4 or signet first");
    const accept = screen.getByTestId("pj-receive-accept") as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    fireEvent.click(accept);
    expect(pj.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pj-receive-confirm-experimental"));
    expect(accept.disabled).toBe(false);
    fireEvent.click(accept);
    expect(pj.start).toHaveBeenCalledWith({ walletId: "w1", network: "mainnet", address: ADDR });
  });

  it("on the website on mainnet the warning comes back on every turn-on, also with the consent kept", async () => {
    ready();
    const ReceivePayjoin = await load(false);
    render(<ReceivePayjoin walletId="w1" network="mainnet" address={ADDR} hidePlain={() => {}} />);
    toggle();
    // Only the warning (the consent lines were accepted before)
    expect(screen.getByTestId("pj-receive-consent").textContent).not.toContain("Freeze any coin");
    const accept = screen.getByTestId("pj-receive-accept") as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("pj-receive-decline"));
    expect(screen.queryByTestId("pj-receive-experimental-warning")).toBeNull();
    toggle();
    // Asked again, unticked
    expect((screen.getByTestId("pj-receive-confirm-experimental") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByTestId("pj-receive-confirm-experimental"));
    fireEvent.click(screen.getByTestId("pj-receive-accept"));
    expect(pj.start).toHaveBeenCalledWith({ walletId: "w1", network: "mainnet", address: ADDR });
  });

  it("on the website: an outdated engine has its own copy; a changed key says to reload the page", async () => {
    ready();
    pj.start.mockRejectedValueOnce(Object.assign(new Error("engine-outdated"), { kind: "unsupported" }));
    const ReceivePayjoin = await load(false);
    render(<ReceivePayjoin walletId="w1" network="signet" address={ADDR} hidePlain={() => {}} />);
    toggle();
    expect((await screen.findByTestId("pj-receive-notice")).textContent).toBe("This version of the site cannot receive with Payjoin yet. Reload the page later. This request works as a normal payment.");
    cleanup();
    pj.receives = [view(lock({ state: "ended", endKind: "key-rejected" }))];
    render(<ReceivePayjoin walletId="w1" network="signet" address={ADDR} hidePlain={() => {}} />);
    expect(screen.getByTestId("pj-receive-notice").textContent).toBe("The Payjoin server's key changed. Reload the page or try again later. This request works as a normal payment.");
  });

  it("in the apps: no website line and no website warning, even on mainnet", async () => {
    const ReceivePayjoin = await load(true);
    render(<ReceivePayjoin walletId="w1" network="mainnet" address={ADDR} hidePlain={() => {}} />);
    toggle();
    expect(screen.getByTestId("pj-receive-consent").textContent).not.toContain("in this browser");
    expect(screen.queryByTestId("pj-receive-experimental-warning")).toBeNull();
    expect((screen.getByTestId("pj-receive-accept") as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("Receive screen with the Payjoin slot", () => {
  async function screenWith(address?: string) {
    const ReceivePayjoin = await load();
    const { ReceiveScreen } = await import("../receive/ReceiveScreen");
    render(<ReceiveScreen walletId="w1" network="signet" walletKey={KEY} infos={[]} onClose={() => {}} address={address}
      payjoinSlot={({ address: a, amount, hidePlain }) => <ReceivePayjoin walletId="w1" network="signet" address={a} amount={amount} hidePlain={hidePlain} />} />);
    return (await screen.findByTestId("receive-address")).textContent;
  }

  it("a running session replaces the plain QR and fixes the amount; ended, the plain QR is back", async () => {
    pj.receives = [view(lock({ openedAt: T0 }))];
    expect(await screenWith(ADDR)).toBe(ADDR);
    await waitFor(() => expect(screen.getAllByTestId("qr").map((q) => q.getAttribute("data-value"))).toEqual([`bitcoin:${ADDR}?pj=https://pj.example/M1`]));
    expect((screen.getByTestId("receive-amount") as HTMLInputElement).readOnly).toBe(true);
    await setReceives([view(lock({ openedAt: T0, state: "ended", endKind: "unreachable" }))]);
    await waitFor(() => expect(screen.getAllByTestId("qr").map((q) => q.getAttribute("data-value"))).toEqual([`bitcoin:${ADDR}`]));
    expect((screen.getByTestId("receive-amount") as HTMLInputElement).readOnly).toBe(false);
  });

  it("a session that was paid: the outcome replaces the plain QR, and the switch says why it is off (a new address)", async () => {
    const ORIG = "02000000000000000000";
    pj.receives = [view(lock({ openedAt: T0, state: "received-plain", originalTx: ORIG, sent: "original", reservedOutpoint: `${"c".repeat(64)}:0`, paidBy: "e".repeat(64) }))];
    expect(await screenWith(ADDR)).toBe(ADDR);
    await waitFor(() => expect(screen.getByText("Received without Payjoin.")).toBeTruthy());
    expect(screen.queryAllByTestId("qr")).toEqual([]);
    expect((screen.getByTestId("pj-receive-switch") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("pj-receive-new-address").textContent).toBe("A new Payjoin request needs a new address. Close Receive and open it again.");
    cleanup();
    // The sender ignored pj (no Original): paid all the same, no plain QR inviting a second payment
    pj.receives = [view(lock({ openedAt: T0, state: "received-plain", paidBy: "e".repeat(64) }))];
    await screenWith(ADDR);
    await waitFor(() => expect(screen.getByText("The sender sent a normal payment, without Payjoin.")).toBeTruthy());
    expect(screen.queryAllByTestId("qr")).toEqual([]);
  });

  it("after an automatic stop (a refused proposal moves to fallback): no session QR, no \"Payjoin on\", no Stop; the status line instead", async () => {
    pj.receives = [view(lock({ openedAt: T0, state: "fallback", originalTx: "0200", sent: "original", reservedOutpoint: `${"c".repeat(64)}:0`, endKind: "stopped" }))];
    expect(await screenWith(ADDR)).toBe(ADDR);
    await waitFor(() => expect(screen.getByTestId("pj-receive-status").textContent).toBe("Broadcasting the sender's normal payment..."));
    expect(screen.queryAllByTestId("qr")).toEqual([]);
    expect(screen.queryByText(/Payjoin on\./)).toBeNull();
    expect(screen.queryByTestId("pj-receive-stop")).toBeNull();
    await setReceives([view(lock({ openedAt: T0, state: "confirming", originalTx: "0200", sent: "original", reservedOutpoint: `${"c".repeat(64)}:0`, endKind: "stopped", watching: "e".repeat(64) }))]);
    expect(screen.getByTestId("pj-receive-status").textContent).toBe("Payment seen. Waiting for 1 confirmation.");
    expect(screen.queryAllByTestId("qr")).toEqual([]);
    // Confirming without a Stop: still no Stop (it would only mark the session)
    await setReceives([view(lock({ openedAt: T0, state: "confirming", originalTx: "0200", sent: "original", reservedOutpoint: `${"c".repeat(64)}:0`, watching: "e".repeat(64) }))]);
    expect(screen.queryByTestId("pj-receive-stop")).toBeNull();
  });

  it("a new address starts its session with its external index (the signer derives it even past the scanned range)", async () => {
    ready();
    const ReceivePayjoin = await load();
    const { ReceiveScreen } = await import("../receive/ReceiveScreen");
    render(<ReceiveScreen walletId="w1" network="signet" walletKey={KEY} infos={[]} onClose={() => {}}
      payjoinSlot={({ address: a, addressIndex, hidePlain }) => <ReceivePayjoin walletId="w1" network="signet" address={a} addressIndex={addressIndex} hidePlain={hidePlain} />} />);
    expect((await screen.findByTestId("receive-address")).textContent).toBe(addr(0));
    toggle();
    expect(pj.start).toHaveBeenCalledWith({ walletId: "w1", network: "signet", address: addr(0), addressIndex: 0 });
  });

  it("opened for a session (from the pill): its address, not a new one", async () => {
    pj.receives = [view(lock({ address: addr(9), uri: `bitcoin:${addr(9)}?pj=x`, openedAt: T0 }))];
    expect(await screenWith(addr(9))).toBe(addr(9));
    await waitFor(() => expect(screen.getAllByTestId("qr").map((q) => q.getAttribute("data-value"))).toEqual([`bitcoin:${addr(9)}?pj=x`]));
  });
});

describe("consent storage", () => {
  it("is kept under ami-payjoin-receive-<walletId>, a key the apps encrypt", () => {
    setReceiveConsent("w7", true);
    expect(localStorage.getItem("ami-payjoin-receive-w7")).toBe("1");
    expect(getReceiveConsent("w7")).toBe(true);
    setReceiveConsent("w7", false);
    expect(localStorage.getItem("ami-payjoin-receive-w7")).toBeNull();
    expect(SECURE_LOCAL_PREFIXES.some((p) => "ami-payjoin-receive-w7".startsWith(p))).toBe(true);
  });
});

describe("receiveWalletRefresh (the wallet view's registerReceiveWallet refresh)", () => {
  const info = (i: number, utxos: { txid: string; vout: number; value: number }[]) => ({
    derived: { path: `0/${i}`, address: addr(i), isChange: false, index: i }, addressData: null, txs: [],
    utxos: utxos.map((u) => ({ ...u, status: { confirmed: true } })),
  }) as unknown as WalletAddressInfo;
  const refresh = (labels = [{ type: "output" as const, ref: `${"b".repeat(64)}:1`, spendable: false }]) => receiveWalletRefresh({
    query: TPUB, scriptType: "p2wpkh", network: "signet", config: NETWORK_CONFIG.signet, gapLimit: 20,
    current: () => ({ infos: [info(0, [{ txid: "a".repeat(64), vout: 0, value: 1 }])], labels }),
  });

  beforeEach(() => { rf.quick.mockReset(); rf.verify.mockReset(); rf.clients.length = 0; });

  it("a fresh quickRefresh, then the coins it did not verify; with the wallet key and the frozen coins", async () => {
    const coins = [{ txid: "b".repeat(64), vout: 1, value: 5000 }];
    rf.quick.mockResolvedValue({ infos: [info(0, [])], pending: [{ txid: "a".repeat(64), vout: 0, address: addr(0) }], tipHeight: null, coins: 1, frontier: [] });
    rf.verify.mockResolvedValue([info(0, coins)]);
    const r = await refresh()("signet");
    expect(rf.quick).toHaveBeenCalledTimes(1);
    expect(rf.verify).toHaveBeenCalledTimes(1);
    // Never the response cache
    expect(rf.clients[0]).toEqual([NETWORK_CONFIG.signet, undefined, { fresh: true }]);
    expect(r!.utxos.map((u) => `${u.txid}:${u.vout}`)).toEqual([`${"b".repeat(64)}:1`]);
    expect(r!.key.scriptType).toBe("p2wpkh");
    expect(r!.key.hdKey.publicExtendedKey).toBe(KEY.hdKey.publicExtendedKey);
    expect([...r!.frozen]).toEqual([`${"b".repeat(64)}:1`]);
  });

  it("a bare xpub's key carries the fingerprint remembered for it (the signer needs one)", async () => {
    const { storeFingerprint } = await import("@/lib/wallet/fingerprint-memory");
    const { rememberedFingerprint } = await import("@/hooks/useBookmarks");
    rf.quick.mockResolvedValue({ infos: [info(0, [])], pending: [], tipHeight: null, coins: 0, frontier: [] });
    const withMemory = () => receiveWalletRefresh({
      query: TPUB, scriptType: "p2wpkh", network: "signet", config: NETWORK_CONFIG.signet, gapLimit: 20,
      current: () => ({ infos: [], labels: [] }), rememberedFingerprint: () => rememberedFingerprint(TPUB),
    });
    expect((await withMemory()("signet"))!.key.fingerprint).toBeNull();
    storeFingerprint(TPUB, "0badf00d");
    expect((await withMemory()("signet"))!.key.fingerprint).toBe("0badf00d");
  });

  it("another network or a failed refresh gives null (the session then never answers its checks)", async () => {
    expect(await refresh()("mainnet")).toBeNull();
    expect(rf.quick).not.toHaveBeenCalled();
    rf.quick.mockRejectedValue(new Error("backend"));
    expect(await refresh()("signet")).toBeNull();
  });
});
