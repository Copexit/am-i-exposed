// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o: Record<string, unknown> = {}) => (typeof o.defaultValue === "string" ? o.defaultValue.replace(/\{\{(\w+)\}\}/g, (_, n: string) => String(o[n])) : k) }),
}));
vi.mock("@/components/InputExtras", () => ({ InputExtras: () => null }));
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) as unknown }));
let pairingHandler: ((e: { payload: string }) => void) | null = null;
vi.mock("@tauri-apps/api/event", () => ({ listen: async (_: string, h: (e: { payload: string }) => void) => { pairingHandler = h; return () => {}; } }));
const matchSigned = vi.fn(() => []);
vi.mock("@/lib/wallet/psbt-builder", async (orig) => ({
  ...(await orig<typeof import("@/lib/wallet/psbt-builder")>()),
  matchSigned: (...a: unknown[]) => matchSigned(...(a as [])),
}));
vi.mock("@/lib/input/local-tx", () => ({ parseLocalTx: () => ({ status: "signed" }) }));

import * as btc from "@scure/btc-signer";
import { base64, hex } from "@scure/base";
import type { Built } from "../sign/SignStep";
import { psbtFingerprints } from "@/lib/hw";

/** One P2WPKH input derived from master fingerprint aabbccdd */
function psbtFrom(fingerprint: number): Uint8Array {
  const pubkey = hex.decode("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
  const tx = new btc.Transaction();
  tx.addInput({
    txid: "11".repeat(32), index: 0,
    witnessUtxo: { script: btc.p2wpkh(pubkey).script, amount: 10_000n },
    bip32Derivation: [[pubkey, { fingerprint, path: btc.bip32Path("m/84'/1'/0'/0/0") }]],
  });
  tx.addOutputAddress("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", 9_000n, btc.TEST_NETWORK);
  return tx.toPSBT();
}
const PSBT = psbtFrom(0xaabbccdd);

describe("psbtFingerprints", () => {
  it("reads the master fingerprints of the inputs", () => {
    expect(psbtFingerprints(PSBT)).toEqual(["aabbccdd"]);
    expect(psbtFingerprints(psbtFrom(0x0000beef))).toEqual(["0000beef"]);
    expect(psbtFingerprints(new Uint8Array([1, 2, 3]))).toEqual([]);
  });
});

const built = {
  psbt: PSBT,
  draft: { fee: 100, outputs: [{ address: "tb1qdefault", value: 5 }] },
  changeIndex: null, changeAddr: null,
} as unknown as Built;
const base = { built, amount: 5, network: "signet" as const, onExported: () => {}, onSigned: () => {} };

const LEDGER = { id: "hid:2c97:0001:x", kind: "ledger", model: "nanoS", label: "Ledger Nano S", needsUnlock: false };
const TREZOR = { id: "hid:1209:53c1:y", kind: "trezor", model: "trezor_t", label: "Trezor T", needsUnlock: false };

function device(fp: string, list = [LEDGER], sign: () => unknown = () => "c2lnbmVk") {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "hw_list") return list;
    if (cmd === "hw_fingerprint") return fp;
    if (cmd === "hw_sign_psbt") return sign();
    throw new Error(cmd);
  });
}

async function load(desktop: boolean) {
  vi.resetModules();
  if (desktop) vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
  return (await import("../sign/SignStep")).SignStep;
}

// The USB tab was the last one used, so it opens (the last-used tab is remembered)
beforeEach(() => { invoke.mockReset(); matchSigned.mockClear(); localStorage.clear(); localStorage.setItem("ami-psbt-export", "usb"); pairingHandler = null; });
// jsdom has no scrollIntoView: a test that stubs it puts the original descriptor (none) back
const scrollIntoViewDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
afterEach(() => {
  cleanup(); vi.unstubAllEnvs();
  if (scrollIntoViewDesc) Object.defineProperty(Element.prototype, "scrollIntoView", scrollIntoViewDesc);
  else delete (Element.prototype as Partial<Element>).scrollIntoView;
});

