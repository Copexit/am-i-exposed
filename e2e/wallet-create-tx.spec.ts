import { test, expect } from "@playwright/test";
import { mockMempoolApi } from "./helpers/mock-api";
import { DESCRIPTOR, mockWallet, signPsbt } from "./helpers/test-wallet";

const RECIPIENT = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
  await mockMempoolApi(page);
  await mockWallet(page);
});

for (const width of [1440, 390]) {
  test(`create a transaction from a plan, sign it, and open it for broadcast at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
    await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: /Coin Selection Advisor/ }).click();
    const selector = page.getByTestId("coin-selector");
    await selector.getByLabel("Amount (sats)").fill("80000");
    await selector.getByRole("button", { name: "Suggest selection" }).click();
    // No recipient yet: the button explains what is missing
    await expect(selector.getByTestId("plan-create-tx").first()).toBeDisabled();
    await selector.getByLabel("Recipient address (optional)").fill(RECIPIENT);
    await selector.getByRole("button", { name: "Suggest selection" }).click();
    await selector.getByTestId("plan-create-tx").first().click();

    const dialog = page.getByTestId("create-tx-dialog");
    await expect(dialog.getByTestId("create-tx-recipient")).toHaveText(RECIPIENT);
    await dialog.getByTestId("create-tx-build").click();
    await expect(dialog.getByTestId("psbt-qr")).toBeVisible();
    if (width === 390) await page.screenshot({ path: `${process.env.WF_SHOTS ?? "test-results"}/create-tx-qr-${width}.png` });

    await dialog.getByTestId("psbt-tab-copy").click();
    const b64 = await dialog.getByLabel("PSBT (base64)").inputValue();

    const signed = signPsbt(b64);

    await dialog.getByTestId("psbt-signed-input").fill(signed);
    await dialog.getByTestId("psbt-check").click();
    await expect(dialog.getByTestId("psbt-match")).toBeVisible();
    await dialog.getByTestId("psbt-continue").click();

    await expect(dialog).toBeHidden();
    await expect(page.getByText("Signed, ready to broadcast")).toBeVisible({ timeout: 20_000 });
  });
}
