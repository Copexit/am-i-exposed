import { test, expect, type Locator } from "@playwright/test";
import { mockMempoolApi } from "./helpers/mock-api";
import { DESCRIPTOR, FP, MASTER, XPUB, mockWallet } from "./helpers/test-wallet";

const RECIPIENT = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const TXID = "0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4";

// Tests that check the xpub warning itself start without the session ack
const WARNS = /^onboarding scan/;

test.beforeEach(async ({ page }, testInfo) => {
  await page.addInitScript((ack) => {
    if (ack) sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  }, !WARNS.test(testInfo.title));
  await mockMempoolApi(page);
});

/** The connection step (public mempool.space here), then the storage step: session only starts the scan */
async function continueConnection(sheet: Locator) {
  await expect(sheet.getByRole("heading", { name: "Who sees this wallet" })).toBeVisible();
  await sheet.getByRole("button", { name: /^Continue( anyway)?$/ }).click();
  await expect(sheet.getByRole("heading", { name: "Keep this wallet?" })).toBeVisible();
  await sheet.getByRole("radio", { name: /Only this session/ }).check();
  await sheet.getByRole("button", { name: "Sync" }).click();
}

test("connect from the landing: Coldcard Mk4, wallet file, results", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("connect-device-coldcard-mk4").click();
  await expect(sheet.getByRole("heading", { name: "Export from Coldcard Mk4" })).toBeVisible();

  const json = JSON.stringify({
    chain: "BTC",
    xfp: FP.toUpperCase(),
    bip84: { deriv: "m/84'/0'/0'", xpub: MASTER.derive("m/84'/0'/0'").publicExtendedKey },
  });
  await sheet.getByTestId("connect-file").setInputFiles({
    name: "coldcard-export.json",
    mimeType: "application/json",
    buffer: Buffer.from(json),
  });
  await sheet.getByRole("button", { name: "Yes, continue" }).click();
  await expect(sheet.getByRole("heading", { name: "Who sees this wallet" })).toBeVisible();
  await sheet.getByRole("button", { name: /^Continue( anyway)?$/ }).click();
  // Storage: remembered, encrypted (the default), under a new wallet lock
  await expect(sheet.getByRole("heading", { name: "Keep this wallet?" })).toBeVisible();
  await sheet.getByPlaceholder("My Coldcard").fill("Savings");
  await sheet.getByLabel("Password", { exact: true }).fill("correct horse");
  await sheet.getByLabel("Repeat the password").fill("correct horse");
  await sheet.getByRole("button", { name: "Save and sync" }).click();
  // The sheet closes as the scan completes, over the results; the hash keeps the placeholder
  await expect(page.getByTestId("wallet-results")).toBeVisible({ timeout: 30_000 });
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/#xpub=wallet-locked:[0-9a-f]{16}$/);
  const stored = await page.evaluate(() => ({ vault: localStorage.getItem("ami-wallet-vault"), all: JSON.stringify(localStorage) }));
  expect(stored.vault).not.toBeNull();
  expect(stored.all).not.toContain("Savings");
});

test("deep link opens the right device", async ({ page }) => {
  await page.goto("/#connect=passport");
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Export from Passport" })).toBeVisible({ timeout: 15_000 });
  await expect(sheet.getByRole("radio", { name: "Scan QR" })).toHaveAttribute("aria-checked", "true");

  await page.goto("/#connect=nope");
  await expect(page.getByRole("dialog").getByTestId("connect-device-passport")).toBeVisible();
});

test("header menu opens the sheet from another page", async ({ page }) => {
  await page.goto("/about/");
  await page.getByRole("button", { name: "Wallets" }).click();
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  await expect(page).toHaveURL(/\/#connect$/);
  await expect(page.getByRole("dialog").getByTestId("connect-device-passport")).toBeVisible({ timeout: 15_000 });
});

test("Escape from the header menu sheet keeps the tx result, without a second analysis", async ({ page }) => {
  const txRequests: string[] = [];
  page.on("request", (req) => {
    if (new RegExp(`/api/tx/${TXID}$`).test(req.url().split("?")[0]!)) txRequests.push(req.url());
  });

  await page.goto(`/#tx=${TXID}`);
  const score = page.getByTestId("score-display");
  await expect(score).toBeVisible({ timeout: 15_000 });
  await page.waitForLoadState("networkidle");
  const before = txRequests.length;
  expect(before).toBeGreaterThan(0);

  await page.getByRole("button", { name: "Wallets" }).click();
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("connect-device-passport")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(score).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#tx=${TXID}$`));
  expect(txRequests.length).toBe(before);
});

test("origin-less key + fingerprint, session only, then Create transaction does not ask for it", async ({ page }) => {
  await mockWallet(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("connect-device-xpub").click();
  // An origin-less taproot key: the mocked wallet is P2TR, and without a key origin the fingerprint is asked
  await sheet.getByRole("textbox").fill(`tr(${XPUB}/<0;1>/*)`);
  await sheet.getByRole("button", { name: "Continue" }).click();
  await expect(sheet.getByRole("heading", { name: "Check the wallet" })).toBeVisible();
  await sheet.getByRole("textbox", { name: "Master fingerprint" }).fill(FP);
  await sheet.getByRole("button", { name: "Yes, continue" }).click();
  await continueConnection(sheet);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });

  await page.getByRole("button", { name: /Coin Selection Advisor/ }).click();
  const selector = page.getByTestId("coin-selector");
  await selector.getByLabel("Amount (sats)").fill("80000");
  await selector.getByLabel("Recipient address (optional)").fill(RECIPIENT);
  await selector.getByRole("button", { name: "Suggest selection" }).click();
  await selector.getByTestId("plan-create-tx").first().click();
  const dialog = page.getByTestId("create-tx-dialog");
  await expect(dialog.getByTestId("create-tx-recipient")).toHaveText(RECIPIENT);
  await expect(dialog.locator('[data-testid="create-tx-fingerprint"]')).toHaveCount(0);
});

test("onboarding scan shows no xpub warning; a later paste in the main field does", async ({ page }) => {
  await mockWallet(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("connect-device-xpub").click();
  await sheet.getByRole("textbox").fill(DESCRIPTOR);
  await sheet.getByRole("button", { name: "Continue" }).click();
  await sheet.getByRole("button", { name: "Yes, continue" }).click();
  await continueConnection(sheet);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
  const warning = page.getByRole("alertdialog", { name: "Privacy Warning - Wallet Scan" });
  await expect(warning).toHaveCount(0);

  // The sheet's acknowledgment is for that wallet only: a paste in the main field still warns
  await page.getByRole("button", { name: /New scan/ }).first().click();
  await page.getByTestId("address-input").fill(XPUB);
  await page.getByTestId("scan-button").click();
  await expect(warning).toBeVisible();
});
