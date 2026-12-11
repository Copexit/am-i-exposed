import { test, expect, type Page } from "@playwright/test";
import { CUSTOM_BACKEND, mockTauri } from "./tauri-mock";
import { FP, MASTER, mockWallet } from "../helpers/test-wallet";

/**
 * Connect a wallet over USB in the desktop build: the hw_* commands are answered in Node by a
 * fake device holding the test wallet's key (the Rust side is covered by cargo tests, a real device by hand).
 */

const COLDCARD = { id: "hid:d13e:cc10:e2e", kind: "coldcard", model: "mk4", label: "Coldcard Mk4", needsUnlock: false };
const BITBOX = { id: "hid:03eb:2403:e2e", kind: "bitbox02", model: "bitbox02-btconly", label: "BitBox02", needsUnlock: false };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
});

/** Records the callback of the hw-pairing-code listener, so a test can emit the event as Rust does. */
async function capturePairingListener(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: Record<string, unknown>) => Promise<unknown> }; __e2ePairing?: unknown };
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = (cmd, args = {}) => {
      if (cmd === "plugin:event|listen" && args.event === "hw-pairing-code") w.__e2ePairing = args.handler;
      return orig(cmd, args);
    };
  });
}

test("Coldcard over USB: Taproot account read, confirmed, synced to results", async ({ page }) => {
  const calls: [string, unknown][] = [];
  await mockTauri(page, {
    local: CUSTOM_BACKEND,
    routes: async (p) => { await mockWallet(p); },
    hw: (cmd, a) => {
      calls.push([cmd, a.path]);
      if (cmd === "hw_list") return [COLDCARD];
      if (cmd === "hw_fingerprint") return FP;
      if (cmd === "hw_xpub") return MASTER.derive(String(a.path)).publicExtendedKey;
      throw "unsupported";
    },
  });

  await page.goto("/#connect=coldcard-mk4");
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Export from Coldcard Mk4" })).toBeVisible({ timeout: 20_000 });
  await sheet.getByRole("radio", { name: "USB" }).click();
  await expect(sheet.getByRole("button", { name: "Coldcard Mk4" })).toHaveAttribute("aria-pressed", "true");
  await sheet.locator("summary", { hasText: "Advanced" }).click();
  await sheet.getByLabel("Wallet type").selectOption("p2tr");
  await sheet.getByRole("button", { name: "Read from device" }).click();

  await expect(sheet.getByRole("heading", { name: "Check the wallet" })).toBeVisible();
  await expect(sheet.getByText(FP, { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Yes, continue" }).click();
  await expect(sheet.getByRole("heading", { name: "Who sees this wallet" })).toBeVisible();
  await sheet.getByRole("button", { name: /^Continue( anyway)?$/ }).click();
  await sheet.getByRole("radio", { name: /Only this session/ }).check();
  await sheet.getByRole("button", { name: "Sync" }).click();

  await expect(page.getByTestId("wallet-results")).toBeVisible({ timeout: 30_000 });
  expect(calls).toEqual([["hw_list", undefined], ["hw_fingerprint", undefined], ["hw_xpub", "m/86'/0'/0'"]]);
});

test("BitBox02 over USB: the pairing code shows while the device is read", async ({ page }) => {
  const calls: string[] = [];
  let release: () => void = () => {};
  const paired = new Promise<void>((r) => { release = r; });
  // A saved server: a first run would open the server setup over the sheet
  await mockTauri(page, {
    local: CUSTOM_BACKEND,
    hw: async (cmd, a) => {
      calls.push(cmd);
      if (cmd === "hw_list") return [BITBOX];
      if (cmd === "hw_fingerprint") { await paired; return FP; }
      if (cmd === "hw_xpub") return MASTER.derive(String(a.path)).publicExtendedKey;
      throw "unsupported";
    },
  });
  await capturePairingListener(page);

  await page.goto("/#connect=bitbox02");
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("radio", { name: "USB" })).toHaveAttribute("aria-checked", "true", { timeout: 20_000 });
  await sheet.getByRole("button", { name: "Read from device" }).click();

  await expect.poll(() => calls).toContain("hw_fingerprint");
  await page.evaluate(() => {
    const w = window as unknown as { __e2ePairing: number; __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void } };
    w.__TAURI_INTERNALS__.runCallback(w.__e2ePairing, { event: "hw-pairing-code", id: 1, payload: "1234 5678" });
  });
  await expect(sheet.getByTestId("usb-pairing-code")).toHaveText("1234 5678");
  await expect(sheet.getByText("Check that the BitBox02 shows the same code.")).toBeVisible();

  release();
  await expect(sheet.getByRole("heading", { name: "Check the wallet" })).toBeVisible();
  await expect(sheet.getByTestId("usb-pairing-code")).toBeHidden();
});
