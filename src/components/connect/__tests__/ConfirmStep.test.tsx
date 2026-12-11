// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { HDKey } from "@scure/bip32";
import { descriptorChecksum } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return {
    useTranslation: () => ({ t, i18n: { language: "en" } }),
    Trans: ({ i18nKey }: { i18nKey: string }) => <>{t(i18nKey).replace(/<\/?mono>/g, "")}</>,
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

const setNetwork = vi.fn();
let networkPinned = false;
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ setNetwork, networkPinned }) }));

import { ConfirmStep } from "../ConfirmStep";
import { connectReducer, initialConnect } from "@/lib/connect/state";
import { toWalletPayload } from "@/lib/connect/payload";

const ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const seed = new Uint8Array(32).fill(7);
const TPUB = HDKey.fromMasterSeed(seed, { public: 0x043587cf, private: 0x04358394 }).derive("m/84'/1'/0'").publicExtendedKey;
const child = HDKey.fromExtendedKey(ZPUB, { public: 0x04b24746, private: 0x04b2430c }).deriveChild(0);
const XPUB4 = new HDKey({ versions: { public: 0x0488b21e, private: 0x0488ade4 }, publicKey: child.publicKey!, chainCode: child.chainCode!, depth: 4, index: 0, parentFingerprint: child.parentFingerprint }).publicExtendedKey;
const DESC_BODY = `wpkh([deadbeef/84h/0h/2h]${ZPUB}/<0;1>/*)`;
const DESC = `${DESC_BODY}#${descriptorChecksum(DESC_BODY)}`;

afterEach(() => { cleanup(); setNetwork.mockClear(); networkPinned = false; });

function show(text: string, deviceId = "xpub", appNetwork: BitcoinNetwork = "mainnet") {
  const r = toWalletPayload(text);
  if (r.kind !== "wallet") throw new Error(`not a wallet: ${r.kind}`);
  const state = connectReducer(connectReducer(initialConnect, { type: "open", deviceId }), { type: "imported", result: r });
  const onConfirm = vi.fn();
  const onBack = vi.fn();
  render(<ConfirmStep state={state} appNetwork={appNetwork} onConfirm={onConfirm} onBack={onBack} />);
  return { onConfirm, onBack };
}

const cont = () => screen.getByRole("button", { name: "Yes, continue" }) as HTMLButtonElement;

