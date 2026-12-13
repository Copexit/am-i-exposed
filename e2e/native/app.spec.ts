import { test as base, expect, type Page } from "@playwright/test";
import { CUSTOM_BACKEND, TOR_READY, mockTauri, torAt, torFailed } from "./tauri-mock";

// Native build (out-native/): see playwright.config.ts and tauri-mock.ts
const LEGACY_TX = "0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

type Violation = { directive: string; blocked: string; sample: string };

/** Every test fails on a CSP violation it did not expect (the native CSP of tauri.conf.json is enforced). */
const test = base.extend<{ violations: Violation[] }>({
  violations: [async ({ page }, use) => {
    // Kept in sessionStorage: the first-run test reloads the app
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => {
        const list = JSON.parse(sessionStorage.getItem("__csp") ?? "[]") as Violation[];
        list.push({ directive: e.effectiveDirective, blocked: e.blockedURI, sample: e.sample });
        sessionStorage.setItem("__csp", JSON.stringify(list));
      });
    });
    const violations: Violation[] = [];
    await use(violations);
    const seen = await cspViolations(page).catch(() => []);
    expect([...seen].filter((v) => !violations.some((x) => x.directive === v.directive))).toEqual([]);
  }, { auto: true }],
});

const cspViolations = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("__csp") ?? "[]") as Violation[]);
const ipcLog = (page: Page) => page.evaluate(() => (window as unknown as { __e2eIpc: string[] }).__e2eIpc);

async function scan(page: Page, input: string) {
  await page.locator("[data-testid='address-input']").fill(input);
  await page.locator("[data-testid='scan-button']").click();
}

/** A saved wallet bookmark in the apps' encrypted store (where "bookmarks" lives natively), before the first load */
async function seedWallet(page: Page, extra: Record<string, string>) {
  const b = { input: "tr([6e37edb9/86h/0h/0h]xpub6Cq7ksUZBk694vNTx5S64FCiqUkvDr5zcsV943xV4X8XQEnGMDGTHwTi8Y7shmrTi79LfGBsAjw3jT7ob32KHSgDRssfgQC48EC9yD1HMdr/<0;1>/*)", type: "wallet", grade: "C", score: 70, savedAt: 1, ...extra };
  await page.addInitScript((bookmarks: string) => {
    if (!sessionStorage.getItem("__e2e_store")) sessionStorage.setItem("__e2e_store", JSON.stringify({ local: { bookmarks } }));
  }, JSON.stringify([b]));
}

const SETUP = "Choose where blockchain data comes from";
const MEMPOOL_ONION = "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api";
const OWN_ONION = "http://abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuv.onion/api";
/** [url, proxy] of each http_fetch / electrum_call since the last load */
const routes = (page: Page) => page.evaluate(() => (window as unknown as { __e2eRoutes: [string, unknown][] }).__e2eRoutes);
const stored = (page: Page) => page.evaluate(() => ["ami-backend-choice", "ami-custom-api-url", "ami-socks-proxy"].map((k) => localStorage.getItem(k)));
const torStopped = (page: Page) => page.evaluate(() => sessionStorage.getItem("__e2e_tor_stopped") === "1");

test("first run default: mempool.space through the built-in Tor, to its onion address", async ({ page }) => {
  await mockTauri(page);
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: SETUP });
  await expect(dialog).toBeVisible();
  expect(await ipcLog(page)).not.toContain("http_fetch");
  await expect(dialog.getByRole("radio", { name: /mempool\.space/ })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByRole("radio", { name: "Built-in Tor" })).toHaveAttribute("aria-checked", "true");
  const line = dialog.getByTestId("route-line");
  await expect(line).toContainText("mempool.space onion");
  await expect(line).toContainText("Tor hides the IP address, not the lookups");

  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(dialog.getByRole("status")).toContainText("block 880,000");
  expect(await routes(page)).toContainEqual([`${MEMPOOL_ONION}/blocks/tip/height`, "builtin-tor"]);
  await dialog.getByRole("button", { name: "Save and continue" }).click();

  await expect(page.getByRole("dialog", { name: SETUP })).toBeHidden();
  await expect(page.locator("[data-testid='address-input']")).toBeVisible();
  expect(await stored(page)).toEqual(["tor", null, "builtin-tor"]);
  expect(await torStopped(page)).toBe(false);
});

