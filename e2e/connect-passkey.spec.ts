import { test, expect } from "@playwright/test";
import { mockMempoolApi } from "./helpers/mock-api";
import { DESCRIPTOR, mockWallet } from "./helpers/test-wallet";

// Chromium only: a CDP virtual authenticator with PRF stands in for the password manager
test("connect with a password and a passkey, reload, unlock with the passkey", async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
  await mockMempoolApi(page);
  await mockWallet(page);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const added = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true },
  }).then(() => true, (e: unknown) => String(e));
  test.skip(added !== true, `This Chromium's virtual authenticator does not take hasPrf: ${String(added)}`);

  await page.goto("/");
  // passkeyPossible() hides the checkbox where the browser reports no PRF: an environment gap, not a failure
  const prf = await page.evaluate(async () => {
    const pkc = PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> };
    return (await pkc.getClientCapabilities?.())?.["extension:prf"];
  });
  test.skip(prf === false, "This Chromium reports extension:prf false in getClientCapabilities()");
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("connect-device-xpub").click();
  await sheet.getByRole("textbox").fill(DESCRIPTOR);
  await sheet.getByRole("button", { name: "Continue" }).click();
  await sheet.getByRole("button", { name: "Yes, continue" }).click();
  await expect(sheet.getByRole("heading", { name: "Who sees this wallet" })).toBeVisible();
  await sheet.getByRole("button", { name: /^Continue( anyway)?$/ }).click();
  await expect(sheet.getByRole("heading", { name: "Keep this wallet?" })).toBeVisible();
  await sheet.getByLabel("Password", { exact: true }).fill("correct horse");
  await sheet.getByLabel("Repeat the password").fill("correct horse");
  await sheet.getByRole("checkbox", { name: "Also unlock with a passkey" }).check();
  await sheet.getByRole("button", { name: "Save and sync" }).click();
  await expect(page.getByTestId("wallet-results")).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/#xpub=wallet-locked:[0-9a-f]{16}$/);

  // One passkey wrap beside the password wrap, and the locked bookmark written at scan completion
  const wraps = await page.evaluate(() => (JSON.parse(localStorage.getItem("ami-wallet-vault") ?? "{}") as { wraps?: { kind: string }[] }).wraps?.map((w) => w.kind));
  expect(wraps?.sort()).toEqual(["passkey", "password"]);
  await expect.poll(() => page.evaluate(() => (localStorage.getItem("bookmarks") ?? "").includes("wallet-locked:")), { timeout: 15_000 }).toBe(true);

  // A reload locks again; the passkey opens the wallet
  await page.reload();
  const prompt = page.getByRole("dialog", { name: "Saved wallet keys are locked" });
  await prompt.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByTestId("wallet-results")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Passkey unlock did not work. Use the password.")).toHaveCount(0);
});
