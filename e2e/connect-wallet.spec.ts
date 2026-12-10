import { test, expect } from "@playwright/test";
import { mockMempoolApi } from "./helpers/mock-api";
import { FP, MASTER } from "./helpers/test-wallet";

const TXID = "0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
  await mockMempoolApi(page);
});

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
  await expect(page.getByTestId("wallet-results")).toBeVisible({ timeout: 20_000 });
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
