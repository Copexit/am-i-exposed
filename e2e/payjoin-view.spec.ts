import { test, expect, type Page } from "@playwright/test";
import { mockExtraTxs, mockMempoolApi } from "./helpers/mock-api";
import { PJ_CLAIM, PJ_TX } from "./helpers/payjoin-fixture";

const ID = PJ_TX.txid;
const OTHER = "0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4"; // simple-legacy-p2pkh fixture
const BULL = `https://mempool.bullbitcoin.com/tx/${ID}?showDetails=true#pj=${PJ_CLAIM}`;
const SEARCH = "Paste an address, txid, xpub, PSBT or raw transaction";

let urls: string[] = [];

/** Dispatch a paste with `text` on the element matched by `selector`. */
async function paste(page: Page, selector: string, text: string) {
  await page.locator(selector).focus();
  await page.evaluate(([sel, value]) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", value!);
    document.querySelector(sel!)!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [selector, text]);
}

const card = (page: Page) => page.getByTestId("payjoin-card");
/** The shown tab panel (the other one is aria-hidden, so it is out of the role tree). */
const panel = (page: Page) => card(page).getByRole("tabpanel");
const score = (page: Page) => page.getByTestId("score-display");

for (const [w, h] of [[1440, 900], [390, 844]] as const) {
  test.describe(`payjoin view ${w}px`, () => {
    test.use({ viewport: { width: w, height: h } });

    test.beforeEach(async ({ page }) => {
      urls = [];
      page.on("request", (r) => urls.push(r.url()));
      await mockMempoolApi(page);
      await mockExtraTxs(page, [PJ_TX]);
    });

    test.afterEach(() => {
      const leaks = urls.filter((u) => u.includes("pj=") || u.includes(PJ_CLAIM) || u.includes("1%3Asr%3Ars"));
      expect(leaks).toEqual([]);
    });

    test("open with the claim: card, chip, toggle to Everyone else's view and back", async ({ page }) => {
      await page.goto(`/#tx=${ID}&pj=${PJ_CLAIM}`);
      await expect(card(page)).toBeVisible({ timeout: 15_000 });
      await expect(card(page).getByText("Payjoin, claimed by this link")).toBeVisible();
      await expect(card(page).getByText("Only visible to you")).toBeVisible();

      const clear = card(page).getByRole("tab", { name: "Clear view" });
      const outsider = card(page).getByRole("tab", { name: "Everyone else's view" });
      await expect(clear).toHaveAttribute("aria-selected", "true");
      await expect(panel(page)).toContainText("Sender paid");
      await card(page).scrollIntoViewIfNeeded();
      await page.waitForTimeout(600);
      await page.screenshot({ path: `test-results/payjoin-clear-${w}.png`, fullPage: true });

      await outsider.click();
      await expect(outsider).toHaveAttribute("aria-selected", "true");
      await expect(panel(page)).not.toContainText("Recipient received");
      await page.waitForTimeout(600);
      await page.screenshot({ path: `test-results/payjoin-outsider-${w}.png`, fullPage: true });

      await clear.click();
      await expect(clear).toHaveAttribute("aria-selected", "true");
      await expect(panel(page)).toContainText("Sender paid");
    });

    test("Copy link (share) has no pj; Copy link with Payjoin view has it", async ({ page, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.goto(`/#tx=${ID}&pj=${PJ_CLAIM}`);
      await expect(card(page)).toBeVisible({ timeout: 15_000 });
      const clip = () => page.evaluate(() => navigator.clipboard.readText());

      await page.getByRole("button", { name: "Share", exact: true }).click();
      await page.getByRole("button", { name: "Copy link", exact: true }).click();
      await expect.poll(clip).toBe(`https://am-i.exposed/#tx=${ID}`);
      await page.keyboard.press("Escape");

      await card(page).getByRole("button", { name: "Copy link with Payjoin view" }).click();
      await expect(card(page).getByText("Anyone with this link sees which coins are whose.")).toBeVisible();
      await card(page).getByRole("button", { name: "Copy", exact: true }).click();
      await expect.poll(clip).toBe(`https://am-i.exposed/#tx=${ID}&pj=${PJ_CLAIM}`);
    });

    test("paste a Bull explorer link in the home input lands on the view", async ({ page }) => {
      await page.goto("/");
      await paste(page, "[data-testid='address-input']", BULL);
      await expect(card(page)).toBeVisible({ timeout: 15_000 });
      await expect(page).toHaveURL(new RegExp(`#tx=${ID}&pj=${PJ_CLAIM}$`));
    });

    test("paste a Bull explorer link in the results search bar lands on the view", async ({ page }) => {
      await page.goto(`/#tx=${OTHER}`);
      await expect(score(page)).toBeVisible({ timeout: 15_000 });
      await expect(card(page)).toHaveCount(0);
      await paste(page, `input[aria-label='${SEARCH}']`, BULL);
      await expect(card(page)).toBeVisible({ timeout: 15_000 });
      await expect(page).toHaveURL(new RegExp(`#tx=${ID}&pj=${PJ_CLAIM}$`));
    });

    test("a new scan from the results search bar drops the card", async ({ page }) => {
      await page.goto(`/#tx=${ID}&pj=${PJ_CLAIM}`);
      await expect(card(page)).toBeVisible({ timeout: 15_000 });
      const search = page.locator(`input[aria-label='${SEARCH}']`);
      await search.fill(OTHER);
      await search.press("Enter");
      await expect(page).toHaveURL(new RegExp(`#tx=${OTHER}$`));
      await expect(score(page)).toBeVisible({ timeout: 15_000 });
      await expect(card(page)).toHaveCount(0);
    });

    test("Hide removes the card and the pj from the hash, no rescan", async ({ page }) => {
      let txFetches = 0;
      page.on("request", (r) => { if (new URL(r.url()).pathname.endsWith(`/api/tx/${ID}`)) txFetches++; });
      await page.goto(`/#tx=${ID}&pj=${PJ_CLAIM}`);
      await expect(card(page)).toBeVisible({ timeout: 15_000 });
      await expect(score(page)).toBeVisible();
      const before = txFetches;
      expect(before).toBeGreaterThan(0);
      // A rescan would unmount the result: the tagged node must survive Hide
      await score(page).evaluate((el) => el.setAttribute("data-pj-tag", "kept"));

      await card(page).getByRole("button", { name: "Hide" }).click();
      await expect(card(page)).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#tx=${ID}`);
      await expect(score(page)).toHaveAttribute("data-pj-tag", "kept");
      expect(txFetches).toBe(before);
    });

    test("invalid claim shows the notice and no card", async ({ page }) => {
      await page.goto(`/#tx=${ID}&pj=1:ss:rs`);
      await expect(score(page)).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText("This link's Payjoin details don't match this transaction")).toBeVisible();
      await expect(card(page)).toHaveCount(0);
    });
  });
}
