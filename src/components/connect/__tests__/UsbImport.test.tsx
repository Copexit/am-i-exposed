// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { HDKey } from "@scure/bip32";
import type { HwDevice } from "@/lib/hw";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => String(opts?.defaultValue ?? key) }),
}));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "mainnet" }) }));

const hw = vi.hoisted(() => ({
  hwList: vi.fn<() => Promise<HwDevice[]>>(),
  hwFingerprint: vi.fn<(id: string, network: string) => Promise<string>>(),
  hwXpub: vi.fn<(id: string, path: string, network: string) => Promise<string>>(),
  onPairingCode: vi.fn<(cb: (code: string) => void) => Promise<() => void>>(),
}));
vi.mock("@/lib/hw", async (orig) => ({ ...(await orig<typeof import("@/lib/hw")>()), ...hw }));

import { UsbImport } from "../UsbImport";
import { HwError } from "@/lib/hw";

const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
const FP = "0a1b2c3d";
const xpubAt = (path: string) => MASTER.derive(path).publicExtendedKey;
const dev = (kind: string, n = 1): HwDevice => ({ id: `hid:${kind}:${n}`, kind, model: kind, label: `${kind} ${n}`, needsUnlock: false });

beforeEach(() => {
  hw.hwFingerprint.mockResolvedValue(FP);
  hw.hwXpub.mockImplementation(async (_id, path) => xpubAt(path));
  hw.onPairingCode.mockResolvedValue(() => {});
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const read = async () => fireEvent.click(await screen.findByRole("button", { name: "Read from device" }));

describe("UsbImport", () => {
  it("one Coldcard: reads fingerprint and xpub at m/84'/0'/0' and hands a wpkh descriptor", async () => {
    hw.hwList.mockResolvedValue([dev("coldcard")]);
    const onPayload = vi.fn();
    render(<UsbImport onPayload={onPayload} />);
    await read();
    await waitFor(() => expect(onPayload).toHaveBeenCalledTimes(1));
    expect(hw.hwFingerprint).toHaveBeenCalledWith("hid:coldcard:1", "mainnet");
    expect(hw.hwXpub).toHaveBeenCalledWith("hid:coldcard:1", "m/84'/0'/0'", "mainnet");
    expect(onPayload.mock.calls[0]![0]).toMatch(new RegExp(`^wpkh\\(\\[${FP}/84h/0h/0h\\]${xpubAt("m/84'/0'/0'")}/<0;1>/\\*\\)#[a-z0-9]{8}$`));
    // A non-BitBox device does not listen for a pairing code
    expect(hw.onPairingCode).not.toHaveBeenCalled();
  });

  it("no device shows the connect line", async () => {
    hw.hwList.mockResolvedValue([]);
    render(<UsbImport onPayload={vi.fn()} />);
    expect(await screen.findByText("No device found. Connect it and unlock it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Read from device" })).toBeNull();
  });

  it("two devices show a pick list", async () => {
    hw.hwList.mockResolvedValue([dev("ledger"), dev("trezor", 2)]);
    const onPayload = vi.fn();
    render(<UsbImport onPayload={onPayload} />);
    const pick = await screen.findByRole("button", { name: "trezor 2" });
    expect(screen.getByRole("button", { name: "ledger 1" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Read from device" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(pick);
    expect(pick.getAttribute("aria-pressed")).toBe("true");
    await read();
    await waitFor(() => expect(onPayload).toHaveBeenCalledTimes(1));
    expect(hw.hwFingerprint).toHaveBeenCalledWith("hid:trezor:2", "mainnet");
  });

  it("BitBox02 shows the pairing code before the xpub resolves", async () => {
    hw.hwList.mockResolvedValue([dev("bitbox02")]);
    let emit: (code: string) => void = () => {};
    const off = vi.fn();
    hw.onPairingCode.mockImplementation(async (cb) => { emit = cb; return off; });
    let resolveXpub: (x: string) => void = () => {};
    hw.hwXpub.mockImplementation(() => new Promise((r) => { resolveXpub = r; }));
    const onPayload = vi.fn();
    render(<UsbImport onPayload={onPayload} />);
    await read();
    await waitFor(() => expect(hw.hwXpub).toHaveBeenCalled());
    // Subscribed before the device was read
    expect(hw.onPairingCode.mock.invocationCallOrder[0]!).toBeLessThan(hw.hwFingerprint.mock.invocationCallOrder[0]!);
    emit("ABCD EFGH");
    expect(await screen.findByText("ABCD EFGH")).toBeTruthy();
    expect(screen.getByText("Check that the BitBox02 shows the same code.")).toBeTruthy();
    expect(onPayload).not.toHaveBeenCalled();
    resolveXpub(xpubAt("m/84'/0'/0'"));
    await waitFor(() => expect(onPayload).toHaveBeenCalledTimes(1));
    expect(off).toHaveBeenCalled();
  });

  it("locked maps to the unlock line", async () => {
    hw.hwList.mockResolvedValue([dev("ledger")]);
    hw.hwFingerprint.mockRejectedValue(new HwError("locked"));
    const onPayload = vi.fn();
    render(<UsbImport onPayload={onPayload} />);
    await read();
    expect((await screen.findByRole("alert")).textContent).toBe("Unlock the device and try again.");
    expect(onPayload).not.toHaveBeenCalled();
  });

  it("account 1 and Taproot read m/86'/0'/1'", async () => {
    hw.hwList.mockResolvedValue([dev("coldcard")]);
    const onPayload = vi.fn();
    render(<UsbImport onPayload={onPayload} />);
    await screen.findByRole("button", { name: "Read from device" });
    fireEvent.change(screen.getByLabelText("Wallet type"), { target: { value: "p2tr" } });
    fireEvent.change(screen.getByLabelText("Account"), { target: { value: "1" } });
    await read();
    await waitFor(() => expect(onPayload).toHaveBeenCalledTimes(1));
    expect(hw.hwXpub).toHaveBeenCalledWith("hid:coldcard:1", "m/86'/0'/1'", "mainnet");
    expect(onPayload.mock.calls[0]![0]).toMatch(new RegExp(`^tr\\(\\[${FP}/86h/0h/1h\\]`));
  });
  it("a read that ends after unmount hands nothing over and stops listening", async () => {
    hw.hwList.mockResolvedValue([dev("bitbox02")]);
    const off = vi.fn();
    hw.onPairingCode.mockResolvedValue(off);
    let resolveXpub: (x: string) => void = () => {};
    hw.hwXpub.mockImplementation(() => new Promise((r) => { resolveXpub = r; }));
    const onPayload = vi.fn();
    const { unmount } = render(<UsbImport onPayload={onPayload} />);
    await read();
    await waitFor(() => expect(hw.hwXpub).toHaveBeenCalled());
    unmount();
    expect(off).toHaveBeenCalledTimes(1);
    resolveXpub(xpubAt("m/84'/0'/0'"));
    await new Promise((r) => setTimeout(r, 0));
    expect(onPayload).not.toHaveBeenCalled();
  });

  it("wrong-network from the device maps to the open-the-app line", async () => {
    hw.hwList.mockResolvedValue([dev("ledger")]);
    hw.hwXpub.mockRejectedValue(new HwError("wrong-network"));
    render(<UsbImport onPayload={vi.fn()} />);
    await read();
    expect((await screen.findByRole("alert")).textContent).toBe("Open the Bitcoin app for this network on the device.");
  });

  it("a testnet key on a mainnet path maps to the open-the-app line", async () => {
    hw.hwList.mockResolvedValue([dev("ledger")]);
    const tpub = HDKey.fromMasterSeed(new Uint8Array(32).fill(9), { public: 0x043587cf, private: 0x04358394 }).derive("m/84'/1'/0'").publicExtendedKey;
    hw.hwXpub.mockResolvedValue(tpub);
    const onPayload = vi.fn();
    render(<UsbImport onPayload={onPayload} />);
    await read();
    expect((await screen.findByRole("alert")).textContent).toBe("Open the Bitcoin app for this network on the device.");
    expect(onPayload).not.toHaveBeenCalled();
  });

  it("other codes reuse the signing strings (transport)", async () => {
    hw.hwList.mockResolvedValue([dev("ledger")]);
    hw.hwFingerprint.mockRejectedValue(new HwError("transport"));
    render(<UsbImport onPayload={vi.fn()} />);
    await read();
    expect((await screen.findByRole("alert")).textContent).toBe("The device could not be reached. Reconnect it and close other wallet apps that may hold it.");
  });

  it("a failed device list shows the error and the connect line", async () => {
    hw.hwList.mockRejectedValue(new HwError("busy"));
    render(<UsbImport onPayload={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/^The device is busy/);
    expect(screen.getByText("No device found. Connect it and unlock it.")).toBeTruthy();
  });

  it("usbKind preselects only a device of that kind, listed first", async () => {
    hw.hwList.mockResolvedValue([dev("ledger"), dev("coldcard", 2)]);
    const { unmount } = render(<UsbImport usbKind="coldcard" onPayload={vi.fn()} />);
    await screen.findByRole("button", { name: "coldcard 2" });
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual(["coldcard 2", "ledger 1"]);
    expect(screen.getByRole("button", { name: "coldcard 2" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "ledger 1" }).getAttribute("aria-pressed")).toBe("false");
    unmount();
    // A lone device of another kind is listed but not preselected
    hw.hwList.mockResolvedValue([dev("ledger")]);
    render(<UsbImport usbKind="coldcard" onPayload={vi.fn()} />);
    expect((await screen.findByRole("button", { name: "ledger 1" })).getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByRole("button", { name: "Read from device" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
