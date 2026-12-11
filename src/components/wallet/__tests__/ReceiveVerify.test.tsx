// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { HDKey } from "@scure/bip32";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { walletKey, walletPayment } from "@/lib/wallet/psbt-builder";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
vi.mock("qrcode.react", () => ({ QRCodeSVG: () => <div data-testid="qr" /> }));
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) as unknown }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
const KEY = walletKey(`wpkh([aabbccdd/84'/1'/0']${TPUB}/<0;1>/*)`, "p2wpkh");
const addr = (index: number) => walletPayment(KEY, 0, index).pay.address!;
const info = (index: number, used: boolean) => ({
  derived: { path: `0/${index}`, address: addr(index), isChange: false, index },
  addressData: { chain_stats: { tx_count: used ? 1 : 0 }, mempool_stats: { tx_count: 0 } }, txs: [], utxos: [],
}) as unknown as WalletAddressInfo;
const INFOS = [info(0, true), info(1, true), info(2, false)];
const ORIGIN = { fingerprint: "aabbccdd", accountPath: "m/84'/1'/0'" };
const DEVICE = { id: "hid:2c97:0001:x", kind: "ledger", model: "nanoS", label: "Ledger", needsUnlock: false };

/** The device answers hw_display_address with `answer` (an address, or a thrown error code) */
function device(answer: () => string) {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "hw_list") return [DEVICE];
    if (cmd === "hw_display_address") return answer();
    throw new Error(cmd);
  });
}

let n = 0;
async function show(desktop: boolean, extra: { deviceOrigin?: typeof ORIGIN; address?: string } = { deviceOrigin: ORIGIN }) {
  vi.resetModules();
  if (desktop) vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
  const { ReceiveScreen } = await import("../receive/ReceiveScreen");
  render(<ReceiveScreen walletId={`v${++n}`} network="signet" walletKey={KEY} infos={INFOS} onClose={() => {}} {...extra} />);
  await screen.findByTestId("receive-address");
}
const verify = () => fireEvent.click(screen.getByTestId("receive-verify-button"));

beforeEach(() => { invoke.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe("Receive: verify on device", () => {
  it("is offered only in the desktop app, with a known fingerprint and account path, for a new address", async () => {
    await show(false);
    expect(screen.queryByTestId("receive-verify")).toBeNull();
    cleanup();
    await show(true, {});
    expect(screen.queryByTestId("receive-verify")).toBeNull();
    cleanup();
    // A receive session's fixed address has no known index
    await show(true, { deviceOrigin: ORIGIN, address: addr(2) });
    expect(screen.queryByTestId("receive-verify")).toBeNull();
    cleanup();
    await show(true);
    expect(screen.getByTestId("receive-verify")).toBeTruthy();
  });

  it("asks the device for account path + /0/<index> and reports a match", async () => {
    device(() => addr(2));
    await show(true);
    verify();
    expect((await screen.findByTestId("receive-verify-match")).textContent).toBe("The device shows the same address.");
    expect(invoke).toHaveBeenCalledWith("hw_display_address", { id: DEVICE.id, path: "m/84'/1'/0'/0/2", scriptType: "p2wpkh", network: "testnet4", fingerprint: "aabbccdd" });
  });

  it("a different address on the device is a mismatch, never a match", async () => {
    device(() => addr(5));
    await show(true);
    verify();
    expect((await screen.findByTestId("receive-verify-mismatch")).textContent).toContain(addr(5));
    expect(screen.queryByTestId("receive-verify-match")).toBeNull();
  });

  it("a device holding another wallet is refused", async () => {
    device(() => { throw "mismatch"; });
    await show(true);
    verify();
    expect((await screen.findByTestId("receive-verify-error")).textContent).toBe("This device holds a different wallet.");
    expect(screen.queryByTestId("receive-verify-match")).toBeNull();
  });

  it("a rejection on the device is a neutral cancel", async () => {
    device(() => { throw "rejected"; });
    await show(true);
    verify();
    expect((await screen.findByTestId("receive-verify-cancelled")).textContent).toBe("Cancelled on the device.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("no device connected: says so, asks nothing", async () => {
    invoke.mockImplementation(async (cmd: string) => { if (cmd === "hw_list") return []; throw new Error(cmd); });
    await show(true);
    verify();
    expect((await screen.findByTestId("receive-verify-error")).textContent).toBe("No hardware wallet found.");
    expect(invoke).not.toHaveBeenCalledWith("hw_display_address", expect.anything());
  });
});
