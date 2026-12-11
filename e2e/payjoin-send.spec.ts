import { test as base, expect, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import * as btc from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { mockMempoolApi } from "./helpers/mock-api";
import { DESCRIPTOR, mockWallet, signPsbt, XPUB, type WalletCoin } from "./helpers/test-wallet";
import { botMode, botOriginal, botUri, botUtxo, chainMock, type ChainMock } from "./helpers/payjoin-stack";

/**
 * Payjoin sending against a real local BIP77 stack (scripts/payjoin-test-stack.sh: two
 * payjoin-mailroom instances and the pj-test-receiver bot). Needs PAYJOIN_E2E=1 and the
 * NEXT_PUBLIC_PAYJOIN_TEST=1 build in out-payjoin/ (see playwright.config.ts).
 * The receiver's bot is shared state: run with --workers=1.
 */
base.skip(process.env.PAYJOIN_E2E !== "1", "needs the local Payjoin stack (PAYJOIN_E2E=1)");

const SHOTS = process.env.WF_SHOTS ?? "test-results";
const BOT_ADDRESS = "bc1q2vfxp232rx0z9rzn0hay9jptagk8c86d9w4l7k";
const SUBSTITUTE = btc.p2wpkh(secp256k1.getPublicKey(new Uint8Array(32).fill(0x33), true)).address!;

/** Everything a test watches for leaks: every request and address-bar URL of every context, the URIs used. */
interface Watch { requests: Request[]; urls: string[]; uris: string[]; broadcastAt: number | null }

/** Watch one context (call it for every context a test opens): its requests, and each URL its pages show, closed pages included. */
function watchContext(ctx: BrowserContext, w: Watch) {
  ctx.on("request", (r) => {
    w.requests.push(r);
    if (w.broadcastAt === null && r.method() === "POST" && new URL(r.url()).pathname === "/api/tx") w.broadcastAt = w.requests.length - 1;
  });
  // framenavigated also fires for pushState, replaceState and hash changes
  const onPage = (p: Page) => p.on("framenavigated", (f) => w.urls.push(f.url()));
  ctx.pages().forEach(onPage);
  ctx.on("page", onPage);
}

const test = base.extend<{ watch: Watch }>({
  watch: [async ({ context }, use) => {
    const w: Watch = { requests: [], urls: [], uris: [], broadcastAt: null };
    watchContext(context, w);
    await use(w);
    const { utxo } = await botUtxoCached();
    const text = (r: Request) => `${r.url()} ${r.postData() ?? ""}`;
    // No request carries the xpub, the BIP21 URI or a pj= parameter
    const leaks = w.requests.filter((r) => {
      const s = text(r);
      return s.includes(XPUB) || /pj=/i.test(s) || w.uris.some((u) => s.includes(u) || s.includes(u.split("pj=")[1]!));
    });
    expect(leaks.map((r) => r.url())).toEqual([]);
    // Nothing is asked about the recipient's coins or addresses before the broadcast
    const before = w.broadcastAt === null ? w.requests : w.requests.slice(0, w.broadcastAt);
    const backend = before.filter((r) => !new URL(r.url()).host.startsWith("localhost") && !new URL(r.url()).host.startsWith("127.0.0.1"));
    expect(backend.map((r) => r.url()).filter((u) => [utxo, BOT_ADDRESS, SUBSTITUTE].some((x) => u.includes(x)))).toEqual([]);
    // The URI never reaches the address bar
    expect(w.urls.length).toBeGreaterThan(0);
    expect(w.urls.filter((u) => /pj=https?:/i.test(decodeURIComponent(u)))).toEqual([]);
  }, { auto: true }],
});

let botTxid: string | null = null;
async function botUtxoCached() {
  botTxid ??= (await botUtxo()).txid;
  return { utxo: botTxid };
}

async function setup(page: Page): Promise<{ coins: WalletCoin[]; chain: ChainMock }> {
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
  await mockMempoolApi(page);
  const coins = await mockWallet(page);
  const chain = await chainMock(page, coins, await botUtxo());
  return { coins, chain };
}

const dialog = (page: Page) => page.getByTestId("payjoin-dialog");
const selector = (page: Page) => page.getByTestId("coin-selector");
const pill = (page: Page) => page.getByTestId("pj-pill");

async function openWallet(page: Page) {
  await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: /Coin Selection Advisor/ }).click();
}