describe("SignStep Device (USB) tab", () => {
  it("is not offered on the website", async () => {
    const SignStep = await load(false);
    render(<SignStep {...base} />);
    expect(screen.queryByTestId("psbt-tab-usb")).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("is listed first but is not the default: the desktop default stays File", async () => {
    localStorage.clear();
    device("aabbccdd");
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]!.getAttribute("data-testid")).toBe("psbt-tab-usb");
    expect(screen.getByTestId("psbt-tab-file").getAttribute("aria-selected")).toBe("true");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("a remembered USB tab is ignored on the website", async () => {
    const SignStep = await load(false);
    render(<SignStep {...base} />);
    expect(screen.getByTestId("psbt-tab-ur").getAttribute("aria-selected")).toBe("true");
  });

  it("reopens when it was the last tab used and lists the device with its fingerprint", async () => {
    device("aabbccdd");
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]!.getAttribute("data-testid")).toBe("psbt-tab-usb");
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect((await screen.findByTestId("usb-fingerprint")).textContent).toBe("aabbccdd");
  });

  it("a device holding another wallet is refused", async () => {
    device("11223344");
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    expect((await screen.findByTestId("usb-mismatch")).textContent).toContain("fingerprint 11223344, expected aabbccdd");
    expect((screen.getByTestId("usb-sign") as HTMLButtonElement).disabled).toBe(true);
  });

  it("the signed PSBT goes through the same check as a pasted one", async () => {
    device("aabbccdd");
    const onSigned = vi.fn(), onExported = vi.fn();
    const SignStep = await load(true);
    render(<SignStep {...base} onSigned={onSigned} onExported={onExported} />);
    await screen.findByTestId("usb-fingerprint");
    fireEvent.click(screen.getByTestId("usb-sign"));
    await screen.findByTestId("psbt-match");
    expect(invoke).toHaveBeenCalledWith("hw_sign_psbt", { id: LEDGER.id, psbtBase64: base64.encode(PSBT), network: "signet", fingerprint: "aabbccdd" });
    expect(invoke).toHaveBeenCalledWith("hw_fingerprint", { id: LEDGER.id, network: "signet" });
    expect(matchSigned).toHaveBeenCalledWith(built.draft, "c2lnbmVk", "signet");
    expect(onExported).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("psbt-continue"));
    expect(onSigned).toHaveBeenCalledWith("c2lnbmVk");
  });

  it("a signature from the device scrolls to the result, focuses Analyze and broadcast, and hides the device controls", async () => {
    const scrolled = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: scrolled, configurable: true, writable: true });
    device("aabbccdd");
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-fingerprint");
    fireEvent.click(screen.getByTestId("usb-sign"));
    await screen.findByTestId("psbt-match");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("psbt-continue")));
    expect(scrolled).toHaveBeenCalled();
    expect(screen.queryByTestId("usb-panel")).toBeNull();
  });

  it("checking the signed PSBT again by hand brings the device controls back", async () => {
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
    device("aabbccdd");
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-fingerprint");
    fireEvent.click(screen.getByTestId("usb-sign"));
    await screen.findByTestId("psbt-match");
    expect(screen.queryByTestId("usb-panel")).toBeNull();
    fireEvent.click(screen.getByTestId("psbt-check"));
    expect(await screen.findByTestId("usb-panel")).toBeTruthy();
    expect(screen.getByTestId("psbt-match")).toBeTruthy();
  });

  it("a different transaction back from the device is a mismatch", async () => {
    device("aabbccdd");
    matchSigned.mockReturnValueOnce([{ kind: "inputs" }] as never);
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-fingerprint");
    fireEvent.click(screen.getByTestId("usb-sign"));
    expect(await screen.findByTestId("psbt-mismatch")).toBeTruthy();
  });

  it("error codes are shown in plain words", async () => {
    device("aabbccdd", [LEDGER], () => { throw "rejected"; });
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-fingerprint");
    fireEvent.click(screen.getByTestId("usb-sign"));
    expect((await screen.findByTestId("usb-error")).textContent).toContain("cancelled on the device");
  });

  it("a Ledger account path without a policy has its own message", async () => {
    device("aabbccdd", [LEDGER], () => { throw "account-path"; });
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-fingerprint");
    fireEvent.click(screen.getByTestId("usb-sign"));
    expect((await screen.findByTestId("usb-error")).textContent).toBe("This device cannot sign for this wallet's account path.");
  });

  it("a BitBox02 is not read on mount; its pairing code is shown while Sign reads and checks it", async () => {
    let answer: (fp: string) => void = () => {};
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "hw_list") return [{ id: "hid:03eb:2403:z", kind: "bitbox02", model: "bitbox02", label: "BitBox02", needsUnlock: false }];
      if (cmd === "hw_fingerprint") return new Promise<string>(r => { answer = r; });
      if (cmd === "hw_sign_psbt") return "c2lnbmVk";
      throw new Error(cmd);
    });
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-device");
    expect(invoke).not.toHaveBeenCalledWith("hw_fingerprint", expect.anything());
    fireEvent.click(screen.getByTestId("usb-sign"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("hw_fingerprint", expect.anything()));
    await waitFor(() => expect(pairingHandler).not.toBeNull());
    act(() => pairingHandler!({ payload: "1234 5678" }));
    expect((await screen.findByTestId("usb-pairing")).textContent).toContain("1234 5678");
    act(() => answer("aabbccdd"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("hw_sign_psbt", expect.objectContaining({ fingerprint: "aabbccdd" })));
  });

  it("a BitBox02 holding another wallet is refused after the read on Sign, before signing", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "hw_list") return [{ id: "hid:03eb:2403:z", kind: "bitbox02", model: "bitbox02", label: "BitBox02", needsUnlock: false }];
      if (cmd === "hw_fingerprint") return "11223344";
      throw new Error(cmd);
    });
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-device");
    fireEvent.click(screen.getByTestId("usb-sign"));
    expect((await screen.findByTestId("usb-mismatch")).textContent).toContain("11223344");
    expect(invoke).not.toHaveBeenCalledWith("hw_sign_psbt", expect.anything());
  });

  it("a signature the custom check refuses shows the mismatch and does not continue", async () => {
    device("aabbccdd");
    const onSigned = vi.fn();
    const check = vi.fn(() => ({ ok: false as const, diffs: ["Different outputs"] }));
    const SignStep = await load(true);
    render(<SignStep {...base} onSigned={onSigned} check={check} />);
    await screen.findByTestId("usb-fingerprint");
    fireEvent.click(screen.getByTestId("usb-sign"));
    expect(await screen.findByTestId("psbt-mismatch")).toBeTruthy();
    expect(check).toHaveBeenCalledWith("c2lnbmVk");
    expect(screen.queryByTestId("psbt-continue")).toBeNull();
    expect(onSigned).not.toHaveBeenCalled();
  });

  it("a device swapped since the check is refused by the signer with mismatch", async () => {
    device("aabbccdd", [LEDGER], () => { throw "mismatch"; });
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-fingerprint");
    fireEvent.click(screen.getByTestId("usb-sign"));
    expect((await screen.findByTestId("usb-error")).textContent).toContain("different wallet than the one checked");
  });

  it("busy on refresh keeps the device list", async () => {
    device("aabbccdd");
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    await screen.findByTestId("usb-fingerprint");
    invoke.mockImplementation(async (cmd: string) => { if (cmd === "hw_list") throw "busy"; throw new Error(cmd); });
    fireEvent.click(screen.getByTestId("usb-refresh"));
    expect((await screen.findByTestId("usb-error")).textContent).toContain("unplug and reconnect");
    expect(screen.getAllByTestId("usb-device")).toHaveLength(1);
    expect(screen.queryByTestId("usb-none")).toBeNull();
  });

  it("an unknown error is a transport error", async () => {
    invoke.mockRejectedValue("something else");
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    expect((await screen.findByTestId("usb-error")).textContent).toContain("could not be reached");
  });

  it("an empty list on Linux points to the udev rules", async () => {
    device("aabbccdd", []);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    const SignStep = await load(true);
    render(<SignStep {...base} />);
    expect((await screen.findByTestId("usb-udev")).textContent).toContain("udev rules");
  });

  it("a Payjoin cannot be signed on a Trezor", async () => {
    device("aabbccdd", [TREZOR]);
    const SignStep = await load(true);
    render(<SignStep {...base} payjoin />);
    await screen.findByTestId("usb-fingerprint");
    expect(screen.getByTestId("usb-blocked")).toBeTruthy();
    expect((screen.getByTestId("usb-sign") as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(invoke).not.toHaveBeenCalledWith("hw_sign_psbt", expect.anything()));
  });
});

describe("sameXpub", () => {
  it("compares key and chain code, whatever the version bytes", async () => {
    const { HDKey } = await import("@scure/bip32");
    const { sameXpub } = await import("@/lib/hw");
    const k = HDKey.fromMasterSeed(new Uint8Array(32).fill(7)).derive("m/84'/0'/0'");
    const zpub = HDKey.fromExtendedKey(k.publicExtendedKey).publicExtendedKey;
    expect(sameXpub(zpub, k)).toBe(true);
    const tpub = new HDKey({ publicKey: k.publicKey!, chainCode: k.chainCode!, versions: { private: 0x04358394, public: 0x043587cf } }).publicExtendedKey;
    expect(sameXpub(tpub, k)).toBe(true);
    expect(sameXpub(HDKey.fromMasterSeed(new Uint8Array(32).fill(8)).publicExtendedKey, k)).toBe(false);
    expect(sameXpub("garbage", k)).toBe(false);
  });
});
