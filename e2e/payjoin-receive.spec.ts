import { test as base, expect, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import * as btc from "@scure/btc-signer";
import { mockMempoolApi } from "./helpers/mock-api";
import { DESCRIPTOR, mockWallet, signPsbt, XPUB, type WalletCoin } from "./helpers/test-wallet";
import { chainMock, senderMode, senderOriginal, senderPay, senderReset, senderState, type ChainMock } from "./helpers/payjoin-stack";

/**
 * Payjoin receiving with the real engine (the `recv_*` WASM exports) against the local
 * BIP77 stack (scripts/payjoin-test-stack.sh: two payjoin-mailroom instances and the
 * pj-test-sender bot on 3511). Needs PAYJOIN_E2E=1 and the NEXT_PUBLIC_PAYJOIN_TEST=1 build
 * in out-payjoin/ (see playwright.config.ts) with the `recv_*` exports built from source (the CI
 * Payjoin step runs scripts/build-payjoin-wasm.sh first).
 * The key file comes from the "repo": KEYS_URL answered with the stack's own keys
 * (src/lib/payjoin/__tests__/ohttp-keys.local.json, written by the stack script).
 * The sender bot is shared state: run with --workers=1.
 */
base.skip(process.env.PAYJOIN_E2E !== "1", "needs the local Payjoin stack (PAYJOIN_E2E=1)");

/** src/lib/payjoin/receive/keys.ts KEYS_URL */
const KEYS_URL = "https://raw.githubusercontent.com/Copexit/am-i-exposed/main/src/lib/payjoin/ohttp-keys.json";
const KEYS_FILE = path.join(__dirname, "../src/lib/payjoin/__tests__/ohttp-keys.local.json");
const SHOTS = process.env.WF_SHOTS ?? "test-results";
const RAW = { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true } as const;

/**
 * Everything a test watches for leaks: every request and address-bar URL. `started`: requests
 * before the first Payjoin switch (app start-up and the wallet scan); `quiet`: requests before
 * a transaction could pay the session address (after that the wallet's own scan may read it).
 */
interface Watch { requests: Request[]; urls: string[]; started: number | null; quiet: number | null; chain: ChainMock | null }

function watchContext(ctx: BrowserContext, w: Watch) {
  ctx.on("request", (r) => w.requests.push(r));
  const onPage = (p: Page) => p.on("framenavigated", (f) => w.urls.push(f.url()));
  ctx.pages().forEach(onPage);
  ctx.on("page", onPage);
}

const txidOf = (raw: string) => btc.Transaction.fromRaw(Buffer.from(raw, "hex"), RAW).id;

const test = base.extend<{ watch: Watch }>({
  watch: [async ({ context }, use) => {
    // The bot keeps its publications between payments: each test starts from none
    await senderReset();
    const w: Watch = { requests: [], urls: [], started: null, quiet: null, chain: null };
    watchContext(context, w);
    await use(w);
    // OHTTP bodies are encrypted bytes, where /pj=/ can match by chance: only text bodies are searched
    const text = (r: Request) => `${r.url()} ${r.headers()["content-type"]?.startsWith("message/ohttp") ? "" : r.postData() ?? ""}`;
    const host = (r: Request) => new URL(r.url()).host;
    // No request carries the xpub, a derivation path or the payment request
    expect(w.requests.filter((r) => { const s = text(r); return s.includes(XPUB) || /86['h]\/0['h]\/0['h]/.test(s) || /pj=/i.test(s); }).map((r) => r.url())).toEqual([]);
    // The directory only through the relay
    expect(w.requests.filter((r) => host(r) === "localhost:3501" || host(r) === "127.0.0.1:3501").map((r) => r.url())).toEqual([]);
    // The repo key file: never at start-up or on the wallet scan, at most once (cached for 24 h)
    const repo = (r: Request) => host(r) === "raw.githubusercontent.com";
    expect(w.requests.slice(0, w.started ?? w.requests.length).filter(repo).map((r) => r.url())).toEqual([]);
    expect(w.requests.filter(repo).length).toBeLessThanOrEqual(1);
    // No backend lookup of the sender's coins, the Original's or the Payjoin's txid
    const chain = w.chain;
    const original = await senderOriginal();
    const secret = [...(original ? [txidOf(original)] : []), ...(chain?.broadcasts ?? []).map(txidOf), ...(await senderState()).published.map(txidOf)];
    if (original) {
      const tx = btc.Transaction.fromRaw(Buffer.from(original, "hex"), RAW);
      for (let i = 0; i < tx.inputsLength; i++) secret.push(Buffer.from(tx.getInput(i).txid!).toString("hex"));
    }
    const backend = w.requests.slice(0, w.quiet ?? w.requests.length).filter((r) => !host(r).startsWith("localhost") && !host(r).startsWith("127.0.0.1"));
    expect(backend.map((r) => r.url()).filter((u) => secret.some((x) => u.includes(x)))).toEqual([]);
    // The URI never reaches the address bar
    expect(w.urls.filter((u) => /pj=/i.test(decodeURIComponent(u)))).toEqual([]);
  }, { auto: true }],
});

async function setup(page: Page, w: Watch, opts: { unconfirmed?: boolean } = {}): Promise<{ coins: WalletCoin[]; chain: ChainMock }> {
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
  await mockMempoolApi(page);
  const coins = await mockWallet(page);
  if (opts.unconfirmed) {
    // The wallet's coins are all unconfirmed: none can join a Payjoin
    await page.route("**/api/address/*/utxo", (r) => {
      const a = r.request().url().split("/api/address/")[1]!.split("/")[0]!;
      const mine = coins.filter((c) => c.address === a).map((c) => ({ txid: c.txid, vout: c.vout, value: c.value, status: { confirmed: false } }));
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mine) });
    });
  }
  const chain = await chainMock(page, coins, null, { history: true, sender: true });
  w.chain = chain;
  // The "repo" key file: the local stack's keys
  await page.route(KEYS_URL, (r) => r.fulfill({ status: 200, contentType: "text/plain", body: fs.readFileSync(KEYS_FILE, "utf-8") }));
  return { coins, chain };
}

const screen = (page: Page) => page.getByTestId("receive-screen");
const pill = (page: Page) => page.getByTestId("pj-pill");

async function openWallet(page: Page) {
  await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
}

/** The stored request of the session paying `address` (the QR's content). */
async function storedUri(page: Page, address: string): Promise<string> {
  return page.evaluate(async (a) => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("aie-payjoin"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all = await new Promise<{ role?: string; address?: string; uri?: string }[]>((res) => {
      const q = db.transaction("locks").objectStore("locks").getAll();
      q.onsuccess = () => res(q.result as { role?: string; address?: string; uri?: string }[]);
    });
    return all.find((l) => l.role === "receive" && l.address === a)?.uri ?? "";
  }, address);
}

/**
 * Receive -> Payjoin switch (the website's mainnet warning confirmed every time; consent and signer
 * the first time for this wallet) -> the request
 * shows once the gateway answered. Returns the address and the stored URI.
 */
async function startRequest(page: Page, w: Watch, first: boolean): Promise<{ address: string; uri: string }> {
  await page.getByTestId("receive-open").click();
  const rs = screen(page);
  const address = (await rs.getByTestId("receive-address").textContent())!.trim();
  w.started ??= w.requests.length;
  await rs.getByTestId("pj-receive-switch").click();
  // The website on mainnet: the warning's confirm on every turn-on (with the consent lines the first time)
  await rs.getByTestId("pj-receive-confirm-experimental").check();
  await rs.getByTestId("pj-receive-accept").click();
  if (first) await rs.getByTestId("payjoin-signer").getByRole("button", { name: "Sparrow or other software" }).click();
  await expect(rs.getByTestId("pj-receive-copy")).toBeVisible({ timeout: 60_000 });
  const uri = await storedUri(page, address);
  expect(uri).toMatch(/pj=/i);
  return { address, uri };
}

/** Export, sign in Node, bring the signed copy back. */
async function sign(rs: Locator) {
  await expect(rs.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 90_000 });
  await rs.getByTestId("psbt-tab-copy").click();
  const b64 = await rs.getByLabel("PSBT (base64)").inputValue();
  await rs.getByTestId("psbt-signed-input").fill(signPsbt(b64));
  await rs.getByTestId("psbt-check").click();
  await expect(rs.getByTestId("psbt-match")).toBeVisible();
  await rs.getByTestId("psbt-continue").click();
}

const status = (rs: Locator) => rs.getByTestId("pj-receive-status");
const POSTED = "Sent to the sender. Waiting for the payment to appear.";
const SEEN = "Payment seen. Waiting for 1 confirmation.";

/** The address watch runs every 30 s past open: jump the page clock until `check` passes. */
async function watchUntil(page: Page, check: () => Promise<void>) {
  await expect(async () => {
    await page.clock.fastForward("00:35");
    await check();
  }).toPass({ timeout: 90_000 });
}

async function shot(page: Page, name: string) {
  // Finite CSS and Web Animations jump to their end state, so the shot does not depend on timing
  await page.screenshot({ path: `${SHOTS}/pj-receive-${name}.png`, animations: "disabled" });
}

/** Seconds left on the sign screen's countdown */
async function secondsLeft(rs: Locator): Promise<number> {
  const text = (await rs.getByTestId("sign-countdown").first().textContent()) ?? "";
  const m = /(\d+):(\d\d)/.exec(text);
  expect(m, text).not.toBeNull();
  return Number(m![1]) * 60 + Number(m![2]);
}

test.describe.configure({ mode: "serial", timeout: 240_000 });

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`happy path at ${width}px: request, Original, sign, posted, Payjoin on chain, 1 confirmation, received with Payjoin`, async ({ page, watch }) => {
    await page.setViewportSize({ width, height });
    await page.clock.install();
    const { chain } = await setup(page, watch);
    await senderMode("answer");
    await openWallet(page);
    const { uri } = await startRequest(page, watch, true);
    await shot(page, `open-${width}`);
    await senderPay(uri);
    const rs = screen(page);
    await expect(rs.getByTestId("pj-receive-sign")).toBeVisible({ timeout: 90_000 });
    await shot(page, `sign-${width}`);
    watch.quiet = watch.requests.length;
    await sign(rs);
    await expect(status(rs)).toContainText(POSTED, { timeout: 60_000 });
    // The sender takes the proposal and broadcasts the Payjoin
    await watchUntil(page, () => expect(status(rs)).toContainText(SEEN, { timeout: 3_000 }));
    await shot(page, `confirming-${width}`);
    chain.mine();
    const done = rs.getByTestId("pj-receive-received-payjoin");
    await watchUntil(page, () => expect(done).toContainText("Received with Payjoin.", { timeout: 3_000 }));
    await expect(done.getByTestId("pj-receive-outcome-amounts")).toBeVisible();
    await shot(page, `received-${width}`);
    expect(chain.broadcasts).toHaveLength(0);
  });
}