/** Enters a payment request in the recipient field; the signer question is answered once per wallet. */
async function enterUri(page: Page, uri: string, w: Watch) {
  w.uris.push(uri);
  const to = selector(page).getByLabel("Recipient address (optional)");
  await to.fill(uri);
  await to.blur();
  await expect(to).toHaveValue(BOT_ADDRESS);
}

async function answerSigner(page: Page) {
  const q = page.getByTestId("payjoin-signer");
  await q.getByRole("button", { name: "Sparrow or other software" }).click();
  await expect(page.getByTestId("payjoin-banner")).toContainText("This recipient accepts Payjoin.");
}

/** From the plans to the Payjoin dialog's review. */
async function payWithPayjoin(page: Page, amount = "80000") {
  await selector(page).getByLabel("Amount (sats)").fill(amount);
  await selector(page).getByRole("button", { name: "Suggest selection" }).click();
  const create = selector(page).getByTestId("plan-create-tx").first();
  await expect(create).toHaveText("Pay with Payjoin");
  await create.click();
  await expect(dialog(page).getByTestId("pj-review")).toBeVisible();
}

/** Export, sign in Node, bring the signed copy back (Sign 1 and Sign 2). */
async function signStep(d: Locator) {
  await d.getByTestId("psbt-tab-copy").click();
  const b64 = await d.getByLabel("PSBT (base64)").inputValue();
  await d.getByTestId("psbt-signed-input").fill(signPsbt(b64));
  await d.getByTestId("psbt-check").click();
  await expect(d.getByTestId("psbt-match")).toBeVisible();
  await d.getByTestId("psbt-continue").click();
}

/** Review -> Sign 1 -> the recipient's turn. */
async function sign1(page: Page, opts: { lockOutput?: boolean; shot?: string } = {}) {
  const d = dialog(page);
  if (opts.lockOutput === false) await d.getByTestId("pj-lock-output").uncheck();
  // The dialog animates in: wait for it before probing the optional checkboxes
  await expect(d.getByTestId("pj-build")).toBeVisible();
  await page.waitForTimeout(300);
  const confirm = d.getByTestId("pj-confirm-warnings");
  if (await confirm.isVisible()) await confirm.check();
  // Mainnet: Payjoin sending is experimental and asks for an explicit tick
  const experimental = d.getByTestId("pj-confirm-experimental");
  if (await experimental.isVisible()) await experimental.check();
  if (opts.shot) await shot(page, `review-${opts.shot}`);
  await d.getByTestId("pj-build").click();
  await expect(d.getByTestId("pj-sign1")).toBeVisible({ timeout: 20_000 });
  if (opts.shot) await shot(page, `sign1-${opts.shot}`);
  await signStep(d);
  await expect(d.getByTestId("pj-waiting")).toBeVisible({ timeout: 20_000 });
  await expect(pill(page)).toHaveAccessibleName("Payjoin payment in progress (1)");
}

