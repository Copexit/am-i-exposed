import { test, expect, type Page } from "@playwright/test";
import { mockMempoolApi } from "./helpers/mock-api";

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 7a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const WINDOWS_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Requests to GitHub: the page resolves release assets at build time, so it must make none (no API call, no counter). */
function githubRequests(page: Page): string[] {
  const hits: string[] = [];
  page.on("request", (r) => {
    if (/(^|\.)github(usercontent)?\.com$/.test(new URL(r.url()).hostname)) hits.push(r.url());
  });
  return hits;
}

test.beforeEach(async ({ page }) => {
  await mockMempoolApi(page);
});

test("preselects Windows from the user agent, every system one click away, no GitHub requests", async ({ browser }) => {
  const context = await browser.newContext({ userAgent: WINDOWS_UA });
  const page = await context.newPage();
  await mockMempoolApi(page);
  const external = githubRequests(page);
  await page.goto("/install/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Install am-i.exposed");
  await expect(page.getByRole("tab", { name: "Windows" })).toHaveAttribute("aria-selected", "true");
  const download = page.getByRole("link", { name: "Download .exe" });
  await expect(download).toHaveAttribute("href", /\/releases\/download\/v[\d.]+\/am-i-exposed_[\d.]+_x64-setup\.exe$/);

  await page.getByRole("tab", { name: "Umbrel" }).click();
  await expect(page).toHaveURL(/#umbrel$/);
  await expect(page.getByRole("link", { name: "View on the Umbrel App Store" })).toBeVisible();

  // Arrow keys move between tabs
  await page.getByRole("tab", { name: "Umbrel" }).press("ArrowRight");
  await expect(page.getByRole("tab", { name: "StartOS" })).toBeFocused();
  await expect(page.getByRole("tab", { name: "StartOS" })).toHaveAttribute("aria-selected", "true");
  expect(external).toEqual([]);
  await context.close();
});

test("an Android phone gets the APK card first, without horizontal scroll at 390 px", async ({ browser }) => {
  const context = await browser.newContext({ userAgent: ANDROID_UA, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await mockMempoolApi(page);
  await page.goto("/install/");
  await expect(page.getByRole("tab", { name: "Android" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("link", { name: "Download APK" })).toBeVisible();
  const [sw, iw] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(sw).toBeLessThanOrEqual(iw);
  await context.close();
});

test("the old setup guide redirects, keeping its anchors", async ({ page }) => {
  await page.goto("/setup-guide/#start9");
  await expect(page).toHaveURL(/\/install\/#start9$/);
  await expect(page.getByRole("tab", { name: "StartOS" })).toHaveAttribute("aria-selected", "true");

  await page.goto("/setup-guide/#cors");
  await expect(page).toHaveURL(/\/install\/#cors$/);
  await expect(page.locator("#cors")).toBeVisible();
});

test("the header links Install instead of Self-Host", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const nav = page.getByRole("banner");
  await nav.getByTestId("nav-more").click();
  await expect(nav.getByRole("link", { name: "Install" })).toHaveAttribute("href", "/install/");
  await expect(nav.getByRole("link", { name: "Self-Host" })).toHaveCount(0);
});
