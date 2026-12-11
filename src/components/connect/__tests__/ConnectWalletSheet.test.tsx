// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import "fake-indexeddb/auto";
import { render, renderHook, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { HDKey } from "@scure/bip32";
import { coldcardJson } from "@/lib/input/__tests__/fixtures";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return {
    useTranslation: () => ({ t, i18n: { language: "en" } }),
    Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, unknown> }) => <>{t(i18nKey, values).replace(/<\/?mono>/g, "")}</>,
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

// Tor detection settled on clearnet: the connection step grades hosted + mempool.space
vi.mock("@/context/NetworkContext", async (orig) => {
  const m = await orig<typeof import("@/context/NetworkContext")>();
  return { ...m, useNetwork: () => ({ ...m.useNetwork(), torStatus: "clearnet" }) };
});

// Cancel drops a snapshot the scan may have written
const forgetWallet = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/lib/wallet/saved-wallets", async (orig) => ({ ...await orig<typeof import("@/lib/wallet/saved-wallets")>(), forgetWallet }));

import { ConnectWalletSheet, type ConnectWallet } from "../ConnectWalletSheet";
import { firstAvailable } from "../ImportStep";
import { getSigner, setSigner } from "@/lib/payjoin/signer";
import { walletId, walletKey } from "@/lib/wallet/psbt-builder";
import { useKeyOrigin } from "@/components/wallet/sign/build";
import { rememberedFingerprint } from "@/hooks/useBookmarks";
import { forgetFingerprint } from "@/lib/wallet/fingerprint-memory";
import { bookmarkStore } from "@/hooks/useBookmarks";
import { disableLock, enableLock, lockNow, vaultEntry, vaultStore } from "@/hooks/walletVault";
import { placeholderFor } from "@/lib/backup/wallet-vault";

// PBKDF2 at 600k iterations when the storage step turns the lock on
vi.setConfig({ testTimeout: 30_000 });

const ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const MULTISIG_TEXT = "Multisig wallets are not supported yet. Single-signature wallets only, for now.";
const INVALID_TEXT = "This is not a wallet export. Expected an xpub, a descriptor, or a wallet file.";

beforeAll(() => {
  MotionGlobalConfig.skipAnimations = true;
  // jsdom has no matchMedia: report a wide screen (centered dialog)
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
});
const ZPUB_ID = walletId(walletKey(ZPUB, "p2wpkh"));
afterEach(() => {
  cleanup();
  vaultStore.remove();
  bookmarkStore.remove();
  lockNow();
  // Session memory of earlier tests: setSigner (lock off) drops the memory copy, then storage is cleared
  setSigner(ZPUB_ID, "other");
  forgetFingerprint(ZPUB);
  localStorage.clear();
  sessionStorage.clear();
  forgetWallet.mockClear();
});

const IDLE: ConnectWallet = { phase: "idle", result: null, descriptor: null, saved: null, snapshotKey: null, progress: { fetched: 0, total: 0 }, traceProgress: null, gapLimit: null, savedBefore: false };
const SNAP = "a".repeat(64);
const COMPLETE: Partial<ConnectWallet> = {
  phase: "complete",
  result: { grade: "B", score: 70 } as ConnectWallet["result"],
  descriptor: { scriptType: "p2wpkh", network: "mainnet" } as ConnectWallet["descriptor"],
  saved: { scannedAt: 1, status: "saved", newTxs: 0 },
  snapshotKey: SNAP,
};

function open(initialDevice: string | null = null) {
  const onClose = vi.fn();
  const onFinish = vi.fn();
  const onCancelScan = vi.fn();
  const onCancelSync = vi.fn();
  const onStartScan = vi.fn();
  const view = (wallet: ConnectWallet) => (
    <ConnectWalletSheet initialDevice={initialDevice} onClose={onClose} onFinish={onFinish} onCancelScan={onCancelScan} onCancelSync={onCancelSync} onStartScan={onStartScan} wallet={wallet} />
  );
  const r = render(view(IDLE));
  /** The page's wallet scan moves on: the sheet watches its phase */
  const setWallet = (w: Partial<ConnectWallet>) => r.rerender(view({ ...IDLE, ...w }));
  return { onClose, onFinish, onCancelScan, onCancelSync, onStartScan, setWallet };
}

