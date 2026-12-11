import { test, expect, type Locator, type Page } from "@playwright/test";
import { mockMempoolApi } from "./helpers/mock-api";
import { DESCRIPTOR, FP, MASTER, XPUB, addr, mockWallet } from "./helpers/test-wallet";

const RECIPIENT = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const TXID = "0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
    // No passkey offer here (connect-passkey.spec.ts covers it): a checked-by-default passkey would wait on a missing authenticator
    if (window.PublicKeyCredential) Object.assign(PublicKeyCredential, { getClientCapabilities: async () => ({ "extension:prf": false }) });
  });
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
  // Creating the wallet lock derives a key from the password: slow on CI runners
  test.slow();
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

test.describe("xpub warning", () => {
  // Starts without the session ack (this script runs after the outer one)
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => sessionStorage.removeItem("xpub-privacy-ack"));
  });

  test("onboarding scan shows no xpub warning; a later paste in the main field does", async ({ page }) => {
    await mockWallet(page);
    const sheet = await pasteDescriptor(page);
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
});

/** Pastes the descriptor and confirms the check, ending on the connection step */
async function pasteDescriptor(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("connect-device-xpub").click();
  await sheet.getByRole("textbox").fill(DESCRIPTOR);
  await sheet.getByRole("button", { name: "Continue" }).click();
  await sheet.getByRole("button", { name: "Yes, continue" }).click();
  return sheet;
}

/** Every record of an IndexedDB database; a missing database reads as empty */
function readDbOf(page: Page, name: string) {
  return page.evaluate(
  (db) => new Promise<{ stores: Record<string, unknown[]> }>((resolve, reject) => {
    const req = indexedDB.open(db);
    // A missing database must not be created by the read
    let missing = false;
    req.onupgradeneeded = () => { missing = true; req.transaction!.abort(); };
    req.onerror = () => (missing ? resolve({ stores: {} }) : reject(req.error));
    req.onsuccess = () => {
      const d = req.result;
      const names = Array.from(d.objectStoreNames);
      if (names.length === 0) { d.close(); resolve({ stores: {} }); return; }
      const tx = d.transaction(names, "readonly");
      const stores: Record<string, unknown[]> = {};
      let left = names.length;
      for (const n of names) {
        const all = tx.objectStore(n).getAll();
        all.onsuccess = () => {
          stores[n] = all.result;
          if (--left === 0) { d.close(); resolve({ stores }); }
        };
      }
      tx.onerror = () => reject(tx.error);
    };
  }),
  name,
);
}

/** The URL (hash included) holds neither the key nor the descriptor */
function expectCleanUrl(page: Page) {
  const url = decodeURIComponent(page.url());
  expect(url).not.toContain(XPUB);
  expect(url).not.toContain(DESCRIPTOR);
  expect(url).not.toContain(XPUB.slice(0, 20));
}

