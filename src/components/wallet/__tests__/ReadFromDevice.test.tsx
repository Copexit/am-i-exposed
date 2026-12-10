// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { HDKey } from "@scure/bip32";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o: Record<string, unknown> = {}) => (typeof o.defaultValue === "string" ? o.defaultValue : k) }),
}));
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) as unknown }));

import type { WalletKey } from "@/lib/wallet/psbt-builder";

const account = (seed: number) => HDKey.fromMasterSeed(new Uint8Array(32).fill(seed)).derive("m/84'/1'/0'");
const KEY = { hdKey: account(1), scriptType: "p2wpkh", network: "testnet", fingerprint: null, accountPath: "m/84'/1'/0'", accountPathGuessed: true } as unknown as WalletKey;
const DEVICE = { id: "hid:2c97:0001:x", kind: "ledger", model: "nanoS", label: "Ledger", needsUnlock: false };

function device(xpub: string) {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "hw_list") return [DEVICE];
    if (cmd === "hw_fingerprint") return "aabbccdd";
    if (cmd === "hw_xpub") return xpub;
    throw new Error(cmd);
  });
}

async function load() {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
  return (await import("../sign/build")).ReadFromDevice;
}

beforeEach(() => { invoke.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe("Read from device (USB)", () => {
  it("fills the fingerprint when the device's xpub at the account path is the wallet's", async () => {
    device(KEY.hdKey.publicExtendedKey);
    const onFingerprint = vi.fn();
    const ReadFromDevice = await load();
    render(<ReadFromDevice onFingerprint={onFingerprint} walletKey={KEY} accountPath="m/84'/1'/0'" />);
    fireEvent.click(screen.getByTestId("create-tx-fingerprint-device"));
    await waitFor(() => expect(onFingerprint).toHaveBeenCalledWith("aabbccdd"));
    expect(invoke).toHaveBeenCalledWith("hw_fingerprint", { id: DEVICE.id, network: "testnet4" });
    expect(invoke).toHaveBeenCalledWith("hw_xpub", { id: DEVICE.id, path: "m/84'/1'/0'", network: "testnet4" });
  });

  it("refuses a device holding another wallet", async () => {
    device(account(2).publicExtendedKey);
    const onFingerprint = vi.fn();
    const ReadFromDevice = await load();
    render(<ReadFromDevice onFingerprint={onFingerprint} walletKey={KEY} accountPath="m/84'/1'/0'" />);
    fireEvent.click(screen.getByTestId("create-tx-fingerprint-device"));
    expect((await screen.findByRole("alert")).textContent).toBe("This device holds a different wallet.");
    expect(onFingerprint).not.toHaveBeenCalled();
  });

  it("is disabled without a path", async () => {
    device("unused");
    const ReadFromDevice = await load();
    render(<ReadFromDevice onFingerprint={vi.fn()} walletKey={KEY} accountPath={null} />);
    expect((screen.getByTestId("create-tx-fingerprint-device") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Enter the account path first")).toBeTruthy();
  });

  it("changing the path clears the device-filled fingerprint", async () => {
    device(KEY.hdKey.publicExtendedKey);
    const onFingerprint = vi.fn();
    const ReadFromDevice = await load();
    const ui = (fp: string, path: string) => <ReadFromDevice onFingerprint={onFingerprint} fingerprint={fp} walletKey={KEY} accountPath={path} />;
    const { rerender } = render(ui("", "m/84'/1'/0'"));
    fireEvent.click(screen.getByTestId("create-tx-fingerprint-device"));
    await waitFor(() => expect(onFingerprint).toHaveBeenCalledWith("aabbccdd"));
    rerender(ui("aabbccdd", "m/84'/1'/0'"));
    expect(onFingerprint).toHaveBeenCalledTimes(1);
    rerender(ui("aabbccdd", "m/84'/1'/1'"));
    await waitFor(() => expect(onFingerprint).toHaveBeenLastCalledWith(""));
  });
});