test("first run: own mempool on the home network is reached directly; Enter tests it", async ({ page }) => {
  await mockTauri(page);
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: SETUP });
  await dialog.getByRole("radio", { name: /My own mempool/ }).click();
  const url = dialog.getByPlaceholder("http://umbrel.local:3006/api");
  await url.fill("http://umbrel.local:3006/api");
  // Tor cannot reach a home network address: Direct, and the reason
  await expect(dialog.getByRole("radio", { name: "Direct" })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByRole("radio", { name: "Built-in Tor" })).toBeDisabled();
  await expect(dialog.getByText(/Tor cannot reach it/)).toBeVisible();
  await expect(dialog.getByTestId("route-line")).toContainText("Lookups go only to your server.");
  await expect(dialog.getByRole("button", { name: "Save and continue" })).toBeDisabled();
  await url.press("Enter");
  await expect(dialog.getByRole("status")).toContainText("block 880,000");
  expect(await routes(page)).toContainEqual(["http://umbrel.local:3006/api/blocks/tip/height", null]);
  await dialog.getByRole("button", { name: "Save and continue" }).click();

  await expect(page.getByRole("dialog", { name: SETUP })).toBeHidden();
  await expect(page.locator("[data-testid='address-input']")).toBeVisible();
  expect(await stored(page)).toEqual(["custom", "http://umbrel.local:3006/api", null]);
});

test("own mempool .onion: Tor is forced, and saving keeps the built-in Tor running", async ({ page }) => {
  await mockTauri(page);
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: SETUP });
  // Direct picked first: the .onion address overrides it
  await dialog.getByRole("radio", { name: /My own mempool/ }).click();
  await dialog.getByRole("radio", { name: "Direct" }).click();
  await dialog.getByPlaceholder("http://umbrel.local:3006/api").fill(OWN_ONION);
  await expect(dialog.getByRole("radio", { name: "Direct" })).toBeDisabled();
  await expect(dialog.getByRole("radio", { name: "Built-in Tor" })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByText("An .onion address is reached only through Tor.")).toBeVisible();
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(dialog.getByRole("status")).toContainText("block 880,000");
  expect(await routes(page)).toContainEqual([`${OWN_ONION}/blocks/tip/height`, "builtin-tor"]);
  await dialog.getByRole("button", { name: "Save and continue" }).click();

  await expect(page.locator("[data-testid='address-input']")).toBeVisible();
  expect(await stored(page)).toEqual(["custom", OWN_ONION, "builtin-tor"]);
  expect(await torStopped(page)).toBe(false);
});

test("own Electrum .onion goes through the built-in Tor, never directly", async ({ page }) => {
  await mockTauri(page);
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: SETUP });
  await dialog.getByRole("radio", { name: /My own Electrum server/ }).click();
  await expect(dialog.getByText(/no fiat prices/)).toBeVisible();
  await dialog.getByPlaceholder("ssl://umbrel.local:50002").fill("tcp://abcdefghijklmnop.onion:50001");
  await expect(dialog.getByRole("radio", { name: "Built-in Tor" })).toHaveAttribute("aria-checked", "true");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(dialog.getByRole("alert")).toContainText("connection refused");
  expect(await routes(page)).toEqual([["tcp://abcdefghijklmnop.onion:50001", "builtin-tor"]]);
});

test("mempool.space switched to Direct: the IP warning", async ({ page }) => {
  await mockTauri(page);
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: SETUP });
  await dialog.getByRole("radio", { name: "Direct" }).click();
  const line = dialog.getByTestId("route-line");
  await expect(line).toContainText("mempool.space sees this device's IP address together with every lookup.");
  await expect(line).not.toContainText("Built-in Tor");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(dialog.getByRole("status")).toContainText("block 880,000");
  expect(await routes(page)).toContainEqual(["https://mempool.space/api/blocks/tip/height", null]);
});