test("a session-only wallet is gone after a reload and the notice offers Connect a wallet", async ({ page }) => {
  await mockWallet(page);
  const sheet = await pasteDescriptor(page);
  await continueConnection(sheet);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
  await expect(page).toHaveURL(/#xpub=wallet-locked:[0-9a-f]{16}&session=1$/);
  expectCleanUrl(page);

  await page.reload();
  const gone = page.getByTestId("session-wallet-gone");
  await expect(gone).toContainText("This wallet's key is not kept on this device. Connect it again to see it.");
  await expect(gone.getByRole("button", { name: "Connect a wallet" })).toBeVisible();
  await expect(page.getByText("Wallet Privacy Audit")).toHaveCount(0);
  await expect(page).toHaveURL(/#xpub=wallet-locked:[0-9a-f]{16}&session=1$/);
  expectCleanUrl(page);
});

test("after a locked save, IndexedDB holds no address string", async ({ page }) => {
  await mockWallet(page);
  const sheet = await pasteDescriptor(page);
  await expect(sheet.getByRole("heading", { name: "Who sees this wallet" })).toBeVisible();
  await sheet.getByRole("button", { name: /^Continue( anyway)?$/ }).click();
  await expect(sheet.getByRole("heading", { name: "Keep this wallet?" })).toBeVisible();
  await expect(sheet.getByRole("checkbox", { name: "Encrypt with a password" })).toBeChecked();
  await sheet.getByLabel("Password", { exact: true }).fill("correct horse");
  await sheet.getByLabel("Repeat the password").fill("correct horse");
  await sheet.getByRole("button", { name: "Save and sync" }).click();
  await expect(page.getByTestId("wallet-results")).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/#xpub=wallet-locked:[0-9a-f]{16}$/);

  // Every record of both databases, read as text; the save runs after the results show
  const readDb = (name: string) => readDbOf(page, name);
  await expect.poll(async () => (await readDb("aie-wallets")).stores.data?.length ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);

  const wallets = await readDb("aie-wallets");
  // Guards the rule that requests skip the response cache while the wallet lock is on (client.ts skipCache)
  const cache = await readDb("aie-cache");
  const first = addr(0, 0);
  expect(JSON.stringify(wallets)).not.toContain(first);
  expect(JSON.stringify(cache)).not.toContain(first);
  expect(JSON.stringify(wallets)).not.toContain(XPUB);
  // The clear meta keeps no script type or backend (they are sealed with the snapshot)
  const metas = wallets.stores.meta as Record<string, unknown>[];
  expect(metas.length).toBeGreaterThan(0);
  for (const m of metas) {
    expect(m).not.toHaveProperty("scriptType");
    expect(m).not.toHaveProperty("backend");
  }
});

test("the URL never holds the xpub", async ({ page }) => {
  await mockWallet(page);
  const sheet = await pasteDescriptor(page);
  expectCleanUrl(page);
  await expect(sheet.getByRole("heading", { name: "Who sees this wallet" })).toBeVisible();
  expectCleanUrl(page);
  await sheet.getByRole("button", { name: /^Continue( anyway)?$/ }).click();
  await expect(sheet.getByRole("heading", { name: "Keep this wallet?" })).toBeVisible();
  expectCleanUrl(page);
  await sheet.getByRole("radio", { name: /Only this session/ }).check();
  await sheet.getByRole("button", { name: "Sync" }).click();
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
  await expect(page).toHaveURL(/#xpub=wallet-locked:[0-9a-f]{16}&session=1$/);
  expectCleanUrl(page);

  await page.reload();
  await expect(page.getByTestId("session-wallet-gone")).toBeVisible();
  expectCleanUrl(page);
});

/** Descriptor pasted, remembered under a new wallet lock; ends on the Sync step or the results */
async function saveLocked(sheet: Locator) {
  await expect(sheet.getByRole("heading", { name: "Who sees this wallet" })).toBeVisible();
  await sheet.getByRole("button", { name: /^Continue( anyway)?$/ }).click();
  await expect(sheet.getByRole("heading", { name: "Keep this wallet?" })).toBeVisible();
  await sheet.getByPlaceholder("My Coldcard").fill("Savings");
  await sheet.getByLabel("Password", { exact: true }).fill("correct horse");
  await sheet.getByLabel("Repeat the password").fill("correct horse");
  await sheet.getByRole("button", { name: "Save and sync" }).click();
}

test.describe("at 390 px", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the sheet closes into the wallet bar after sync", async ({ page }) => {
    await mockWallet(page);
    const sheet = await pasteDescriptor(page);
    await saveLocked(sheet);
    await expect(page.getByTestId("wallet-results")).toBeVisible({ timeout: 30_000 });
    await expect(sheet).toBeHidden();
    const bar = page.getByTestId("wallet-bar");
    await expect(bar).toBeVisible();
    await expect(bar).toContainText("240,000 sats");
    // The sync group sits below the sticky bar on a phone, and each part renders once
    await expect(page.getByTestId("wallet-bookmark")).toHaveCount(1, { timeout: 15_000 });
    await expect(page.getByTestId("saved-scan-status")).toHaveCount(1, { timeout: 15_000 });
    await expect(bar.getByTestId("wallet-bar-sync")).toHaveCount(0);
  });

  test("no horizontal scroll with the bar", async ({ page }) => {
    await mockWallet(page);
    const sheet = await pasteDescriptor(page);
    await saveLocked(sheet);
    await expect(page.getByTestId("wallet-bar")).toBeVisible({ timeout: 30_000 });
    await expect(sheet).toBeHidden();
    await expect(page.getByTestId("saved-scan-status")).toHaveCount(1, { timeout: 15_000 });
    const { sw, iw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    expect(sw, `scrollWidth ${sw} > innerWidth ${iw}`).toBeLessThanOrEqual(iw);
  });

  test("Cancel during sync writes nothing", async ({ page }) => {
    await mockWallet(page);
    // Registered after the mock, so it runs first: address lookups wait until the test releases them
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    await page.route("**/api/address/**", async (route) => {
      await gate;
      await route.fallback().catch(() => {});
    });
    const sheet = await pasteDescriptor(page);
    await saveLocked(sheet);
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await expect(sheet.getByRole("heading", { name: "Keep this wallet?" })).toBeVisible();
    release();
    // A locked bookmark keeps only a placeholder, so the checks are on structure, polled for a late write
    await expect.poll(async () => {
      const raw = await page.evaluate(() => localStorage.getItem("bookmarks"));
      const wallets = ((raw ? JSON.parse(raw) : []) as { type?: string }[]).filter((b) => b.type === "wallet").length;
      const rows = (await readDbOf(page, "aie-wallets")).stores.data?.length ?? 0;
      return { wallets, placeholder: (raw ?? "").includes("wallet-locked:"), rows };
    }, { timeout: 5_000 }).toEqual({ wallets: 0, placeholder: false, rows: 0 });
    await expect(page.getByTestId("wallet-bar")).toHaveCount(0);
  });
});
