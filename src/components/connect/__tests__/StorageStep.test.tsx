// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});

const lock = { on: false, unlocked: false };
const enableLock = vi.fn(async (_pw: string) => true);
const unlock = vi.fn(async (_pw: string) => {});
const addPasskey = vi.fn(async (_pw: string, _label: string): Promise<"ok" | "no-prf" | "locked" | "failed"> => "ok");
const unlockWithPasskey = vi.fn(async () => {});
let keys: { credId: string; label: string; createdAt: number }[] = [];
vi.mock("@/hooks/walletVault", () => ({
  useWalletLock: () => lock,
  usePasskeys: () => keys,
  enableLock: (pw: string) => enableLock(pw),
  unlock: (pw: string) => unlock(pw),
  addPasskey: (pw: string, label: string) => addPasskey(pw, label),
  unlockWithPasskey: () => unlockWithPasskey(),
}));
let possible = false;
vi.mock("@/lib/crypto/passkey", async (orig) => ({
  ...(await orig<typeof import("@/lib/crypto/passkey")>()),
  passkeyPossible: async () => possible,
}));
const settings = { enableCache: true };
const saveAnalysisSettings = vi.fn();
vi.mock("@/lib/analysis/settings", async (orig) => ({
  ...(await orig<typeof import("@/lib/analysis/settings")>()),
  getAnalysisSettings: () => settings,
  saveAnalysisSettings: (s: unknown) => saveAnalysisSettings(s),
}));
const idbClear = vi.fn(async () => {});
vi.mock("@/lib/api/idb-cache", async (orig) => ({
  ...(await orig<typeof import("@/lib/api/idb-cache")>()),
  idbClear: () => idbClear(),
}));

import { StorageStep, isSafariBrowser } from "../StorageStep";

const CLEAR_WARNING = "Anyone using this browser profile can open this wallet and see its addresses and balance.";
const SAFARI_NOTE = "Safari deletes this site's stored data after 7 days without a visit. To keep this wallet longer, use the app or add this site to the Home Screen.";
const CACHE_LINE = "Saved wallets need 'Persist cache' for instant reopening; it is off, so each open rescans.";
const NO_PRF = "This passkey cannot unlock wallets here (its password manager does not support it). The password still works.";
const SAFARI_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

const setUa = (ua: string) => Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });

beforeEach(() => {
  Object.assign(lock, { on: false, unlocked: false });
  settings.enableCache = true;
  enableLock.mockClear();
  idbClear.mockClear();
  saveAnalysisSettings.mockClear();
  unlock.mockClear();
  addPasskey.mockClear();
  unlockWithPasskey.mockClear();
  possible = false;
  keys = [];
  setUa(CHROME_UA);
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
});
afterEach(cleanup);

