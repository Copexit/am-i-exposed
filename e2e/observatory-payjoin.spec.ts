import { test, expect } from "@playwright/test";
import { failP2pRoute, mockMempoolApi, mockObservatoryApi } from "./helpers/mock-api";

test.beforeEach(async ({ page }) => {
  await mockMempoolApi(page);
  await mockObservatoryApi(page);
});

test("Payjoin tab: headline, caveats, weekly bars and the operators table from the dashboard panels", async ({ page }) => {
  await page.goto("/observatory/payjoin/");
  await expect(page.getByRole("tab", { name: "Payjoin" })).toHaveAttribute("aria-selected", "true");
  const headline = page.getByTestId("payjoin-headline");
  await expect(headline).toContainText("At most about 4,262 Payjoin v2 sessions got a reply last week, across all networks", { timeout: 15_000 });
  await expect(headline).toContainText("8,525 mailbox entries");
  await expect(headline).toContainText("Counted from reporting relay traffic, not on-chain Payjoins.");
  await expect(page.getByTestId("payjoin-caveats")).toContainText("What these numbers mean");
  await expect(page.locator("#payjoin-weekly rect[data-op]").first()).toBeVisible();
  const table = page.getByRole("table", { name: /Latest week by operator/ });
  await expect(table.locator("tbody tr")).toHaveCount(5);
  await expect(table.locator("tbody tr").first()).toContainText("payjo.in");
  await expect(page.getByRole("link", { name: /Open the Payjoin dashboard/ })).toHaveAttribute("href", /^https:\/\/payjoin\.grafana\.net\/public-dashboards\//);
  await expect(page.getByText(/never tries to detect them on chain/)).toBeVisible();
});

test("Payjoin tab: an upstream failure shows the unavailable line, the caveats stay", async ({ page }) => {
  await failP2pRoute(page, "/svc/payjoin-metrics/");
  await page.goto("/observatory/payjoin/");
  await expect(page.getByText("Payjoin data is unavailable right now.")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("payjoin-caveats")).toBeVisible();
  await expect(page.getByTestId("payjoin-headline")).toHaveCount(0);
});

test("no horizontal scroll at 390 px on the Payjoin tab", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/observatory/payjoin/");
  await expect(page.getByTestId("payjoin-headline")).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
