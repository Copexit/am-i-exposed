import { test, expect, type Page } from "@playwright/test";
import * as btc from "@scure/btc-signer";
import { HDKey } from "@scure/bip32";
import { mockExtraTxs, mockMempoolApi, mockWalletAddresses, type MockTx } from "./helpers/mock-api";
import { History } from "../src/lib/analysis/__tests__/fixtures/wallet-history";

// Test-only signer key; the page only ever sees the account xpub in a descriptor with its origin.
const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(5));
const FP = MASTER.fingerprint.toString(16).padStart(8, "0");
const ACCOUNT = MASTER.derive("m/86'/0'/0'");
const DESCRIPTOR = `tr([${FP}/86h/0h/0h]${ACCOUNT.publicExtendedKey}/<0;1>/*)`;
const addr = (chain: number, i: number) => btc.p2tr(ACCOUNT.deriveChild(chain).deriveChild(i).publicKey!.subarray(1)).address!;
const RECIPIENT = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

async function mockWallet(page: Page) {
  const h = new History();
  h.receive(addr(0, 0), 150_000, 100);
  h.receive(addr(0, 1), 90_000, 101);
  const infos = h.infos([{ address: addr(0, 0), isChange: false, index: 0 }, { address: addr(0, 1), isChange: false, index: 1 }]);
  await mockExtraTxs(page, h.txs as unknown as MockTx[]);
  await mockWalletAddresses(page, Object.fromEntries(infos.map((i) => [i.derived.address, {
    txs: i.txs as unknown as MockTx[],
    utxos: i.utxos,
    fundedSats: i.addressData!.chain_stats.funded_txo_sum,
    fundedCount: i.addressData!.chain_stats.funded_txo_count,
  }])));
  await page.route("**/api/blocks/tip/height", (r) => r.fulfill({ status: 200, body: "900000", contentType: "text/plain" }));
  await page.route("**/api/v1/fees/recommended", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ fastestFee: 5, halfHourFee: 4, hourFee: 3, economyFee: 2, minimumFee: 1 }) }));
}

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

    // The "hardware signer"
    const tx = btc.Transaction.fromPSBT(Uint8Array.from(Buffer.from(b64, "base64")));
    expect(tx.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0])).toBeGreaterThan(0);
    const signed = Buffer.from(tx.toPSBT()).toString("base64");

    await dialog.getByTestId("psbt-signed-input").fill(signed);
    await dialog.getByTestId("psbt-check").click();
    await expect(dialog.getByTestId("psbt-match")).toBeVisible();
    await dialog.getByTestId("psbt-continue").click();

    await expect(dialog).toBeHidden();
    await expect(page.getByText("Signed, ready to broadcast")).toBeVisible({ timeout: 20_000 });
  });
}