test("give-up: the sender broadcasts its Original while the receiver signs, received without Payjoin, the coin is free again", async ({ page, watch }) => {
  await page.clock.install();
  const { chain } = await setup(page, watch);
  await senderMode("give-up:20");
  await openWallet(page);
  const { uri } = await startRequest(page, watch, true);
  watch.quiet = watch.requests.length;
  await senderPay(uri);
  const rs = screen(page);
  await expect(rs.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 90_000 });
  await watchUntil(page, () => expect(status(rs)).toContainText(SEEN, { timeout: 3_000 }));
  chain.mine();
  const done = rs.getByTestId("pj-receive-received-plain");
  await watchUntil(page, () => expect(done).toContainText("Received without Payjoin.", { timeout: 3_000 }));
  await expect(done.getByTestId("pj-receive-why")).toContainText("The sender broadcast their normal payment.");
  await expect(done.getByTestId("pj-receive-why")).toContainText("Your coin that would have joined is free again.");
  expect(chain.broadcasts).toHaveLength(0);
});

test("signature window: nobody signs within 15 minutes, the Original goes to the backend", async ({ page, watch }) => {
  await page.clock.install();
  const { chain } = await setup(page, watch);
  await senderMode("never");
  await openWallet(page);
  const { uri } = await startRequest(page, watch, true);
  await senderPay(uri);
  const rs = screen(page);
  await expect(rs.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 90_000 });
  watch.quiet = watch.requests.length;
  await page.clock.fastForward("15:30");
  await expect.poll(() => chain.broadcasts.length, { timeout: 30_000 }).toBe(1);
  expect(chain.broadcasts[0]).toBe(await senderOriginal());
  chain.mine();
  const done = rs.getByTestId("pj-receive-received-plain");
  await watchUntil(page, () => expect(done).toContainText("Received without Payjoin.", { timeout: 3_000 }));
  await expect(done.getByTestId("pj-receive-why")).toContainText("The signature window passed. The sender's normal payment was broadcast.");
});