/** Steps 3 and 4 with a typed fingerprint (or Skip), up to the storage step */
async function toStorage(fingerprint: string | null) {
  if (fingerprint) {
    fireEvent.change(await screen.findByRole("textbox", { name: "Master fingerprint" }), { target: { value: fingerprint } });
    fireEvent.click(screen.getByRole("button", { name: "Yes, continue" }));
  } else {
    fireEvent.click(await screen.findByRole("button", { name: "Skip: watch only. Create transaction will ask for it later." }));
  }
  await continueAnyway();
  expect(await screen.findByRole("heading", { name: "Keep this wallet?" })).toBeTruthy();
}

async function sessionOnly() {
  fireEvent.click(await screen.findByRole("radio", { name: /Only this session/ }));
  fireEvent.click(screen.getByRole("button", { name: "Sync" }));
}

/** Remember in clear (lock off, encrypt unchecked) */
async function rememberClear(name = "") {
  if (name) fireEvent.change(screen.getByPlaceholderText("My Coldcard"), { target: { value: name } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Encrypt with a password" }));
  fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
}

/** The scan runs, then ends as given */
async function scan(onStartScan: ReturnType<typeof vi.fn>, setWallet: (w: Partial<ConnectWallet>) => void, end: Partial<ConnectWallet>) {
  await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1));
  setWallet({ phase: "deriving" });
  setWallet({ phase: "fetching", progress: { fetched: 3, total: 0 } });
  setWallet(end);
}