/** Check (both views) -> Sign 2 -> Send -> the normal send path, broadcast; returns the broadcast txid. */
async function checkToBroadcast(page: Page, chain: ChainMock, shotName?: string): Promise<string> {
  const d = dialog(page);
  await expect(d.getByTestId("pj-check")).toBeVisible({ timeout: 90_000 });
  await expect(d.getByTestId("pj-continue")).toBeEnabled({ timeout: 20_000 });
  const card = d.getByTestId("payjoin-card");
  await expect(card).toBeVisible();
  await card.getByRole("tab", { name: "Everyone else's view" }).click();
  await expect(card.getByRole("tab", { name: "Everyone else's view" })).toHaveAttribute("aria-selected", "true");
  if (shotName) await shot(page, `check-outsider-${shotName}`);
  await card.getByRole("tab", { name: "Clear view" }).click();
  await expect(card.getByRole("tab", { name: "Clear view" })).toHaveAttribute("aria-selected", "true");
  await expect(card).toContainText("You paid");
  if (shotName) await shot(page, `check-${shotName}`);
  await d.getByTestId("pj-continue").click();

  await expect(d.getByTestId("pj-sign2")).toBeVisible();
  if (shotName) await shot(page, `sign2-${shotName}`);
  await signStep(d);
  await expect(d.getByTestId("pj-send")).toBeVisible({ timeout: 20_000 });
  if (shotName) await shot(page, `send-${shotName}`);
  await d.getByTestId("pj-broadcast").click();
  await expect(d).toBeHidden();

  // Before You Send, then the broadcast
  await expect(page.getByText("Signed, ready to broadcast")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("broadcast-open").click();
  await page.getByTestId("broadcast-confirm").click();
  await expect.poll(() => chain.broadcasts.length).toBe(1);
  const txid = btc.Transaction.fromRaw(Buffer.from(chain.broadcasts[0]!, "hex"), { allowUnknownOutputs: true }).id;
  await expect(page).toHaveURL(new RegExp(`#tx=${txid}&pj=[0-9]+:[sr]+:[sr]+$`), { timeout: 20_000 });
  // The user's own Payjoin: "You" in the card
  await expect(page.getByTestId("payjoin-card")).toContainText("You paid", { timeout: 20_000 });
  return txid;
}

async function shot(page: Page, name: string) {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/pj-${name}.png` });
}

/** The chain watch runs every 60 s once nothing is polled: jump the page clock past it. */
async function nextWatch(page: Page) {
  await page.clock.fastForward("01:05");
}

/** Jumps the clock until the watch has seen the block: one jump can land before the timer is armed */
async function watchUntil(page: Page, heading: string) {
  const h = dialog(page).getByRole("heading", { name: heading, exact: true });
  await expect(async () => {
    await nextWatch(page);
    await expect(h).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 45_000 });
}

test.describe.configure({ mode: "serial", timeout: 240_000 });

for (const [w, h] of [[1440, 900], [390, 844]] as const) {
  test(`happy path at ${w}px: plan, Sign 1, waiting, Check, Sign 2, broadcast, confirming, paid`, async ({ page, watch }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.clock.install();
    const { chain } = await setup(page);
    await botMode("answer");
    const uri = await botUri();
    await openWallet(page);
    await enterUri(page, uri, watch);
    await answerSigner(page);
    await payWithPayjoin(page);
    await sign1(page, { shot: String(w) });
    await shot(page, `waiting-${w}`);
    const txid = await checkToBroadcast(page, chain, String(w));
    await shot(page, `result-${w}`);

    // Confirming: from the header pill
    await pill(page).click();
    await expect(dialog(page).getByTestId("pj-paid-payjoin")).toContainText("Paid with Payjoin, confirming");
    await shot(page, `confirming-${w}`);
    chain.mine();
    await watchUntil(page, "Paid with Payjoin");
    await shot(page, `paid-${w}`);
    expect(chain.broadcasts).toHaveLength(1);
    expect(txid).toMatch(/^[0-9a-f]{64}$/);
  });
}

test("reload while waiting: the pill resumes the payment and it completes", async ({ page, watch }) => {
  const { chain } = await setup(page);
  await botMode("delay:12");
  const uri = await botUri();
  await openWallet(page);
  await enterUri(page, uri, watch);
  await answerSigner(page);
  await payWithPayjoin(page);
  await sign1(page);

  // The reload keeps no wallet key: the wallet's link opens it again
  await page.reload();
  // The reloaded page has started (its notice: no key kept for the placeholder) before the link opens
  await expect(page.getByTestId("session-wallet-gone")).toBeVisible({ timeout: 15_000 });
  await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
  await expect(pill(page)).toHaveAccessibleName("Payjoin payment in progress (1)", { timeout: 20_000 });
  await pill(page).click();
  // Opens in the loaded wallet: Check can go on to Sign 2
  await expect(dialog(page).getByTestId("pj-waiting").or(dialog(page).getByTestId("pj-check"))).toBeVisible();
  await checkToBroadcast(page, chain);
});

test("a new browser context with the same storage resumes; without the wallet, Check asks to open it", async ({ page, context, browser, watch }) => {
  await setup(page);
  await botMode("answer");
  const uri = await botUri();
  await openWallet(page);
  await enterUri(page, uri, watch);
  await answerSigner(page);
  await payWithPayjoin(page);
  await sign1(page);
  await page.close();
  const state = await context.storageState({ indexedDB: true });

  const other: BrowserContext = await browser.newContext({ storageState: state });
  watchContext(other, watch);
  try {
    const p2 = await other.newPage();
    const { chain } = await setup(p2);
    await p2.goto("/");
    // The lease of the closed tab may hold up to 30 s
    await expect(pill(p2)).toBeVisible({ timeout: 45_000 });
    await pill(p2).click();
    await expect(dialog(p2).getByTestId("pj-open-wallet")).toBeVisible({ timeout: 90_000 });
    await expect(dialog(p2).getByTestId("pj-open-wallet")).toContainText("Open this wallet to continue");
    await dialog(p2).getByRole("button", { name: "Close" }).click();

    await openWallet(p2);
    await selector(p2).getByTestId("payjoin-resume").getByRole("button", { name: "Open it" }).click();
    await checkToBroadcast(p2, chain);
  } finally {
    await other.close();
  }
});

test("the recipient never answers and broadcasts the original: paid normally", async ({ page, watch }) => {
  test.slow();
  await page.clock.install();
  const { chain } = await setup(page);
  await botMode("fallback");
  const uri = await botUri();
  await openWallet(page);
  await enterUri(page, uri, watch);
  await answerSigner(page);
  await payWithPayjoin(page);
  // The receiver keeps the last Original it got (an earlier test's): wait for this one
  const earlier = await botOriginal().catch(() => null);
  await sign1(page);

  await expect.poll(() => botOriginal().catch(() => null), { timeout: 30_000 }).not.toBe(earlier);
  chain.injectBroadcast(await botOriginal());
  await expect(dialog(page).getByTestId("pj-paid-fallback")).toContainText("Sent normally, confirming", { timeout: 90_000 });

  // Confirmed and seen: the coins are free, the mailbox stays used
  chain.mine();
  await watchUntil(page, "Paid normally");
  await dialog(page).getByRole("button", { name: "Close" }).last().click();
  await enterUri(page, uri, watch);
  await expect(page.getByTestId("payjoin-reason")).toContainText("This payment request was already used. Ask the recipient for a new one.");
  expect(chain.broadcasts).toHaveLength(0);
});

test("the request expires while waiting: stop screen, Send the original now, a rejected broadcast is decided by outspends", async ({ page, watch }) => {
  test.slow();
  const { chain } = await setup(page);
  await botMode("never");
  const uri = await botUri(20);
  await openWallet(page);
  await enterUri(page, uri, watch);
  await answerSigner(page);
  await payWithPayjoin(page);
  await sign1(page);

  await expect(dialog(page).getByTestId("pj-stop-screen")).toBeVisible({ timeout: 90_000 });
  await expect(dialog(page).getByTestId("pj-keep-waiting")).toHaveCount(0);
  chain.rejectNext();
  await dialog(page).getByTestId("pj-send-original").click();
  await expect(dialog(page)).toBeHidden({ timeout: 20_000 });
  await expect(page.getByText("Signed, ready to broadcast")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("broadcast-open").click();
  await page.getByTestId("broadcast-confirm").click();
  // The stored original went out; the node refused it and nothing spent the coins
  await expect.poll(() => chain.broadcasts.length).toBe(1);
  expect(chain.broadcasts[0]).toBe(await botOriginal());
  await expect(page.getByTestId("broadcast-pj-stop")).toContainText("The original payment was not sent.");
});

test("guards: a used request, the same address, locked coins, and two tabs poll as one", async ({ page, context, watch }) => {
  test.slow();
  const { coins } = await setup(page);
  await botMode("never");
  const uri = await botUri();
  await openWallet(page);
  await enterUri(page, uri, watch);
  await answerSigner(page);
  await payWithPayjoin(page);
  await sign1(page);
  await dialog(page).getByRole("button", { name: "Close" }).click();
  await expect(dialog(page)).toBeHidden();

  // The same address (any request from this recipient) while the payment is open
  await enterUri(page, await botUri(), watch);
  await expect(selector(page).getByRole("alert").filter({ hasText: "A Payjoin payment to this address is in progress." })).toBeVisible();

  // Locked coins: never in a plan, marked in the coin list
  const lock = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("aie-payjoin"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all = await new Promise<{ outpoints: string[] }[]>((res) => { const q = db.transaction("locks").objectStore("locks").getAll(); q.onsuccess = () => res(q.result as { outpoints: string[] }[]); });
    return all[0]!.outpoints;
  });
  expect(lock.length).toBeGreaterThan(0);
  const to = selector(page).getByLabel("Recipient address (optional)");
  await to.fill("");
  await selector(page).getByLabel("Amount (sats)").fill("20000");
  await selector(page).getByRole("button", { name: "Suggest selection" }).click();
  await expect(selector(page).getByTestId("plan-coins").first()).toBeVisible();
  for (const op of lock) await expect(selector(page).locator(`[data-testid="plan-coins"] [title="${op}"]`)).toHaveCount(0);
  const free = coins.find((c) => !lock.includes(`${c.txid}:${c.vout}`))!;
  await expect(selector(page).locator(`[data-testid="plan-coins"] [title="${free.txid}:0"]`).first()).toBeVisible();
  await page.getByRole("button", { name: /Coins \(UTXOs\)/ }).click();
  await expect(page.getByTestId("utxo-list").getByText("In a Payjoin payment")).toHaveCount(lock.length);

  // Two tabs: only the lease holder polls the relay
  const relayed = new Map<Page, number>();
  const count = (p: Page) => p.on("request", (r) => { if (r.url().startsWith("http://localhost:3502")) relayed.set(p, (relayed.get(p) ?? 0) + 1); });
  count(page);
  const second = await context.newPage();
  count(second);
  await second.goto("/");
  await expect(pill(second)).toBeVisible({ timeout: 20_000 });
  relayed.clear();
  const total = () => [...relayed.values()].reduce((x, y) => x + y, 0);
  // Polls are long polls (about one per 30 s): two of them, then see who made them
  await expect.poll(total, { timeout: 90_000 }).toBeGreaterThanOrEqual(2);
  expect([...relayed.keys()]).toHaveLength(1);
});

test("output substitution: refused with Keep the payment address fixed on", async ({ page, watch }) => {
  const { chain } = await setup(page);
  await botMode("substitute");
  const uri = await botUri();
  expect(uri).not.toMatch(/pjos=0/i);
  await openWallet(page);
  await enterUri(page, uri, watch);
  await answerSigner(page);
  await payWithPayjoin(page);
  await sign1(page);
  const d = dialog(page);
  await expect(d.getByTestId("pj-check")).toBeVisible({ timeout: 90_000 });
  await expect(d.getByTestId("pj-continue")).toBeEnabled({ timeout: 20_000 });
  await expect(d.getByTestId("pj-confirm-sub")).toHaveCount(0);
  await expect(d).not.toContainText(SUBSTITUTE);
  await checkToBroadcast(page, chain);
  const tx = btc.Transaction.fromRaw(Buffer.from(chain.broadcasts[0]!, "hex"), { allowUnknownOutputs: true });
  const pays = Array.from({ length: tx.outputsLength }, (_, i) => btc.Address(btc.NETWORK).encode(btc.OutScript.decode(tx.getOutput(i).script!)));
  expect(pays).toContain(BOT_ADDRESS);
  expect(pays).not.toContain(SUBSTITUTE);
});

test("output substitution: with the address not kept fixed, Check asks to confirm the new address", async ({ page, watch }) => {
  await setup(page);
  await botMode("substitute");
  const uri = await botUri();
  await openWallet(page);
  await enterUri(page, uri, watch);
  await answerSigner(page);
  await payWithPayjoin(page);
  await sign1(page, { lockOutput: false });
  const d = dialog(page);
  await expect(d.getByTestId("pj-check")).toBeVisible({ timeout: 90_000 });
  await expect(d).toContainText("The recipient asks to be paid at another address:", { timeout: 20_000 });
  await expect(d).toContainText(SUBSTITUTE);
  await expect(d.getByTestId("pj-continue")).toBeDisabled();
  await d.getByTestId("pj-confirm-sub").check();
  await expect(d.getByTestId("pj-continue")).toBeEnabled();
  await d.getByTestId("pj-continue").click();
  await expect(d.getByTestId("pj-device-lines")).toContainText(SUBSTITUTE);
});
