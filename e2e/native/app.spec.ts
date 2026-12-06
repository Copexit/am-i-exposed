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

test("first run: backend window, nothing requested before a backend is tested", async ({ page }) => {
  await mockTauri(page);
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "Choose where blockchain data comes from" });
  await expect(dialog).toBeVisible();
  expect(await ipcLog(page)).not.toContain("http_fetch");

  await dialog.getByRole("radio", { name: /My own node/ }).click();
  const url = dialog.getByPlaceholder("http://umbrel.local:3006/api");
  await url.fill("http://node.test:3006/api");
  await expect(dialog.getByRole("button", { name: "Save and continue" })).toBeDisabled();
  // Enter in the address field tests it
  await url.press("Enter");
  await expect(dialog.getByRole("status")).toContainText("block 880,000");
  await dialog.getByRole("button", { name: "Save and continue" }).click();

  await expect(page.getByRole("dialog", { name: "Choose where blockchain data comes from" })).toBeHidden();
  await expect(page.locator("[data-testid='address-input']")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("ami-custom-api-url"))).toBe("http://node.test:3006/api");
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

test("sidebar sections, and the Settings pane with the backend entry", async ({ page }) => {
  await mockTauri(page, { local: CUSTOM_BACKEND });
  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Main navigation" }).first();
  // Client-side route changes stay within the CSP (no injected inline scripts)
  for (const [name, path] of [["Learn", "/guide/"], ["Graph", "/graph/"], ["Scan", "/"]] as const) {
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
    await mockTauri(page, { local: TOR, tor: [torAt(30), torAt(30), torAt(85), TOR_READY] });
    await page.goto("/");
    const screen = page.getByRole("dialog", { name: "Connecting to Tor" });
    await expect(screen).toBeVisible();
    await expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", /30|85/);
    // Focus is inside the screen, not on the app waiting behind it
    expect(await screen.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await expect(screen).toBeHidden({ timeout: 10_000 });
    await expect(page.locator("[data-testid='address-input']")).toBeVisible();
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
    await expect(setup.getByRole("radio", { name: /Through Tor/ })).toHaveAttribute("aria-checked", "true");
    // Cancel goes back to the Tor screen, the backend unchanged
    await page.keyboard.press("Escape");
    await expect(setup).toBeHidden();
    await expect(screen).toBeVisible();
  });
});

test("first run: Electrum certificate question shows the fingerprint to compare", async ({ page }) => {
  await mockTauri(page, { electrumError: `TLS_UNTRUSTED:${"ab".repeat(32)}` });
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "Choose where blockchain data comes from" });
  await dialog.getByRole("radio", { name: /Electrum server/ }).click();
  await dialog.getByPlaceholder("ssl://umbrel.local:50002").fill("ssl://umbrel.local:50002");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  const prompt = dialog.getByRole("alert");
  await expect(prompt).toContainText("self-signed");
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

  test("tab bar instead of the sidebar; Settings tab opens the pane", async ({ page }) => {
    await mockTauri(page, { local: CUSTOM_BACKEND });
    await page.goto("/");
    const tabs = page.locator("nav.native-tabbar");
    await expect(tabs).toBeVisible();
    await expect(tabs.getByRole("button")).toHaveCount(5);
    // The desktop sidebar is the other "Main navigation"
    await expect(page.locator("nav[aria-label='Main navigation']:not(.native-tabbar)")).toBeHidden();
    await tabs.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  });

  test("Settings reaches About (no sidebar on phones); Up is a 44px target", async ({ page }) => {
    await mockTauri(page, { local: CUSTOM_BACKEND });
    await page.goto("/");
    await page.locator("nav.native-tabbar").getByRole("button", { name: "Settings" }).click();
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
