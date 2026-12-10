// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { HDKey } from "@scure/bip32";
import { coldcardJson } from "@/lib/input/__tests__/fixtures";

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

// Tor detection settled on clearnet: the connection step grades hosted + mempool.space
vi.mock("@/context/NetworkContext", async (orig) => {
  const m = await orig<typeof import("@/context/NetworkContext")>();
  return { ...m, useNetwork: () => ({ ...m.useNetwork(), torStatus: "clearnet" }) };
});

import { ConnectWalletSheet } from "../ConnectWalletSheet";
import { firstAvailable } from "../ImportStep";
import { getSigner } from "@/lib/payjoin/signer";
import { walletId, walletKey } from "@/lib/wallet/psbt-builder";
import { rememberedFingerprint } from "@/components/wallet/sign/build";

const ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const MULTISIG_TEXT = "Multisig wallets are not supported yet. Single-signature wallets only, for now.";
const INVALID_TEXT = "This is not a wallet export. Expected an xpub, a descriptor, or a wallet file.";

beforeAll(() => {
  MotionGlobalConfig.skipAnimations = true;
  // jsdom has no matchMedia: report a wide screen (centered dialog)
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
});
afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); });

function open(initialDevice: string | null = null) {
  const onClose = vi.fn();
  const onStartScan = vi.fn();
  render(<ConnectWalletSheet initialDevice={initialDevice} onClose={onClose} onStartScan={onStartScan} />);
  return { onClose, onStartScan };
}

async function continueAnyway() {
  fireEvent.click(await screen.findByRole("button", { name: "Continue anyway" }));
}

function paste(text: string) {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
}

describe("firstAvailable", () => {
  it("skips USB where it is unavailable", () => {
    expect(firstAvailable(["usb", "paste"], false)).toBe("paste");
    expect(firstAvailable(["usb", "paste"], true)).toBe("usb");
    expect(firstAvailable(["file", "usb"], false)).toBe("file");
    expect(firstAvailable(["usb"], false)).toBeNull();
  });
});