test("proposal window: signed and posted, the sender never takes it, the Original goes to the backend", async ({ page, watch }) => {
  await page.clock.install();
  const { chain } = await setup(page, watch);
  await senderMode("never");
  await openWallet(page);
  const { uri } = await startRequest(page, watch, true);
  await senderPay(uri);
  const rs = screen(page);
  await sign(rs);
  await expect(status(rs)).toContainText(POSTED, { timeout: 60_000 });
  watch.quiet = watch.requests.length;
  await page.clock.fastForward("15:30");
  await expect.poll(() => chain.broadcasts.length, { timeout: 30_000 }).toBe(1);
  expect(chain.broadcasts[0]).toBe(await senderOriginal());
  chain.mine();
  const done = rs.getByTestId("pj-receive-received-plain");
  await watchUntil(page, () => expect(done).toContainText("Received without Payjoin.", { timeout: 3_000 }));
  await expect(done.getByTestId("pj-receive-why")).toContainText("The sender did not complete the Payjoin in time, so their normal payment was broadcast.");
});

test("reuse: the same coins on a new request are refused as seen, nothing broadcast for it", async ({ page, watch }) => {
  const { chain } = await setup(page, watch);
  await senderMode("never");
  await openWallet(page);
  const first = await startRequest(page, watch, true);
  await senderPay(first.uri);
  let rs = screen(page);
  await expect(rs.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 90_000 });
  watch.quiet = watch.requests.length;
  // Receive without Payjoin: the first Original goes out (its coins are now seen)
  await rs.getByTestId("pj-receive-without").click();
  await expect.poll(() => chain.broadcasts.length, { timeout: 30_000 }).toBe(1);
  await rs.getByRole("button", { name: "Close" }).first().click();
  await expect(rs).toBeHidden();

  await senderMode("reuse");
  const second = await startRequest(page, watch, false);
  expect(second.address).not.toBe(first.address);
  await senderPay(second.uri);
  rs = screen(page);
  const ended = rs.getByTestId("pj-receive-ended");
  await expect(ended).toContainText("Payjoin request ended.", { timeout: 90_000 });
  await expect(ended.getByTestId("pj-receive-why")).toContainText("The sender's payment did not pass the checks, so it was not broadcast.");
  expect(chain.broadcasts).toHaveLength(1);
});