const storedKeys = () => Object.keys(localStorage).filter((k) => k.startsWith("ami-signer-") || k.startsWith("ami-fingerprint-"));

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

  it("pasting a zpub lands on the confirm step, the connection step, then the storage step; Sync calls onStartScan once with it, acknowledged", async () => {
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
    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));
    expect(await screen.findByRole("heading", { name: "Keep this wallet?" })).toBeTruthy();
    expect(screen.getByText("Step 5 of 7")).toBeTruthy();
    expect(onStartScan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: /Only this session/ }));
    const sync = screen.getByRole("button", { name: "Sync" });
    fireEvent.click(sync);
    // A second click before the step changes: the hand-off guard keeps it to one onStartScan
    fireEvent.click(sync);
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1));
    expect(onStartScan).toHaveBeenCalledWith(ZPUB, { persist: false, acknowledged: true });
    // The sheet stays open through the scan, showing its phases
    expect(await screen.findByText("Step 6 of 7")).toBeTruthy();
    expect(screen.getByText("Derive addresses")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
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
    await sessionOnly();
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1));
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

  it("a Trezor import stores the signer answer under the wallet id, at scan completion", async () => {
    const { onStartScan, setWallet, onFinish, onClose } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    await rememberClear();
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1));
    expect(getSigner(ZPUB_ID)).toBeNull();
    await scan(onStartScan, setWallet, COMPLETE);
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(getSigner(ZPUB_ID)).toBe("trezor");
    expect(onClose).not.toHaveBeenCalled();
  });

  // Intent (Task 11 deferred note): Skip skips the fingerprint only. The device was picked explicitly
  // on the grid, so its signer answer is still stored; Create transaction then names the device.
  it("Trezor + Skip still stores the signer answer (the device was chosen explicitly), not a fingerprint", async () => {
    const { onStartScan, setWallet, onFinish } = open("trezor");
    paste(ZPUB);
    await toStorage(null);
    await rememberClear();
    await scan(onStartScan, setWallet, COMPLETE);
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(getSigner(ZPUB_ID)).toBe("trezor");
    expect(rememberedFingerprint(ZPUB)).toBeNull();
  });

  it("a typed fingerprint for a bare xpub is remembered with the bookmark at completion", async () => {
    const { onStartScan, setWallet, onFinish } = open("xpub");
    paste(ZPUB);
    await toStorage("DEADBEEF");
    await rememberClear("Savings");
    await waitFor(() => expect(onStartScan).toHaveBeenCalledWith(ZPUB, { persist: true, acknowledged: true }));
    expect(rememberedFingerprint(ZPUB)).toBeNull();
    expect(bookmarkStore.getSnapshot()).toEqual([]);
    await scan(onStartScan, setWallet, COMPLETE);
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(bookmarkStore.getSnapshot()).toEqual([expect.objectContaining({
      input: ZPUB, type: "wallet", grade: "B", score: 70, label: "Savings", scriptType: "p2wpkh", network: "mainnet", snapshotKey: SNAP,
    })]);
    expect(rememberedFingerprint(ZPUB)).toBe("deadbeef");
  });

  describe("a corrected account path reaches Create transaction", () => {
    const CORRECTED = "m/84'/0'/1'";
    /** Step 3 with the guessed path corrected and a typed fingerprint */
    async function correctPath() {
      paste(ZPUB);
      fireEvent.change(await screen.findByRole("textbox", { name: "Derivation path" }), { target: { value: CORRECTED } });
      await toStorage("deadbeef");
    }
    const prefill = () => renderHook(() => useKeyOrigin(walletKey(ZPUB, "p2wpkh"), ZPUB)).result.current;

    it("lock off: kept on the bookmark", async () => {
      const { onStartScan, setWallet, onFinish } = open("xpub");
      await correctPath();
      await rememberClear();
      await scan(onStartScan, setWallet, COMPLETE);
      await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
      expect(bookmarkStore.getSnapshot()[0]).toMatchObject({ accountPath: CORRECTED });
      const o = prefill();
      expect(o.accountPath).toBe(CORRECTED);
      expect(o.askPath).toBe(false);
    });

    it("lock on: on the vault entry, not in clear", async () => {
      expect(await enableLock("correct horse")).toBe(true);
      const { onStartScan, setWallet, onFinish } = open("xpub");
      await correctPath();
      fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
      await scan(onStartScan, setWallet, COMPLETE);
      await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(vaultEntry(placeholderFor(ZPUB))).toMatchObject({ accountPath: CORRECTED }));
      expect(JSON.stringify(localStorage)).not.toContain("84'/0'/1'");
      expect(prefill().accountPath).toBe(CORRECTED);
    });

    it("session only: in memory, nothing stored", async () => {
      const { onStartScan, setWallet, onFinish } = open("xpub");
      await correctPath();
      await sessionOnly();
      await scan(onStartScan, setWallet, COMPLETE);
      await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
      expect(JSON.stringify(localStorage)).not.toContain("84'/0'/1'");
      expect(prefill().accountPath).toBe(CORRECTED);
    });
  });

  it("a dismissal while the bookmark write lands still keeps the fingerprint and signer beside it", async () => {
    const { onStartScan, setWallet } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    await rememberClear();
    await scan(onStartScan, setWallet, COMPLETE);
    // The write is in flight (a promise): dismissed before it resolves
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(bookmarkStore.getSnapshot()).toHaveLength(1));
    await waitFor(() => expect(rememberedFingerprint(ZPUB)).toBe("deadbeef"));
    expect(getSigner(ZPUB_ID)).toBe("trezor");
  });

  it("Skip stores nothing", async () => {
    const { onStartScan, setWallet, onFinish } = open("xpub");
    paste(ZPUB);
    await toStorage(null);
    await rememberClear();
    await scan(onStartScan, setWallet, COMPLETE);
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(rememberedFingerprint(ZPUB)).toBeNull();
    expect(getSigner(ZPUB_ID)).toBeNull();
  });

  it("Save and sync turns the lock on before the scan starts and writes the bookmark only at completion", async () => {
    const { onStartScan, setWallet, onFinish, onClose } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    fireEvent.change(screen.getByPlaceholderText("My Coldcard"), { target: { value: "Savings" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByLabelText("Repeat the password"), { target: { value: "correct horse" } });
    let vaultAtStart: unknown = undefined;
    onStartScan.mockImplementation(() => { vaultAtStart = vaultStore.getSnapshot(); });
    fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1), { timeout: 20_000 });
    expect(onStartScan).toHaveBeenCalledWith(ZPUB, { persist: true, acknowledged: true });
    expect(vaultAtStart).not.toBeNull();
    // The vault is created empty of this wallet; nothing about it is written yet
    expect(bookmarkStore.getSnapshot()).toEqual([]);
    expect(vaultEntry(placeholderFor(ZPUB))).toBeNull();
    expect(storedKeys()).toEqual([]);
    await scan(onStartScan, setWallet, COMPLETE);
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    expect(bookmarkStore.getSnapshot()).toEqual([expect.objectContaining({ input: placeholderFor(ZPUB), locked: true, snapshotKey: SNAP })]);
    await waitFor(() => expect(vaultEntry(placeholderFor(ZPUB))).toMatchObject({ input: ZPUB, label: "Savings", fingerprint: "deadbeef", signer: "trezor" }));
    // Lock on: nothing in clear storage
    expect(storedKeys()).toEqual([]);
    expect(JSON.stringify(localStorage)).not.toContain("Savings");
  });

  it("session only writes nothing at completion (no bookmark, no ami-signer-*, no ami-fingerprint-*), the answers stay in memory", async () => {
    const { onStartScan, setWallet, onFinish } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    await sessionOnly();
    await scan(onStartScan, setWallet, COMPLETE);
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(bookmarkStore.getSnapshot()).toEqual([]);
    expect(vaultStore.getSnapshot()).toBeNull();
    expect(storedKeys()).toEqual([]);
    expect(getSigner(ZPUB_ID)).toBe("trezor");
    expect(rememberedFingerprint(ZPUB)).toBe("deadbeef");
  });

  it("an error writes nothing and closes", async () => {
    const { onStartScan, setWallet, onFinish, onClose } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    await rememberClear("Savings");
    await scan(onStartScan, setWallet, { phase: "error" });
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    expect(bookmarkStore.getSnapshot()).toEqual([]);
    expect(storedKeys()).toEqual([]);
    expect(getSigner(ZPUB_ID)).toBeNull();
    expect(rememberedFingerprint(ZPUB)).toBeNull();
  });

  it("a partial scan writes the bookmark without snapshotKey", async () => {
    const { onStartScan, setWallet, onFinish } = open("xpub");
    paste(ZPUB);
    await toStorage(null);
    await rememberClear();
    // A partial scan saves no snapshot (saved stays null), though its key is known
    await scan(onStartScan, setWallet, { ...COMPLETE, saved: null });
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    const list = bookmarkStore.getSnapshot();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ input: ZPUB, grade: "B" });
    expect(list[0]!.snapshotKey).toBeUndefined();
  });

  it("a wallet result shown before the scan starts does not end the sheet", async () => {
    const { onStartScan, setWallet, onFinish } = open("xpub");
    // Opened over another wallet's results
    setWallet(COMPLETE);
    paste(ZPUB);
    await toStorage(null);
    await rememberClear();
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1));
    setWallet(COMPLETE);
    expect(onFinish).not.toHaveBeenCalled();
    expect(bookmarkStore.getSnapshot()).toEqual([]);
  });

  it("session only with the lock on writes nothing; turning the lock off later stores no ami-signer-* for it", async () => {
    expect(await enableLock("correct horse")).toBe(true);
    const { onStartScan, setWallet, onFinish } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    expect(screen.getByText("Saved under your wallet lock.")).toBeTruthy();
    await sessionOnly();
    await waitFor(() => expect(onStartScan).toHaveBeenCalledWith(ZPUB, { persist: false, acknowledged: true }));
    await scan(onStartScan, setWallet, COMPLETE);
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(bookmarkStore.getSnapshot()).toEqual([]);
    expect(vaultEntry(placeholderFor(ZPUB))).toBeNull();
    expect(storedKeys()).toEqual([]);
    expect(getSigner(ZPUB_ID)).toBe("trezor");
    expect(await disableLock("correct horse")).toBe(true);
    expect(storedKeys()).toEqual([]);
  });

  it("dismissed at step 6: the scan is cancelled and nothing is written, even if it completes meanwhile", async () => {
    const { onStartScan, setWallet, onFinish, onClose, onCancelScan } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    await rememberClear("Savings");
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1));
    setWallet({ phase: "fetching" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onCancelScan).toHaveBeenCalledTimes(1);
    setWallet(COMPLETE);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onFinish).not.toHaveBeenCalled();
    expect(bookmarkStore.getSnapshot()).toEqual([]);
    expect(storedKeys()).toEqual([]);
    expect(getSigner(ZPUB_ID)).toBeNull();
  });

  it("dismissed before the scan starts: no cancel, just the close", async () => {
    const { onClose, onCancelScan } = open("xpub");
    paste(ZPUB);
    await toStorage(null);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onCancelScan).not.toHaveBeenCalled();
  });

  it("Lock now during the scan: the save at completion is refused, the sheet stays open with an alert, unlocking saves and closes", async () => {
    const { onStartScan, setWallet, onFinish } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByLabelText("Repeat the password"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1), { timeout: 20_000 });
    setWallet({ phase: "fetching" });
    lockNow();
    setWallet(COMPLETE);
    expect((await screen.findByText("The wallet lock was locked during the scan. Unlock it to save this wallet.")).getAttribute("role")).toBe("alert");
    expect(onFinish).not.toHaveBeenCalled();
    expect(bookmarkStore.getSnapshot()).toEqual([]);
    fireEvent.change(screen.getByTestId("unlock-wallets-password"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByTestId("unlock-wallets-submit"));
    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1), { timeout: 20_000 });
    expect(bookmarkStore.getSnapshot()).toEqual([expect.objectContaining({ input: placeholderFor(ZPUB), locked: true })]);
    await waitFor(() => expect(vaultEntry(placeholderFor(ZPUB))).toMatchObject({ input: ZPUB, fingerprint: "deadbeef", signer: "trezor" }));
  });

  it("Cancel during sync returns to step 5 and writes no bookmark, vault entry or snapshot", async () => {
    const { onStartScan, setWallet, onFinish, onClose, onCancelScan, onCancelSync } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByLabelText("Repeat the password"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1), { timeout: 20_000 });
    setWallet({ phase: "fetching", snapshotKey: SNAP, gapLimit: 20 });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelSync).toHaveBeenCalledWith("trezor");
    expect(onCancelScan).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "Keep this wallet?" })).toBeTruthy();
    expect(screen.getByText("Step 5 of 7")).toBeTruthy();
    // A late end of the cancelled scan changes nothing
    setWallet(COMPLETE);
    await new Promise((r) => setTimeout(r, 50));
    expect(onFinish).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(bookmarkStore.getSnapshot()).toEqual([]);
    expect(storedKeys()).toEqual([]);
    // Cancelled mid-fetch: no snapshot was written, none is forgotten
    expect(forgetWallet).not.toHaveBeenCalled();
    // The lock turned on at step 5 stays, holding nothing of this wallet
    expect(vaultStore.getSnapshot()).not.toBeNull();
    expect(vaultEntry(placeholderFor(ZPUB))).toBeNull();
    // Step 5 again: the scan starts over
    setWallet(IDLE);
    fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(2));
  });

  it("dismissed after a refused save: the snapshot the scan wrote is forgotten", async () => {
    const { onStartScan, setWallet, onFinish, onClose, onCancelScan } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByLabelText("Repeat the password"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1), { timeout: 20_000 });
    setWallet({ phase: "fetching" });
    lockNow();
    setWallet(COMPLETE);
    await screen.findByText("The wallet lock was locked during the scan. Unlock it to save this wallet.");
    // The unlock prompt's own Cancel dismisses the sheet (the step's Cancel is not shown beside it)
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelScan).toHaveBeenCalledTimes(1);
    expect(forgetWallet).toHaveBeenCalledWith(SNAP);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onFinish).not.toHaveBeenCalled();
    expect(bookmarkStore.getSnapshot()).toEqual([]);
  });

  it("no Cancel while the bookmark is being written", async () => {
    const { onStartScan, setWallet } = open("xpub");
    paste(ZPUB);
    await toStorage(null);
    await sessionOnly();
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1));
    setWallet({ phase: "fetching" });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    setWallet({ ...COMPLETE, phase: "complete" });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("Cancel at the scan's end forgets only a snapshot this scan created: a wallet saved before keeps its snapshot and labels", async () => {
    const { onStartScan, setWallet, onCancelSync } = open("xpub");
    paste(ZPUB);
    await toStorage(null);
    await rememberClear();
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1));
    // A full rescan of a saved wallet, stopped while its snapshot is written
    setWallet({ phase: "analyzing", snapshotKey: SNAP, savedBefore: true });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelSync).toHaveBeenCalledTimes(1);
    expect(forgetWallet).not.toHaveBeenCalled();
    // A fresh wallet, same moment: its snapshot goes
    setWallet(IDLE);
    await screen.findByRole("heading", { name: "Keep this wallet?" });
    await rememberClear();
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(2));
    setWallet({ phase: "analyzing", snapshotKey: SNAP });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(forgetWallet).toHaveBeenCalledWith(SNAP);
  });

  it("a saved wallet's quick refresh dismissed at the refused save keeps its snapshot", async () => {
    const { onStartScan, setWallet, onCancelScan } = open("trezor");
    paste(ZPUB);
    await toStorage("deadbeef");
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByLabelText("Repeat the password"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
    await waitFor(() => expect(onStartScan).toHaveBeenCalledTimes(1), { timeout: 20_000 });
    setWallet({ phase: "fetching" });
    lockNow();
    setWallet({ ...COMPLETE, saved: { scannedAt: 1, status: "refreshing", newTxs: 0 }, savedBefore: true });
    await screen.findByText("The wallet lock was locked during the scan. Unlock it to save this wallet.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelScan).toHaveBeenCalledTimes(1);
    expect(forgetWallet).not.toHaveBeenCalled();
  });

  it("dismissed while the bookmark write is in flight: the bookmark lands and its snapshot stays", async () => {
    const { onStartScan, setWallet, onClose, onFinish } = open("xpub");
    paste(ZPUB);
    await toStorage(null);
    await rememberClear();
    await scan(onStartScan, setWallet, COMPLETE);
    // The bookmark write started in the effect above; the close comes before it resolves
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(bookmarkStore.getSnapshot()).toEqual([expect.objectContaining({ snapshotKey: SNAP })]));
    expect(forgetWallet).not.toHaveBeenCalled();
    expect(onFinish).not.toHaveBeenCalled();
  });
});