test("scan shows a graded result through http_fetch, then it is in the sidebar's Recent", async ({ page }) => {
  await mockTauri(page, { local: CUSTOM_BACKEND });
  await page.goto("/");
  await scan(page, LEGACY_TX);

  const score = page.locator("[data-testid='score-display']");
  await expect(score).toBeVisible({ timeout: 15_000 });
  await expect(score).toHaveAttribute("data-grade", "C");
  expect(await ipcLog(page)).toEqual(expect.arrayContaining(["http_fetch", "entity_core"]));

  // Recent scans live in the encrypted store (store_write), shown in the sidebar
  const sidebar = page.getByRole("navigation", { name: "Main navigation" }).first();
  await expect(sidebar.getByRole("heading", { name: "Recent" })).toBeVisible();
  const recent = sidebar.getByTitle(LEGACY_TX);
  await expect(recent).toBeVisible();
  expect(await ipcLog(page)).toContain("store_write");

  await sidebar.getByRole("button", { name: "Scan" }).click();
  await expect(score).toBeHidden();
  await recent.click();
  await expect(score).toBeVisible({ timeout: 15_000 });
});

test("right-click in a text field: the app's own edit menu (Cut and Copy only with a selection), not the webview's", async ({ page }) => {
  await mockTauri(page, { local: CUSTOM_BACKEND });
  await page.goto("/");
  const field = page.locator("[data-testid='address-input']");
  const menuTexts = async (from: number) => (await page.evaluate(() => (window as unknown as { __e2eMenus: { text?: string }[] }).__e2eMenus))
    .slice(from).flatMap((o) => (o?.text ? [o.text] : []));
  const count = () => page.evaluate(() => (window as unknown as { __e2eMenus: unknown[] }).__e2eMenus.length);
  const prevented = () => page.evaluate(() => new Promise<boolean>((done) => {
    document.addEventListener("contextmenu", (e) => setTimeout(() => done(e.defaultPrevented)), { once: true });
  }));

  // The menu bar is built once at start-up (its items go through the same log): wait for it, then count from there
  await expect.poll(() => menuTexts(0)).toContain("Help");
  const all = await menuTexts(0);
  expect(all.slice(all.indexOf("Scan"), all.indexOf("Scan") + 5)).toEqual(["Scan", "Wallets", "Graph", "Observatory", "Learn"]);
  let from = await count();
  let wasPrevented = prevented();
  await field.click({ button: "right" });
  expect(await wasPrevented).toBe(true);
  await expect.poll(() => menuTexts(from)).toEqual(["Paste", "Select all"]);

  await field.fill(LEGACY_TX);
  await field.selectText();
  from = await count();
  wasPrevented = prevented();
  await field.click({ button: "right" });
  expect(await wasPrevented).toBe(true);
  await expect.poll(() => menuTexts(from)).toEqual(["Cut", "Copy", "Paste", "Select all"]);
});

test("with a saved wallet the app opens on Wallets; a link or a later Scan stays on the scanner", async ({ page }) => {
  await seedWallet(page, { label: "Savings", scriptType: "p2tr", network: "mainnet" });
  await mockTauri(page, { local: CUSTOM_BACKEND });
  await page.goto("/");
  await expect(page).toHaveURL(/:3335\/wallets\/$/);
  await expect(page.getByTestId("wallets-list").getByRole("button", { name: /Savings/ })).toBeVisible();
  // Once per launch: Scan goes to the scanner and stays there
  await page.getByRole("navigation", { name: "Main navigation" }).first().getByRole("button", { name: "Scan" }).click();
  await expect(page).toHaveURL(/:3335\/$/);
  await expect(page.locator("[data-testid='address-input']")).toBeVisible();
});

