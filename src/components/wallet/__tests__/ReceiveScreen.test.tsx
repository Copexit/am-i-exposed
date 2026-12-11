// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { HDKey } from "@scure/bip32";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { walletKey, walletPayment } from "@/lib/wallet/psbt-builder";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
// The QR's value is what a payer's wallet reads
vi.mock("qrcode.react", () => ({ QRCodeSVG: ({ value }: { value: string }) => <div data-testid="qr" data-value={value} /> }));
/** The Payjoin records: counted, so a device that never used Payjoin can be shown not to touch them */
const pj = vi.hoisted(() => ({ reads: 0, given: new Set<string>(), fail: false }));
vi.mock("@/lib/payjoin/store", () => ({
  payjoinStore: () => ({ givenOut: async () => { pj.reads++; if (pj.fail) throw new Error("locked"); return pj.given; } }),
}));
const copied = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: async (s: string) => { copied.push(s); return true; } }));

import { ReceiveScreen } from "../receive/ReceiveScreen";
import { PAYJOIN_USED_KEY } from "@/lib/platform";

const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
const KEY = walletKey(`wpkh(${TPUB}/<0;1>/*)`, "p2wpkh");
const addr = (index: number) => walletPayment(KEY, 0, index).pay.address!;
const info = (index: number, used: boolean) => ({
  derived: { path: `0/${index}`, address: addr(index), isChange: false, index },
  addressData: { chain_stats: { tx_count: used ? 1 : 0 }, mempool_stats: { tx_count: 0 } }, txs: [], utxos: [],
}) as unknown as WalletAddressInfo;
const INFOS = [info(0, true), info(1, true), info(2, false), info(3, false), info(4, false)];

let n = 0;
/** A fresh wallet id per render: the screen remembers per wallet which addresses it showed */
function show(extra: Partial<Parameters<typeof ReceiveScreen>[0]> = {}) {
  const onClose = vi.fn();
  render(<ReceiveScreen walletId={`w${++n}`} network="signet" walletKey={KEY} infos={INFOS} onClose={onClose} {...extra} />);
  return { onClose };
}
const shownAddress = async () => (await screen.findByTestId("receive-address")).textContent;
const qr = () => screen.getByTestId("qr").getAttribute("data-value");

afterEach(() => { cleanup(); localStorage.clear(); pj.reads = 0; pj.given = new Set(); pj.fail = false; copied.length = 0; });

describe("ReceiveScreen", () => {
  it("shows the next unused address, without touching the Payjoin records on a device that never used Payjoin", async () => {
    show();
    expect(await shownAddress()).toBe(addr(2));
    expect(qr()).toBe(`bitcoin:${addr(2)}`);
    expect(pj.reads).toBe(0);
  });

  it("skips addresses the Payjoin flow handed out", async () => {
    localStorage.setItem(PAYJOIN_USED_KEY, "1");
    pj.given = new Set([addr(2)]);
    show();
    expect(await shownAddress()).toBe(addr(3));
    expect(pj.reads).toBe(1);
  });

  it("shows no address when the Payjoin records cannot be read (it could be a handed-out one)", async () => {
    localStorage.setItem(PAYJOIN_USED_KEY, "1");
    pj.fail = true;
    show();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByTestId("receive-address")).toBeNull();
    expect(screen.queryByTestId("qr")).toBeNull();
  });

  it("never shows the same address twice for one wallet", async () => {
    const onClose = vi.fn();
    const props = { walletId: "same", network: "signet" as const, walletKey: KEY, infos: INFOS, onClose };
    render(<ReceiveScreen {...props} />);
    expect(await shownAddress()).toBe(addr(2));
    cleanup();
    render(<ReceiveScreen {...props} />);
    expect(await shownAddress()).toBe(addr(3));
  });

  it("puts the amount in BTC in the QR, never the label", async () => {
    const onLabel = vi.fn();
    show({ onLabel });
    const a = await shownAddress();
    fireEvent.change(screen.getByTestId("receive-amount"), { target: { value: "120000" } });
    expect(qr()).toBe(`bitcoin:${a}?amount=0.0012`);
    fireEvent.change(screen.getByTestId("receive-label"), { target: { value: "Rent March" } });
    fireEvent.blur(screen.getByTestId("receive-label"));
    expect(qr()).toBe(`bitcoin:${a}?amount=0.0012`);
    expect(qr()).not.toContain("Rent");
    expect(onLabel).toHaveBeenCalledWith(a, "Rent March");
  });

  it("an invalid amount stays out of the QR", async () => {
    show();
    const a = await shownAddress();
    for (const v of ["0", "-5", "1.5", "abc", "2100000000000001"]) {
      fireEvent.change(screen.getByTestId("receive-amount"), { target: { value: v } });
      expect(qr()).toBe(`bitcoin:${a}`);
    }
    fireEvent.change(screen.getByTestId("receive-amount"), { target: { value: "2100000000000000" } });
    expect(qr()).toBe(`bitcoin:${a}?amount=21000000`);
  });

  it("copy writes the address", async () => {
    show();
    const a = await shownAddress();
    fireEvent.click(screen.getByTestId("receive-copy"));
    await waitFor(() => expect(copied).toEqual([a]));
  });

  it("no Payjoin UI without payjoinSlot; with it, the slot gets address (with its index), amount and label", async () => {
    show();
    await shownAddress();
    expect(screen.queryByText(/payjoin/i)).toBeNull();
    cleanup();
    const slot = vi.fn((p: { address: string; addressIndex?: number; amount?: number; label?: string }) => <p data-testid="slot">{JSON.stringify(p)}</p>);
    show({ payjoinSlot: slot, onLabel: vi.fn() });
    const a = await shownAddress();
    fireEvent.change(screen.getByTestId("receive-amount"), { target: { value: "5000" } });
    fireEvent.change(screen.getByTestId("receive-label"), { target: { value: "x" } });
    const got = JSON.parse(screen.getByTestId("slot").textContent!) as { addressIndex: number };
    expect(got).toEqual({ address: a, addressIndex: got.addressIndex, amount: 5000, label: "x" });
    expect(addr(got.addressIndex)).toBe(a);
  });

  it("closes with the button and Escape", async () => {
    const { onClose } = show();
    await shownAddress();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("a label typed then closed by Escape or the backdrop is saved (no blur on unmount)", async () => {
    for (const how of ["escape", "backdrop"] as const) {
      const onLabel = vi.fn();
      const { onClose } = show({ onLabel });
      const a = await shownAddress();
      const input = screen.getByTestId("receive-label");
      input.focus();
      fireEvent.change(input, { target: { value: "Rent" } });
      if (how === "escape") fireEvent.keyDown(window, { key: "Escape" });
      else fireEvent.click(screen.getByTestId("receive-screen").parentElement!);
      expect(onLabel).toHaveBeenCalledExactlyOnceWith(a, "Rent");
      expect(onClose).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("a key of another network shows no address (mainnet xpub on a signet scan)", async () => {
    const xpub = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/0'/0'").publicExtendedKey;
    show({ walletKey: walletKey(`wpkh(${xpub}/<0;1>/*)`, "p2wpkh"), infos: [] });
    expect((await screen.findByRole("alert")).textContent).toMatch(/not valid on this network/);
    expect(screen.queryByTestId("receive-address")).toBeNull();
    expect(screen.queryByTestId("qr")).toBeNull();
  });
});