describe("ConnectWalletSheet", () => {
  it("opens at the grid with eleven tiles and Step 1 of 7", () => {
    open();
    expect(screen.getByText("Step 1 of 7")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Connect a wallet" })).toBeTruthy();
    expect(screen.getAllByTestId(/^connect-device-/)).toHaveLength(11);
    expect(screen.getByText("Sparrow or another wallet")).toBeTruthy();
    expect(within(screen.getByTestId("connect-device-coldcard-q")).getByText("QR, file, USB")).toBeTruthy();
    expect(screen.getByText("Multisig is not supported yet.")).toBeTruthy();
  });

  it('initialDevice "coldcard-mk4" opens at its export steps with the Load file tab selected', () => {
    open("coldcard-mk4");
    expect(screen.getByText("Step 2 of 7")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Export from Coldcard Mk4" })).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByRole("radio", { name: "Load file" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "USB" }).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("USB needs the desktop app.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Get the app" }).getAttribute("href")).toMatch(/^\/install\/?$/);
  });

  it("a USB-first device shows Paste selected on the web", () => {
    open("ledger");
    expect(screen.getByRole("radio", { name: "Paste" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("textbox")).toBeTruthy();
  });

  it("pasting a zpub lands on the confirm step, then the connection step; Continue anyway calls onStartScan once with it, acknowledged", async () => {
    const { onStartScan, onClose } = open("xpub");
    expect(screen.getByRole("heading", { name: "Paste an xpub or descriptor" })).toBeTruthy();
    paste(ZPUB);
    expect(await screen.findByRole("heading", { name: "Check the wallet" })).toBeTruthy();
    expect(screen.getByText("Step 3 of 7")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Master fingerprint" }), { target: { value: "deadbeef" } });
    fireEvent.click(screen.getByRole("button", { name: "Yes, continue" }));
    expect(await screen.findByRole("heading", { name: "Who sees this wallet" })).toBeTruthy();
    expect(screen.getByText("Step 4 of 7")).toBeTruthy();
    expect(screen.getByText("Exposed")).toBeTruthy();
    expect(onStartScan).not.toHaveBeenCalled();
    const anyway = screen.getByRole("button", { name: "Continue anyway" });
    fireEvent.click(anyway);
    // A second click while the sheet closes: the hand-off guard keeps it to one onStartScan
    fireEvent.click(anyway);
    expect(onStartScan).toHaveBeenCalledTimes(1);
    expect(onStartScan).toHaveBeenCalledWith(ZPUB, { persist: true, acknowledged: true, source: "connect" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("back from step 4 returns to the confirm card with the typed fingerprint and path, without handing over", async () => {
    const { onStartScan } = open("xpub");
    paste(ZPUB);
    fireEvent.change(await screen.findByRole("textbox", { name: "Master fingerprint" }), { target: { value: "deadbeef" } });
    const pathBox = screen.getAllByRole("textbox").find((el) => (el as HTMLInputElement).value.startsWith("m/")) as HTMLInputElement;
    fireEvent.change(pathBox, { target: { value: "m/84'/0'/1'" } });
    fireEvent.click(screen.getByRole("button", { name: "Yes, continue" }));
    expect(await screen.findByText("Step 4 of 7")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { name: "Check the wallet" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Master fingerprint" }) as HTMLInputElement).value).toBe("deadbeef");
    expect(screen.getAllByRole("textbox").some((el) => (el as HTMLInputElement).value === "m/84'/0'/1'")).toBe(true);
    expect(onStartScan).not.toHaveBeenCalled();
  });

  it("pasting a multisig descriptor shows the multisig message and stays on step 2", () => {
    const { onStartScan } = open("xpub");
    paste(`wsh(sortedmulti(2,${ZPUB},${ZPUB}))`);
    expect(screen.getByRole("alert").textContent).toBe(MULTISIG_TEXT);
    expect(screen.getByText("Step 2 of 7")).toBeTruthy();
    expect(onStartScan).not.toHaveBeenCalled();
  });

  it("pasting an xprv shows the invalid message and clears the textarea", () => {
    const { onStartScan } = open("xpub");
    paste(HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).privateExtendedKey);
    expect(screen.getByRole("alert").textContent).toBe(INVALID_TEXT);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(onStartScan).not.toHaveBeenCalled();
  });

  it("a file that is a Coldcard JSON calls onStartScan with the descriptor", async () => {
    const { onStartScan } = open("coldcard-mk4");
    const file = new File([JSON.stringify(coldcardJson().json)], "coldcard-export.json", { type: "application/json" });
    fireEvent.change(screen.getByTestId("connect-file"), { target: { files: [file] } });
    fireEvent.click(await screen.findByRole("button", { name: "Yes, continue" }));
    await continueAnyway();
    expect(onStartScan).toHaveBeenCalledTimes(1);
    expect(onStartScan.mock.calls[0]![0]).toMatch(/^wpkh\(\[[0-9a-f]{8}\/84h\/0h\/0h\]xpub\w+\/<0;1>\/\*\)/);
  });

  it("a multisig wallet file shows the multisig message", async () => {
    const { onStartScan } = open("coldcard-mk4");
    const { json } = coldcardJson({ withMultisig: true });
    const multisigOnly = { xfp: json.xfp, bip48_2: json.bip48_2 };
    fireEvent.change(screen.getByTestId("connect-file"), { target: { files: [new File([JSON.stringify(multisigOnly)], "ms.json")] } });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(MULTISIG_TEXT));
    expect(onStartScan).not.toHaveBeenCalled();
  });

  it("Escape closes through the sheet", async () => {
    const { onClose } = open();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("back from step 2 returns to the grid", async () => {
    open();
    fireEvent.click(screen.getByTestId("connect-device-passport"));
    expect(await screen.findByRole("heading", { name: "Export from Passport" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Step 1 of 7")).toBeTruthy();
    expect(screen.getAllByTestId(/^connect-device-/)).toHaveLength(11);
  });

  it("back from step 3 returns to the export steps without handing over", async () => {
    const { onStartScan } = open("xpub");
    paste(ZPUB);
    fireEvent.click(await screen.findByRole("button", { name: "Different address: go back" }));
    expect(await screen.findByText("Step 2 of 7")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Paste an xpub or descriptor" })).toBeTruthy();
    paste(ZPUB);
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(await screen.findByText("Step 2 of 7")).toBeTruthy();
    expect(onStartScan).not.toHaveBeenCalled();
  });

  it("a Trezor import stores the signer answer under the wallet id", async () => {
    open("trezor");
    paste(ZPUB);
    fireEvent.change(await screen.findByRole("textbox", { name: "Master fingerprint" }), { target: { value: "deadbeef" } });
    fireEvent.click(screen.getByRole("button", { name: "Yes, continue" }));
    expect(getSigner(walletId(walletKey(ZPUB, "p2wpkh")))).toBeNull();
    await continueAnyway();
    expect(getSigner(walletId(walletKey(ZPUB, "p2wpkh")))).toBe("trezor");
  });

  it("a typed fingerprint for a bare xpub is remembered", async () => {
    open("xpub");
    paste(ZPUB);
    fireEvent.change(await screen.findByRole("textbox", { name: "Master fingerprint" }), { target: { value: "DEADBEEF" } });
    fireEvent.click(screen.getByRole("button", { name: "Yes, continue" }));
    await continueAnyway();
    expect(rememberedFingerprint(ZPUB)).toBe("deadbeef");
  });

  it("Skip stores nothing", async () => {
    const { onStartScan } = open("xpub");
    paste(ZPUB);
    fireEvent.click(await screen.findByRole("button", { name: "Skip: watch only. Create transaction will ask for it later." }));
    await continueAnyway();
    expect(onStartScan).toHaveBeenCalledTimes(1);
    expect(rememberedFingerprint(ZPUB)).toBeNull();
    expect(getSigner(walletId(walletKey(ZPUB, "p2wpkh")))).toBeNull();
  });
});