test("own-input: an Original spending from the receiver's own address is refused, nothing broadcast", async ({ page, watch }) => {
  const { chain } = await setup(page, watch);
  await senderMode("own-input");
  await openWallet(page);
  const { uri } = await startRequest(page, watch, true);
  await senderPay(uri);
  const ended = screen(page).getByTestId("pj-receive-ended");
  await expect(ended).toContainText("Payjoin request ended.", { timeout: 90_000 });
  await expect(ended.getByTestId("pj-receive-why")).toContainText("The sender's payment did not pass the checks, so it was not broadcast.");
  expect(chain.broadcasts).toHaveLength(0);
});

test("high-minfee: the receiver's fee share would pass the ceiling, no Payjoin, the Original goes to the backend", async ({ page, watch }) => {
  await page.clock.install();
  const { chain } = await setup(page, watch);
  await senderMode("high-minfee");
  await openWallet(page);
  const { uri } = await startRequest(page, watch, true);
  watch.quiet = watch.requests.length;
  await senderPay(uri);
  await expect.poll(() => chain.broadcasts.length, { timeout: 90_000 }).toBe(1);
  expect(chain.broadcasts[0]).toBe(await senderOriginal());
  await expect(screen(page).getByTestId("pj-receive-sign")).toHaveCount(0);
  chain.mine();
  const done = screen(page).getByTestId("pj-receive-received-plain");
  await watchUntil(page, () => expect(done).toContainText("Received without Payjoin.", { timeout: 3_000 }));
  await expect(done.getByTestId("pj-receive-why")).toContainText("The Payjoin could not be completed, so the sender's normal payment was broadcast.");
});