const save = () => screen.getByRole("button", { name: "Save and sync" }) as HTMLButtonElement;
const pw = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("StorageStep (web)", () => {
  it("lock off: encrypt checked, two password fields, Save disabled under 8 characters or on mismatch", async () => {
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    expect((screen.getByRole("radio", { name: /Remember on this device/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Encrypt with a password" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/Encrypted with your password\. While unlocked/)).toBeTruthy();
    expect((screen.getByPlaceholderText("My Coldcard") as HTMLInputElement).maxLength).toBe(40);
    expect(save().disabled).toBe(true);
    pw("Password", "short");
    pw("Repeat the password", "short");
    expect(save().disabled).toBe(true);
    pw("Password", "correct horse");
    pw("Repeat the password", "correct horsf");
    expect(save().disabled).toBe(true);
    pw("Repeat the password", "correct horse");
    expect(save().disabled).toBe(false);
    fireEvent.change(screen.getByPlaceholderText("My Coldcard"), { target: { value: "  Savings " } });
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: "remember", encrypt: true, name: "Savings" }));
    expect(enableLock).toHaveBeenCalledWith("correct horse");
  });

  it("turning the lock on offers to clear the response cache (checked by default)", async () => {
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    const box = screen.getByRole("checkbox", { name: "Also clear the response cache" }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    pw("Password", "correct horse");
    pw("Repeat the password", "correct horse");
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(idbClear).toHaveBeenCalledTimes(1);
    cleanup();
    idbClear.mockClear();
    render(<StorageStep onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Also clear the response cache" }));
    pw("Password", "correct horse");
    pw("Repeat the password", "correct horse");
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(idbClear).not.toHaveBeenCalled();
  });

  it("a cache that cannot be cleared says so and stays on the step (the lock is on)", async () => {
    idbClear.mockRejectedValueOnce(new Error("blocked"));
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    pw("Password", "correct horse");
    pw("Repeat the password", "correct horse");
    fireEvent.click(save());
    expect((await screen.findByRole("alert")).textContent).toBe("The response cache could not be cleared. Clear it under API Cache in the settings.");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a lock that cannot be turned on shows an error and does not start the scan", async () => {
    enableLock.mockResolvedValueOnce(false);
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    pw("Password", "correct horse");
    pw("Repeat the password", "correct horse");
    fireEvent.click(save());
    expect((await screen.findByRole("alert")).textContent).toBe("The wallet lock could not be updated. Browser storage may be full.");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("unchecking shows the clear warning and saves without a password", async () => {
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    expect(screen.queryByText(CLEAR_WARNING)).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Encrypt with a password" }));
    expect(screen.getByText(CLEAR_WARNING)).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: "remember", encrypt: false, name: "" }));
    expect(enableLock).not.toHaveBeenCalled();
  });

  it("only this session: the session line, no fields, Sync starts with the session choice", async () => {
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole("radio", { name: /Only this session/ }));
    expect(screen.getByText("Closing or reloading this tab forgets the wallet.")).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: "session", name: "" }));
    expect(enableLock).not.toHaveBeenCalled();
  });

  it("lock on and unlocked: no fields, the saved-under-lock line", () => {
    Object.assign(lock, { on: true, unlocked: true });
    render(<StorageStep onSubmit={vi.fn()} />);
    expect(screen.getByText("Saved under your wallet lock.")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Encrypt with a password" })).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(save().disabled).toBe(false);
  });

  it("lock on and locked: one password field, no clear option; a wrong password stays here", async () => {
    Object.assign(lock, { on: true, unlocked: false });
    const { WrongPasswordError } = await import("@/lib/crypto/envelope");
    unlock.mockRejectedValueOnce(new WrongPasswordError());
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    expect(screen.getAllByLabelText(/password/i)).toHaveLength(1);
    expect(screen.queryByRole("checkbox", { name: "Encrypt with a password" })).toBeNull();
    expect(screen.queryByText(CLEAR_WARNING)).toBeNull();
    pw("Wallet lock password", "correct horse");
    fireEvent.click(save());
    expect((await screen.findByRole("alert")).textContent).toBe("Wrong password. Try again.");
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: "remember", encrypt: true, name: "" }));
    expect(unlock).toHaveBeenCalledTimes(2);
  });

  it("the passkey checkbox is hidden when passkeyPossible is false", async () => {
    render(<StorageStep onSubmit={vi.fn()} />);
    await screen.findByLabelText("Repeat the password");
    await Promise.resolve();
    expect(screen.queryByRole("checkbox", { name: "Also unlock with a passkey" })).toBeNull();
  });

  it("Also unlock with a passkey (checked by default): the lock is turned on, then the passkey is added with the same password", async () => {
    possible = true;
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    expect((await screen.findByRole("checkbox", { name: "Also unlock with a passkey" }) as HTMLInputElement).checked).toBe(true);
    pw("Password", "correct horse");
    pw("Repeat the password", "correct horse");
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: "remember", encrypt: true, name: "" }));
    expect(enableLock).toHaveBeenCalledWith("correct horse");
    expect(addPasskey).toHaveBeenCalledWith("correct horse", "Passkey");
  });

  it("a passkey without PRF keeps the password lock and stays on the step with the message", async () => {
    possible = true;
    addPasskey.mockResolvedValueOnce("no-prf");
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    await screen.findByRole("checkbox", { name: "Also unlock with a passkey" });
    pw("Password", "correct horse");
    pw("Repeat the password", "correct horse");
    fireEvent.click(save());
    expect((await screen.findByRole("alert")).textContent).toContain(NO_PRF);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("lock on and locked with a passkey: Unlock with passkey starts the scan; a failure keeps the password field", async () => {
    Object.assign(lock, { on: true, unlocked: false });
    keys = [{ credId: "c1", label: "Passkey", createdAt: 0 }];
    const { PasskeyError } = await import("@/lib/crypto/passkey");
    unlockWithPasskey.mockRejectedValueOnce(new PasskeyError("cancelled"));
    const onSubmit = vi.fn();
    render(<StorageStep onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole("button", { name: "Unlock with passkey" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Passkey unlock did not work. Use the password.");
    expect(document.activeElement).toBe(screen.getByLabelText("Wallet lock password"));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Unlock with passkey" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: "remember", encrypt: true, name: "" }));
  });

  it("Safari UA shows the 7-day note", () => {
    setUa(SAFARI_UA);
    render(<StorageStep onSubmit={vi.fn()} />);
    expect(screen.getByText(SAFARI_NOTE)).toBeTruthy();
  });

  it("no 7-day note in Chrome, Chrome on iOS, or Safari added to the Home Screen", () => {
    expect(isSafariBrowser(CHROME_UA, false)).toBe(false);
    expect(isSafariBrowser(SAFARI_UA.replace("Version/17.5", "CriOS/126.0"), false)).toBe(false);
    expect(isSafariBrowser(SAFARI_UA, true)).toBe(false);
    expect(isSafariBrowser(SAFARI_UA, false)).toBe(true);
    render(<StorageStep onSubmit={vi.fn()} />);
    expect(screen.queryByText(SAFARI_NOTE)).toBeNull();
  });

  it("enableCache off shows the Persist cache line", () => {
    render(<StorageStep onSubmit={vi.fn()} />);
    expect(screen.queryByText(CACHE_LINE)).toBeNull();
    cleanup();
    settings.enableCache = false;
    render(<StorageStep onSubmit={vi.fn()} />);
    expect(screen.getByText(CACHE_LINE)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on Persist cache" }));
    expect(saveAnalysisSettings).toHaveBeenCalledWith(expect.objectContaining({ enableCache: true }));
  });
});

describe("StorageStep (apps)", () => {
  afterEach(() => { vi.unstubAllEnvs(); localStorage.clear(); });

  it("Remember in this app shows the app lock state; Turn on app lock opens the settings", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    const { StorageStep: NativeStep } = await import("../StorageStep");
    const { OPEN_SETTINGS_EVENT } = await import("@/components/native/SupportCard");
    const { appLockStore } = await import("@/components/native/AppLock");
    const opened = vi.fn();
    window.addEventListener(OPEN_SETTINGS_EVENT, opened);
    const onSubmit = vi.fn();
    render(<NativeStep onSubmit={onSubmit} />);
    expect(screen.getByRole("radio", { name: /Remember in this app/ })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Encrypt with a password" })).toBeNull();
    expect(screen.getByText("App lock: off. Anyone who can open this app sees this wallet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on app lock" }));
    expect(opened).toHaveBeenCalledTimes(1);
    window.removeEventListener(OPEN_SETTINGS_EVENT, opened);
    appLockStore.set(true);
    expect(await screen.findByText("App lock: on")).toBeTruthy();
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: "remember", encrypt: false, name: "" }));
    expect(enableLock).not.toHaveBeenCalled();
  });
});
