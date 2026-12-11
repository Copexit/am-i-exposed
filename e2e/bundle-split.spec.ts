import { test, expect, type Page } from "@playwright/test";
import { mockMempoolApi } from "./helpers/mock-api";
import { DESCRIPTOR, mockWallet } from "./helpers/test-wallet";

// Export names Turbopack keeps in engine chunks (heuristics pipeline, entity/OFAC data).
const ENGINE_MARKERS = ["applyCrossHeuristicRules", "analyzeAddress", "loadEntityFilter", "checkOfac"];

async function engineChunksLoaded(page: Page, route: string): Promise<string[]> {
  const offenders: string[] = [];
  const pending: Promise<void>[] = [];
  page.on("response", (res) => {
    const url = new URL(res.url());
    if (!url.pathname.startsWith("/_next/static/") || !url.pathname.endsWith(".js")) return;
    pending.push(res.text().then((body) => {
      const hit = ENGINE_MARKERS.find((m) => body.includes(`"${m}"`));
      if (hit) offenders.push(`${url.pathname} (${hit})`);
    }, () => {}));
  });
  await page.goto(route, { waitUntil: "networkidle" });
  // Viewport prefetches of linked routes fire after hydration
  await page.waitForTimeout(1500);
  await Promise.all(pending);
  return offenders;
}

// Keeps the markers honest: the scanner warms the engine after first paint.
test("the scanner page still loads the engine (markers are valid)", async ({ page }) => {
  await mockMempoolApi(page);
  expect((await engineChunksLoaded(page, "/")).length).toBeGreaterThan(0);
});

// Content pages (and the routes they prefetch) must not download the analysis engine.
for (const route of ["/about/", "/faq/"]) {
  test(`${route} loads no analysis engine code`, async ({ page }) => {
    await mockMempoolApi(page);
    expect(await engineChunksLoaded(page, route)).toEqual([]);
  });
}

/**
 * Payjoin loads only when a v2 `pj` URI is entered in a loaded wallet, or at start-up when an
 * open session exists: the home page, a tx scan and a wallet scan without one load no worker,
 * no WASM, not the engine facade (`loadPayjoinEngine`) and not the receive engine
 * (`loadReceiveEngine`). The OHTTP key file is fetched from the repo only when a receive
 * session starts: never a request to raw.githubusercontent.com here.
 */
async function payjoinLoaded(page: Page, go: () => Promise<void>): Promise<string[]> {
  const offenders: string[] = [];
  const pending: Promise<void>[] = [];
  page.on("request", (req) => {
    const p = new URL(req.url()).pathname;
    if (p === "/workers/payjoin.worker.js" || p.startsWith("/wasm/payjoin/")) offenders.push(p);
    if (new URL(req.url()).host === "raw.githubusercontent.com") offenders.push(req.url());
  });
  page.on("response", (res) => {
    const p = new URL(res.url()).pathname;
    if (!p.startsWith("/_next/static/") || !p.endsWith(".js")) return;
    pending.push(res.text().then((body) => {
      for (const m of ['"loadPayjoinEngine"', '"loadReceiveEngine"']) if (body.includes(m)) offenders.push(`${p} (${m.slice(1, -1)})`);
    }, () => {}));
  });
  await go();
  await page.waitForTimeout(1500);
  await Promise.all(pending);
  return offenders;
}

test.describe("Payjoin stays out until it is needed", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem("xpub-privacy-ack", "1");
      localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
    });
    await mockMempoolApi(page);
  });

  test("home page", async ({ page }) => {
    expect(await payjoinLoaded(page, () => page.goto("/", { waitUntil: "networkidle" }).then(() => {}))).toEqual([]);
  });

  test("a tx scan", async ({ page }) => {
    expect(await payjoinLoaded(page, async () => {
      await page.goto("/#tx=0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4");
      await expect(page.getByTestId("score-display")).toBeVisible({ timeout: 15_000 });
    })).toEqual([]);
  });

  test("a wallet scan, with the Coin Selection Advisor open", async ({ page }) => {
    await mockWallet(page);
    expect(await payjoinLoaded(page, async () => {
      await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
      await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
      await page.getByRole("button", { name: /Coin Selection Advisor/ }).click();
      await page.getByTestId("coin-selector").getByLabel("Amount (sats)").fill("50000");
      await page.getByTestId("coin-selector").getByRole("button", { name: "Suggest selection" }).click();
      // The Receive screen with its Payjoin switch left off
      await page.getByTestId("receive-open").click();
      await expect(page.getByTestId("receive-screen").getByTestId("pj-receive-switch")).toBeVisible();
    })).toEqual([]);
  });

  // Positive control: the checks above see the engine when it does load
  test("entering a Payjoin request loads the engine", async ({ page }) => {
    await mockWallet(page);
    const loaded = await payjoinLoaded(page, async () => {
      await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
      await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
      await page.getByRole("button", { name: /Coin Selection Advisor/ }).click();
      const to = page.getByTestId("coin-selector").getByLabel("Recipient address (optional)");
      await to.fill("bitcoin:bc1q2vfxp232rx0z9rzn0hay9jptagk8c86d9w4l7k?pj=HTTPS://PAYJO.IN/E2EMAILBOX%23EX1TEST");
      await to.blur();
    });
    expect(loaded).toContain("/workers/payjoin.worker.js");
    expect(loaded.some((o) => o.endsWith("(loadPayjoinEngine)"))).toBe(true);
  });

  // Positive control for the receive engine: turning on Payjoin on the Receive screen loads its chunk. The worker
  // assertion passes through the send engine too (engineVersion); the receive path itself is covered by
  // src/lib/payjoin/receive/__tests__/engine.test.ts and e2e/payjoin-receive.spec.ts
  test("turning on Payjoin on the Receive screen loads the receive engine", async ({ page }) => {
    await mockWallet(page);
    const loaded = await payjoinLoaded(page, async () => {
      await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
      await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
      await page.getByTestId("receive-open").click();
      const rs = page.getByTestId("receive-screen");
      await rs.getByTestId("pj-receive-switch").click();
      await rs.getByTestId("pj-receive-confirm-experimental").check();
      await rs.getByTestId("pj-receive-accept").click();
      await rs.getByTestId("payjoin-signer").getByRole("button", { name: "Sparrow or other software" }).click();
    });
    expect(loaded).toContain("/workers/payjoin.worker.js");
    expect(loaded.some((o) => o.endsWith("(loadReceiveEngine)"))).toBe(true);
  });
});