test("no candidate coin (all unconfirmed): no Payjoin, the Original goes to the backend", async ({ page, watch }) => {
  await page.clock.install();
  const { chain } = await setup(page, watch, { unconfirmed: true });
  await senderMode("answer");
  await openWallet(page);
  const { uri } = await startRequest(page, watch, true);
  watch.quiet = watch.requests.length;
  await senderPay(uri);
  await expect.poll(() => chain.broadcasts.length, { timeout: 90_000 }).toBe(1);
  expect(chain.broadcasts[0]).toBe(await senderOriginal());
  chain.mine();
  const done = screen(page).getByTestId("pj-receive-received-plain");
  await watchUntil(page, () => expect(done).toContainText("Received without Payjoin.", { timeout: 3_000 }));
  await expect(done.getByTestId("pj-receive-why")).toContainText("No coin can join right now");
});

test("reload in sign: the pill reopens it and the countdown resumes with the time left", async ({ page, watch }) => {
  await setup(page, watch);
  await senderMode("never");
  await openWallet(page);
  const { uri } = await startRequest(page, watch, true);
  await senderPay(uri);
  let rs = screen(page);
  await expect(rs.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 90_000 });
  const before = await secondsLeft(rs);
  expect(before).toBeLessThanOrEqual(15 * 60);

  // A reload keeps no wallet key: once the reloaded page has started (its notice), the wallet's link opens it again
  await page.reload();
  await expect(page.getByTestId("session-wallet-gone")).toBeVisible({ timeout: 15_000 });
  await openWallet(page);
  await expect(pill(page)).toHaveAccessibleName(/Signature needed/, { timeout: 20_000 });
  await pill(page).click();
  rs = screen(page);
  await expect(rs.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 30_000 });
  const after = await secondsLeft(rs);
  expect(after).toBeLessThanOrEqual(before);
  expect(after).toBeGreaterThan(before - 120);
});

test("compatibility copy: after My device refused this, the copy with the sender's placeholders signs and completes the Payjoin", async ({ page, watch }) => {
  await page.clock.install();
  const { chain } = await setup(page, watch);
  await senderMode("answer");
  await openWallet(page);
  const { uri } = await startRequest(page, watch, true);
  await senderPay(uri);
  const rs = screen(page);
  await expect(rs.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 90_000 });
  await rs.getByTestId("pj-receive-refused-link").click();
  await expect(rs.getByTestId("pj-receive-compat")).toBeVisible();
  // The copy now carries the sender's final scripts as placeholders
  await rs.getByTestId("psbt-tab-copy").click();
  const copy = btc.Transaction.fromPSBT(Buffer.from(await rs.getByLabel("PSBT (base64)").inputValue(), "base64"), RAW);
  const finals = Array.from({ length: copy.inputsLength }, (_, i) => copy.getInput(i)).filter((x) => x.finalScriptWitness?.length).length;
  expect(finals).toBe(copy.inputsLength - 1);
  watch.quiet = watch.requests.length;
  await sign(rs);
  await expect(status(rs)).toContainText(POSTED, { timeout: 60_000 });
  await watchUntil(page, () => expect(status(rs)).toContainText(SEEN, { timeout: 3_000 }));
  chain.mine();
  await watchUntil(page, () => expect(rs.getByTestId("pj-receive-received-payjoin")).toContainText("Received with Payjoin.", { timeout: 3_000 }));
  expect(chain.broadcasts).toHaveLength(0);
});