describe("ConfirmStep", () => {
  it("descriptor shows fingerprint and path read-only", () => {
    const { onConfirm } = show(DESC);
    expect(screen.getByText("Native SegWit (bc1q...)")).toBeTruthy();
    expect(screen.getByText("deadbeef")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy fingerprint" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Skip/ })).toBeNull();
    expect(screen.getByText("m/84'/0'/2'")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("guessed")).toBeNull();
    expect(screen.getByText("Does the device show the same address?")).toBeTruthy();
    fireEvent.click(cont());
    expect(onConfirm).toHaveBeenCalledWith("deadbeef", "m/84'/0'/2'");
  });

  it("bare xpub shows the fingerprint field and Continue is disabled until 8 hex or Skip", () => {
    const { onConfirm } = show(ZPUB);
    const fp = screen.getByRole("textbox", { name: "Master fingerprint" });
    expect(screen.getByText("Needed to sign. Shown on the device as XFP or fingerprint.")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Derivation path" }) as HTMLInputElement).value).toBe("m/84'/0'/0'");
    expect(screen.getByText("guessed")).toBeTruthy();
    expect(screen.getByText("bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu")).toBeTruthy();
    expect(cont().disabled).toBe(true);
    fireEvent.change(fp, { target: { value: "DEADBEE" } });
    expect(cont().disabled).toBe(true);
    fireEvent.change(fp, { target: { value: "DEADBEEF" } });
    expect(cont().disabled).toBe(false);
    fireEvent.click(cont());
    expect(onConfirm).toHaveBeenCalledWith("deadbeef", "m/84'/0'/0'");
  });

  it("Skip continues with fingerprint null", () => {
    const { onConfirm } = show(ZPUB);
    fireEvent.click(screen.getByRole("button", { name: "Skip: watch only. Create transaction will ask for it later." }));
    expect(onConfirm).toHaveBeenCalledWith(null, "m/84'/0'/0'");
  });

  it("Trezor device shows the blocked note with the device name", () => {
    show(ZPUB, "trezor");
    expect(screen.getByText("Trezor cannot sign a Payjoin. Normal payments work.")).toBeTruthy();
  });

  it("an unverified signer shows the untested note; xpub tile shows none", () => {
    show(ZPUB, "keystone");
    expect(screen.getByText("Payjoin signing on Keystone is untested.")).toBeTruthy();
    cleanup();
    show(ZPUB, "xpub");
    expect(screen.queryByText(/Payjoin/)).toBeNull();
  });

  it("testnet key on mainnet shows the switch and no Continue", () => {
    show(TPUB);
    expect(screen.getByText("This key is for testnet. Switch to testnet4 or signet to watch it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Yes, continue" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Skip/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Switch to Signet" }));
    expect(setNetwork).toHaveBeenCalledWith("signet");
    fireEvent.click(screen.getByRole("button", { name: "Switch to Testnet4" }));
    expect(setNetwork).toHaveBeenCalledWith("testnet4");
  });

  it("mainnet key on signet offers a switch to mainnet", () => {
    show(ZPUB, "xpub", "signet");
    expect(screen.getByText("This key is for mainnet. Switch to mainnet to watch it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to Mainnet" }));
    expect(setNetwork).toHaveBeenCalledWith("mainnet");
  });

  it("depth-4 bare key shows an empty path field and Continue disabled", () => {
    const { onConfirm } = show(XPUB4);
    const path = screen.getByRole("textbox", { name: "Derivation path" }) as HTMLInputElement;
    expect(path.value).toBe("");
    expect(screen.queryByText("guessed")).toBeNull();
    expect(screen.queryByText("Does the device show the same address?")).toBeNull();
    expect(screen.getByText("The account path is unknown, so the device may show a different first address.")).toBeTruthy();
    expect(path.getAttribute("aria-invalid")).toBe("false");
    fireEvent.change(screen.getByRole("textbox", { name: "Master fingerprint" }), { target: { value: "deadbeef" } });
    expect(cont().disabled).toBe(true);
    fireEvent.change(path, { target: { value: "m/84'/0'/0'" } });
    expect(cont().disabled).toBe(true);
    expect(path.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("This path does not fit the key: it needs 4 levels.")).toBeTruthy();
    fireEvent.change(path, { target: { value: "m/84h/0h/0h/0" } });
    expect(cont().disabled).toBe(false);
    fireEvent.click(cont());
    expect(onConfirm).toHaveBeenCalledWith("deadbeef", "m/84'/0'/0'/0");
  });

  it("Different address goes back", () => {
    const { onBack } = show(DESC);
    fireEvent.click(screen.getByRole("button", { name: "Different address: go back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("a pinned backend hides the switch and says which network it serves", () => {
    networkPinned = true;
    show(TPUB);
    expect(screen.getByText("This backend serves only Mainnet, so this key cannot be watched here.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Switch to/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Yes, continue" })).toBeNull();
  });

  it("a path without m/ is accepted", () => {
    const { onConfirm } = show(ZPUB);
    fireEvent.change(screen.getByRole("textbox", { name: "Derivation path" }), { target: { value: "84h/0h/1h" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Master fingerprint" }), { target: { value: "deadbeef" } });
    fireEvent.click(cont());
    expect(onConfirm).toHaveBeenCalledWith("deadbeef", "m/84'/0'/1'");
  });

  it("an origin that does not fit the key depth is editable; Skip shows with the known fingerprint", () => {
    const body = `wpkh([deadbeef/84h/0h]${ZPUB}/<0;1>/*)`;
    const { onConfirm } = show(`${body}#${descriptorChecksum(body)}`);
    const path = screen.getByRole("textbox", { name: "Derivation path" }) as HTMLInputElement;
    expect(path.value).toBe("m/84'/0'");
    expect(screen.queryByText("guessed")).toBeNull();
    expect(cont().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Skip/ }));
    expect(onConfirm).toHaveBeenLastCalledWith(null, null);
    fireEvent.change(path, { target: { value: "m/84'/0'/0'" } });
    expect(screen.queryByRole("button", { name: /^Skip/ })).toBeNull();
    fireEvent.click(cont());
    expect(onConfirm).toHaveBeenLastCalledWith("deadbeef", "m/84'/0'/0'");
  });
});
