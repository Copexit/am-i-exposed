// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});

const lock = { on: true, unlocked: true };
let keys: { credId: string; label: string; createdAt: number }[] = [];
const addPasskey = vi.fn(async (_pw: string, _label: string): Promise<"ok" | "no-prf" | "locked" | "failed"> => "ok");
const removePasskey = vi.fn(async (_id: string): Promise<"ok" | "failed"> => "ok");
const unlock = vi.fn(async (_pw: string) => {});
const unlockWithPasskey = vi.fn(async () => {});
vi.mock("@/hooks/walletVault", () => ({
  useWalletLock: () => lock,
  usePasskeys: () => keys,
  addPasskey: (pw: string, label: string) => addPasskey(pw, label),
  removePasskey: (id: string) => removePasskey(id),
  unlock: (pw: string) => unlock(pw),
  unlockWithPasskey: () => unlockWithPasskey(),
  disableLock: vi.fn(),
  enableLock: vi.fn(),
  forgetLockedWallets: vi.fn(),
  lockNow: vi.fn(),
  sealPassPending: () => false,
}));
vi.mock("@/lib/crypto/passkey", async (orig) => ({
  ...(await orig<typeof import("@/lib/crypto/passkey")>()),
  passkeyPossible: async () => true,
}));

import { WalletLockSettings } from "../WalletLockSettings";
import { UnlockWalletsPrompt } from "@/components/history/UnlockWalletsPrompt";
import { PasskeyError } from "@/lib/crypto/passkey";
import { WrongPasswordError } from "@/lib/crypto/envelope";

const NO_PRF = "This passkey cannot unlock wallets here (its password manager does not support it). The password still works.";
const SCOPE = "A passkey unlocks the same encrypted data as the password. It does not make the unlocked wallet safer: while unlocked, code running on this page can use the key.";
const KEYS = [
  { credId: "c1", label: "Passkey", createdAt: Date.UTC(2026, 11, 1, 12) },
  { credId: "c2", label: "Passkey", createdAt: Date.UTC(2026, 11, 9, 12) },
];

beforeEach(() => {
  Object.assign(lock, { on: true, unlocked: true });
  keys = [];
  for (const f of [addPasskey, removePasskey, unlock, unlockWithPasskey]) f.mockClear();
});
afterEach(cleanup);

const addFlow = async (password: string) => {
  fireEvent.click(await screen.findByRole("button", { name: "Add a passkey" }));
  fireEvent.change(screen.getByTestId("wallet-lock-password"), { target: { value: password } });
  fireEvent.click(screen.getByTestId("wallet-lock-submit"));
};

describe("WalletLockSettings passkeys", () => {
  it("settings lists passkeys and removes one", async () => {
    keys = KEYS;
    render(<WalletLockSettings />);
    const items = within(screen.getByTestId("wallet-lock-passkeys")).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    const d1 = new Date(KEYS[0]!.createdAt).toLocaleDateString("en");
    expect(items[0]!.textContent).toContain("Passkey");
    expect(items[0]!.textContent).toContain(d1);
    expect(screen.getByText(SCOPE)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: `Remove Passkey, added ${d1}` }));
    await waitFor(() => expect(removePasskey).toHaveBeenCalledWith("c1"));
  });

  it("the passkey list hides while another form (Turn off) is open", () => {
    keys = KEYS;
    render(<WalletLockSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(screen.queryByTestId("wallet-lock-passkeys")).toBeNull();
  });

  it("while locked: the list without Remove, no Add a passkey", async () => {
    keys = KEYS;
    Object.assign(lock, { on: true, unlocked: false });
    render(<WalletLockSettings />);
    expect(within(screen.getByTestId("wallet-lock-passkeys")).getAllByRole("listitem")).toHaveLength(2);
    await Promise.resolve();
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a passkey" })).toBeNull();
  });

  it("Add a passkey asks for the password and adds it with the protection sentence", async () => {
    render(<WalletLockSettings />);
    await addFlow("correct horse");
    expect(screen.getByText(SCOPE)).toBeTruthy();
    await waitFor(() => expect(addPasskey).toHaveBeenCalledWith("correct horse", "Passkey"));
    await waitFor(() => expect(screen.queryByTestId("wallet-lock-password")).toBeNull());
  });

  it('no-prf result shows "This passkey cannot unlock wallets here (its password manager does not support it). The password still works."', async () => {
    addPasskey.mockResolvedValueOnce("no-prf");
    render(<WalletLockSettings />);
    await addFlow("correct horse");
    expect((await screen.findByTestId("wallet-lock-passkey-no-prf")).textContent).toContain(NO_PRF);
  });

  it("a wrong password stays in the form", async () => {
    addPasskey.mockRejectedValueOnce(new WrongPasswordError());
    render(<WalletLockSettings />);
    await addFlow("nope");
    expect((await screen.findByRole("alert")).textContent).toBe("Wrong password. Try again.");
    expect(screen.getByTestId("wallet-lock-password")).toBeTruthy();
  });
});

describe("UnlockWalletsPrompt passkey", () => {
  it("no passkeys: no passkey button", () => {
    render(<UnlockWalletsPrompt onUnlocked={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Unlock with passkey" })).toBeNull();
  });

  it("Unlock with passkey falls back to the password field with the message on failure", async () => {
    keys = KEYS;
    unlockWithPasskey.mockRejectedValueOnce(new PasskeyError("cancelled"));
    const onUnlocked = vi.fn();
    render(<UnlockWalletsPrompt onUnlocked={onUnlocked} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Unlock with passkey" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Passkey unlock did not work. Use the password.");
    const field = screen.getByTestId("unlock-wallets-password");
    expect(document.activeElement).toBe(field);
    expect(onUnlocked).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "correct horse" } });
    fireEvent.click(screen.getByTestId("unlock-wallets-submit"));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
    expect(unlock).toHaveBeenCalledWith("correct horse");
  });

  it("Unlock with passkey that works runs onUnlocked", async () => {
    keys = KEYS;
    const onUnlocked = vi.fn();
    render(<UnlockWalletsPrompt onUnlocked={onUnlocked} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Unlock with passkey" }));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
  });
});

describe("WalletLockSettings idle row and copy", () => {
  it("every idle action is 44 px tall, locked and unlocked", () => {
    for (const state of [{ on: true, unlocked: false }, { on: true, unlocked: true }, { on: false, unlocked: false }]) {
      Object.assign(lock, state);
      render(<WalletLockSettings />);
      const buttons = screen.getAllByRole("button");
      expect(buttons.length).toBeGreaterThan(0);
      for (const b of buttons) expect(b.className).toContain("min-h-[44px]");
      cleanup();
    }
  });

  it("the status names everything the lock covers, and turning it on states the in-memory caveat", () => {
    Object.assign(lock, { on: true, unlocked: false });
    render(<WalletLockSettings />);
    expect(screen.getByTestId("wallet-lock-status").textContent).toContain("saved scans");
    cleanup();
    Object.assign(lock, { on: false, unlocked: false });
    render(<WalletLockSettings />);
    expect(screen.getByTestId("wallet-lock-status").textContent).toContain("saved scans");
    fireEvent.click(screen.getByTestId("wallet-lock-enable"));
    expect(screen.getByText(/cannot be copied out, but code running on this page can still use it/)).toBeTruthy();
  });
});