test("with a saved wallet, a launch with a link opens the link, not Wallets", async ({ page }) => {
  await seedWallet(page, {});
  await mockTauri(page, { local: CUSTOM_BACKEND });
  await page.goto(`/#tx=${LEGACY_TX}`);
  await expect(page.locator("[data-testid='score-display']")).toBeVisible({ timeout: 15_000 });
  await expect(page).toHaveURL(/:3335\/#tx=/);
});

test("sidebar sections, and the Settings pane with the backend entry", async ({ page }) => {
  await mockTauri(page, { local: CUSTOM_BACKEND });
  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Main navigation" }).first();
  // Client-side route changes stay within the CSP (no injected inline scripts)
  for (const [name, path] of [["Wallets", "/wallets/"], ["Learn", "/guide/"], ["Graph", "/graph/"], ["Scan", "/"]] as const) {
    await sidebar.getByRole("button", { name }).click();
    await expect(page).toHaveURL(new RegExp(`:3335${path}(#.*)?$`));
  }
  await sidebar.getByRole("button", { name: "Settings" }).click();
  const pane = page.getByRole("dialog", { name: "Settings" });
  await expect(pane).toBeVisible();
  await expect(pane.getByText("http://node.test:3006/api")).toBeVisible();
  await expect(pane.getByRole("switch", { name: /Lock the app/ })).toBeVisible();
});

test("app lock: the gate opens only with the passphrase", async ({ page }) => {
  await mockTauri(page, { local: { ...CUSTOM_BACKEND, "ami-app-lock": "1" }, lockPassphrase: "correct horse battery" });
  await page.goto("/");
  const lock = page.getByRole("dialog", { name: "am-i.exposed is locked" });
  await expect(lock).toBeVisible();
  await expect(page.locator("[data-testid='address-input']")).toHaveCount(0);

  const pass = lock.getByLabel("Passphrase");
  await pass.fill("wrong passphrase");
  await lock.getByRole("button", { name: "Unlock" }).click();
  await expect(lock.getByRole("alert")).toHaveText("Wrong passphrase");

  await pass.fill("correct horse battery");
  await lock.getByRole("button", { name: "Unlock" }).click();
  await expect(lock).toBeHidden();
  await expect(page.locator("[data-testid='address-input']")).toBeVisible();
});

test.describe("built-in Tor screen", () => {
  const TOR = { "ami-backend-choice": "tor", "ami-socks-proxy": "builtin-tor" };

  test("shows the connection progress, then gets out of the way once Tor is ready", async ({ page }) => {
    // Enough steps that the screen is still up for the focus check (it raced a fast mock under load)
    await mockTauri(page, { local: TOR, tor: [torAt(30), torAt(30), torAt(30), torAt(30), torAt(85), torAt(85), TOR_READY] });
    await page.goto("/");
    const screen = page.getByRole("dialog", { name: "Connecting to Tor" });
    await expect(screen).toBeVisible();
    await expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", /30|85/);
    // Focus is inside the screen, not on the app waiting behind it
    await expect.poll(() => screen.evaluate((el) => el.contains(document.activeElement)), { timeout: 3_000 }).toBe(true);
    // Connected: it says so for a moment instead of vanishing, then fades
    const done = page.getByRole("dialog", { name: "Connected through Tor" });
    await expect(done).toBeVisible({ timeout: 15_000 });
    await expect(done.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
    await expect(done).toBeHidden({ timeout: 5_000 });
    await expect(page.locator("[data-testid='address-input']")).toBeVisible();
  });

  test("phone top bar: the Tor pill shows the state, connected here", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockTauri(page, { local: TOR, tor: [TOR_READY] });
    await page.goto("/");
    await expect(page.getByRole("status").filter({ hasText: /^Tor$/ })).toBeVisible();
    await expect(page.getByRole("dialog", { name: /Tor/ })).toHaveCount(0);
  });

  test("Use without Tor asks first, then switches to the public backend", async ({ page }) => {
    await mockTauri(page, { local: TOR, tor: [torAt(40)] });
    await page.goto("/");
    const screen = page.getByRole("dialog", { name: "Connecting to Tor" });
    await screen.getByRole("button", { name: "Use without Tor" }).click();
    await expect(screen.getByText(/mempool.space sees your IP address/)).toBeVisible();
    // Keep waiting backs out of the question
    await screen.getByRole("button", { name: "Keep waiting" }).click();
    await expect(screen.getByRole("button", { name: "Connect directly" })).toHaveCount(0);
    await screen.getByRole("button", { name: "Use without Tor" }).click();
    await screen.getByRole("button", { name: "Connect directly" }).click();

    await expect(page.locator("[data-testid='address-input']")).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Connecting to Tor" })).toHaveCount(0);
    expect(await page.evaluate(() => [localStorage.getItem("ami-backend-choice"), localStorage.getItem("ami-socks-proxy")])).toEqual(["public", null]);
    expect(await ipcLog(page)).toContain("http_fetch");
  });

  test("own server through Tor: the screen shows, with no switch to mempool.space", async ({ page }) => {
    await mockTauri(page, { local: { ...CUSTOM_BACKEND, "ami-socks-proxy": "builtin-tor" }, tor: [torAt(40)] });
    await page.goto("/");
    const screen = page.getByRole("dialog", { name: "Connecting to Tor" });
    await expect(screen).toBeVisible();
    await expect(screen.getByRole("button", { name: "Choose another backend" })).toBeVisible();
    await expect(screen.getByRole("button", { name: "Use without Tor" })).toHaveCount(0);
  });

  test("failure: the error, Retry now, and Choose another backend", async ({ page }) => {
    await mockTauri(page, { local: TOR, tor: [torFailed("network unreachable")] });
    await page.goto("/");
    const screen = page.getByRole("dialog", { name: "Tor is not connected" });
    await expect(screen).toBeVisible();
    await expect(screen.getByText("network unreachable")).toBeVisible();
    const before = (await ipcLog(page)).filter((c) => c === "tor_start").length;
    await screen.getByRole("button", { name: "Retry now" }).click();
    await expect.poll(async () => (await ipcLog(page)).filter((c) => c === "tor_start").length).toBeGreaterThan(before);

    await screen.getByRole("button", { name: "Choose another backend" }).click();
    const setup = page.getByRole("dialog", { name: "Change backend" });
    await expect(setup).toBeVisible();
    await expect(setup.getByRole("radio", { name: /mempool\.space/ })).toHaveAttribute("aria-checked", "true");
    await expect(setup.getByRole("radio", { name: "Built-in Tor" })).toHaveAttribute("aria-checked", "true");
    // Cancel goes back to the Tor screen, the backend unchanged
    await page.keyboard.press("Escape");
    await expect(setup).toBeHidden();
    await expect(screen).toBeVisible();
  });
});

test("first run: own Electrum, direct, and the certificate question shows the fingerprint to compare", async ({ page }) => {
  await mockTauri(page, { electrumError: `TLS_UNTRUSTED:${"ab".repeat(32)}` });
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: SETUP });
  await dialog.getByRole("radio", { name: /My own Electrum server/ }).click();
  await dialog.getByPlaceholder("ssl://umbrel.local:50002").fill("ssl://umbrel.local:50002");
  await expect(dialog.getByRole("radio", { name: "Direct" })).toHaveAttribute("aria-checked", "true");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  const prompt = dialog.getByRole("alert");
  await expect(prompt).toContainText("self-signed");
  expect(await routes(page)).toEqual([["ssl://umbrel.local:50002", null]]);
  // Four lines of eight bytes
  await expect(prompt.getByText(Array(8).fill("ab").join(":"), { exact: true })).toHaveCount(4);
  await expect(prompt.getByRole("button", { name: "Trust this certificate" })).toBeInViewport();
  await expect(dialog.getByRole("button", { name: "Save and continue" })).toBeDisabled();
});

