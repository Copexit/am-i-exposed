import { test, expect } from "@playwright/test";
import { mockMempoolApi, mockObservatoryApi } from "./helpers/mock-api";

test.beforeEach(async ({ page }) => {
  await mockMempoolApi(page);
  await mockObservatoryApi(page);
});

test("the hub shows one card per tab with its live number, each linking into its tab", async ({ page }) => {
  await page.goto("/observatory/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Privacy Observatory");
  for (const id of ["wabisabi", "whirlpool", "payjoin", "p2p"]) {
    await expect(page.getByTestId(`overview-${id}`).getByRole("link")).toHaveAttribute("href", new RegExp(`/observatory/${id}/$`));
  }
  await expect(page.getByTestId("overview-payjoin").getByTestId("overview-number")).toHaveText("4,262", { timeout: 15_000 });
  await expect(page.getByTestId("overview-whirlpool").getByTestId("overview-number")).toHaveText("76.40 BTC");
  await expect(page.getByTestId("overview-wabisabi").getByTestId("overview-number")).toHaveText("5");
  await expect(page.getByTestId("overview-p2p").getByTestId("overview-number")).toHaveCount(0);

  await page.getByTestId("overview-payjoin").getByRole("link").click();
  await expect(page).toHaveURL(/\/observatory\/payjoin\/$/);
  await expect(page.getByRole("tab", { name: "Payjoin" })).toHaveAttribute("aria-selected", "true");
});

test("the hub opens no P2P request", async ({ page }) => {
  const p2p: string[] = [];
  page.on("request", (r) => { if (/\/svc\/(robosats|mostro|hodlhodl)/.test(r.url())) p2p.push(r.url()); });
  await page.goto("/observatory/");
  await expect(page.getByTestId("overview-payjoin").getByTestId("overview-number")).toBeVisible({ timeout: 15_000 });
  expect(p2p).toEqual([]);
});
