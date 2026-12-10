import { test, expect } from "@playwright/test";
import { CUSTOM_BACKEND, mockTauri } from "./tauri-mock";
import { DESCRIPTOR, FP, mockWallet, signPsbt } from "../helpers/test-wallet";

/**
 * Create transaction signed on a USB hardware wallet in the desktop build: the hw_*
 * commands are answered in Node by a fake device that signs with the test wallet's key
 * (the Rust side and bhwi are covered by cargo tests; a real device by hand).
 */

const RECIPIENT = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const DEVICE = { id: "hid:2c97:0001:e2e", kind: "ledger", model: "nanoSPlus", label: "Ledger Nano S Plus", needsUnlock: false };

test("build, sign on the USB device, and open it for broadcast", async ({ page }) => {
  const calls: string[] = [];
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
  await mockTauri(page, {
    local: CUSTOM_BACKEND,
    routes: async (p) => { await mockWallet(p); },
    hw: (cmd, a) => {
      calls.push(cmd);
      if (cmd === "hw_list") return [DEVICE];
      if (cmd === "hw_fingerprint") return FP;
      if (cmd === "hw_sign_psbt") return signPsbt(String(a.psbtBase64));
      throw "unsupported";
    },
  });

  await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: /Coin Selection Advisor/ }).click();
  const selector = page.getByTestId("coin-selector");
  await selector.getByLabel("Amount (sats)").fill("80000");
  await selector.getByLabel("Recipient address (optional)").fill(RECIPIENT);
  await selector.getByRole("button", { name: "Suggest selection" }).click();
  await selector.getByTestId("plan-create-tx").first().click();

  const dialog = page.getByTestId("create-tx-dialog");
  await dialog.getByTestId("create-tx-build").click();
  // The USB tab comes first in the desktop app (the default stays File, the last-used tab is remembered)
  await expect(dialog.getByRole("tab").first()).toHaveAttribute("data-testid", "psbt-tab-usb");
  await expect(dialog.getByTestId("psbt-tab-file")).toHaveAttribute("aria-selected", "true");
  await dialog.getByTestId("psbt-tab-usb").click();
  await expect(dialog.getByTestId("usb-fingerprint")).toHaveText(FP);
  await dialog.getByTestId("usb-sign").click();
  await expect(dialog.getByTestId("psbt-match")).toBeVisible();
  await dialog.getByTestId("psbt-continue").click();

  await expect(dialog).toBeHidden();
  await expect(page.getByText("Signed, ready to broadcast")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("broadcast-open")).toBeEnabled();
  expect(calls).toEqual(["hw_list", "hw_fingerprint", "hw_sign_psbt"]);
});