test("no system keychain: the passphrase is created, with the mismatch explained", async ({ page }) => {
  await mockTauri(page, { local: CUSTOM_BACKEND, storeOpenError: "no-keyring" });
  await page.goto("/");
  const lock = page.getByRole("dialog", { name: "Set a passphrase" });
  await lock.getByLabel("Passphrase", { exact: true }).fill("correct horse battery");
  await lock.getByLabel("Repeat the passphrase").fill("correct horse batter");
  await expect(lock.getByText("The passphrases do not match")).toBeVisible();
  await expect(lock.getByRole("button", { name: "Set the passphrase" })).toBeDisabled();
});

test("Settings: grouped, Escape closes it and focus returns", async ({ page }) => {
  await mockTauri(page, { local: CUSTOM_BACKEND });
  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Main navigation" }).first();
  await sidebar.getByRole("button", { name: "Settings" }).click();
  const pane = page.getByRole("dialog", { name: "Settings" });
  for (const group of ["Connection", "Privacy and security", "General", "Data on this device"]) {
    await expect(pane.getByRole("heading", { name: group })).toBeVisible();
  }
  expect(await pane.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(pane).toBeHidden();
  await expect(sidebar.getByRole("button", { name: "Settings" })).toBeFocused();
});

test.describe("phone width", () => {
  test.use({ viewport: { width: 390, height: 844 }, userAgent: ANDROID_UA, hasTouch: true, isMobile: true });

  test("tab bar instead of the sidebar: Scan, Wallets, Graph, Observatory, More; More holds Learn and Settings", async ({ page }) => {
    await mockTauri(page, { local: CUSTOM_BACKEND });
    await page.goto("/");
    const tabs = page.locator("nav.native-tabbar");
    await expect(tabs).toBeVisible();
    await expect(tabs.getByRole("button")).toHaveText(["Scan", "Wallets", "Graph", "Observatory", "More"]);
    // The desktop sidebar is the other "Main navigation"
    await expect(page.locator("nav[aria-label='Main navigation']:not(.native-tabbar)")).toBeHidden();
    await tabs.getByRole("button", { name: "Wallets" }).click();
    await expect(page).toHaveURL(/:3335\/wallets\/$/);
    await tabs.getByRole("button", { name: "More" }).click();
    const pane = page.getByRole("dialog", { name: "Settings" });
    await expect(pane).toBeVisible();
    await pane.getByTestId("more-learn").click();
    await expect(page).toHaveURL(/:3335\/guide\/$/);
    await expect(pane).toBeHidden();
  });

  test("Settings reaches About (no sidebar on phones); Up is a 44px target", async ({ page }) => {
    await mockTauri(page, { local: CUSTOM_BACKEND });
    await page.goto("/");
    await page.locator("nav.native-tabbar").getByRole("button", { name: "More" }).click();
    const pane = page.getByRole("dialog", { name: "Settings" });
    await pane.getByRole("button", { name: /About am-i.exposed/ }).click();
    await expect(page.getByRole("dialog", { name: "am-i.exposed" })).toBeVisible();
    await page.getByRole("button", { name: "Close" }).filter({ visible: true }).last().click();
    const up = page.getByRole("button", { name: "Up", exact: true });
    expect((await up.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await up.click();
    await expect(pane).toBeHidden();
  });
});

test("CSP: injected inline scripts and direct external connections are blocked", async ({ page, violations }) => {
  violations.push({ directive: "script-src-elem", blocked: "", sample: "" }, { directive: "connect-src", blocked: "", sample: "" });
  await mockTauri(page, { local: CUSTOM_BACKEND });
  await page.goto("/");
  await expect(page.locator("[data-testid='address-input']")).toBeVisible();
  const ran = await page.evaluate(async () => {
    const s = document.createElement("script");
    s.textContent = "window.__injected = true";
    document.head.appendChild(s);
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "https://example.com/");
    xhr.send();
    await new Promise((r) => setTimeout(r, 200));
    return (window as unknown as { __injected?: boolean }).__injected === true;
  });
  expect(ran).toBe(false);
  const seen = (await cspViolations(page)).map((v) => v.directive);
  expect(seen).toEqual(expect.arrayContaining(["script-src-elem", "connect-src"]));
});
