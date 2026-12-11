import { test, expect, type Locator, type Page } from "@playwright/test";
import { createHash } from "crypto";
import * as btc from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { CUSTOM_BACKEND, mockTauri } from "./tauri-mock";
import { DESCRIPTOR, mockWallet, signPsbt, XPUB, type WalletCoin } from "../helpers/test-wallet";
import { chainMock, type ChainMock } from "../helpers/payjoin-stack";
import { createFakeEngine } from "../../src/lib/payjoin/__tests__/fake-engine";

/**
 * Payjoin sending in the native build (out-native/): the payjoin_* commands are answered
 * by the scripted fake engine of the unit tests (the Rust engine itself is covered by
 * payjoin-send-rs's cargo tests), relay requests go through http_fetch as body_b64, and
 * the sessions live in the app's store (tauri-mock's in-memory store_* commands).
 */

const RAW = { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true } as const;
const R_KEY = new Uint8Array(32).fill(0x44);
const R_PAY = btc.p2wpkh(secp256k1.getPublicKey(R_KEY, true));
const RECIPIENT = R_PAY.address!;
const R_COIN = { txid: "77".repeat(32), vout: 0, value: 50_000 };
const R_FEE = 500;
const URI = `bitcoin:${RECIPIENT}?pj=HTTPS://PAYJO.IN/E2EMAILBOX%23EX1TEST`;
const RELAYS = ["pj.bobspacebkk.com", "pj.pow.plan-b.foundation", "payjoin.lab.vinteum.org"];
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** The recipient's answer to an Original: its coin added (signed for real), the payment raised by it minus its fee. */
function proposalFor(originalB64: string): string {
  const o = btc.Transaction.fromPSBT(Buffer.from(originalB64, "base64"), RAW);
  const p = new btc.Transaction({ version: o.version, lockTime: o.lockTime, ...RAW });
  for (let i = 0; i < o.inputsLength; i++) {
    const inp = o.getInput(i);
    p.addInput({ txid: inp.txid!, index: inp.index!, sequence: inp.sequence!, witnessUtxo: inp.witnessUtxo! });
  }
  const r = p.addInput({ txid: R_COIN.txid, index: R_COIN.vout, sequence: o.getInput(0).sequence!, witnessUtxo: { script: R_PAY.script, amount: BigInt(R_COIN.value) } });
  for (let i = 0; i < o.outputsLength; i++) {
    const out = o.getOutput(i);
    const pays = Buffer.from(out.script!).equals(Buffer.from(R_PAY.script));
    p.addOutput({ script: out.script!, amount: pays ? out.amount! + BigInt(R_COIN.value - R_FEE) : out.amount! });
  }
  p.signIdx(R_KEY, r);
  p.finalizeIdx(r);
  return b64(p.toPSBT(0));
}

/** The fake engine's recipient: posted, then waiting until `answer`, then the proposal. */
function fakeRecipient() {
  const state = { answer: false, originals: new Map<string, string>(), requests: new Map<string, string>(), n: 0 };
  const engine = createFakeEngine({
    parseUri: async (uri) => ({
      address: RECIPIENT, amountSat: null, label: null, message: null,
      pj: { version: "v2", expiresAt: Math.floor(Date.now() / 1000) + 3600, mailboxIdHash: createHash("sha256").update(uri).digest("hex"), outputSubstitution: false },
    }),
    check: async () => {},
    start: async (id, psbt) => { state.originals.set(id, psbt); return ["start"]; },
    resume: async (_id, events) => (events.includes("posted") ? "polling" : "posting"),
    nextRequest: async (id, relay) => {
      const bodyB64 = b64(Buffer.from(`ohttp request ${++state.n}`.padEnd(64, ".")));
      state.requests.set(bodyB64, id);
      return { reqId: `${id}-${state.n}`, url: `${relay}/`, bodyB64, contentType: "message/ohttp-req" };
    },
    processResponse: async (id, reqId) => {
      const first = reqId.endsWith("-1") || !state.originals.has(`posted:${id}`);
      if (first) {
        state.originals.set(`posted:${id}`, "1");
        return { eventsAppended: ["posted"], outcome: "posted", proposalPsbtB64: null, error: null, relaySuspect: false };
      }
      if (!state.answer) return { eventsAppended: [], outcome: "waiting", proposalPsbtB64: null, error: null, relaySuspect: false };
      return { eventsAppended: ["proposal"], outcome: "proposal", proposalPsbtB64: proposalFor(state.originals.get(id)!), error: null, relaySuspect: false };
    },
  });
  return { state, engine };
}

interface Native { chain: ChainMock; relayBodies: string[]; bodies: string[] }

async function setup(page: Page, engine: ReturnType<typeof createFakeEngine>): Promise<Native> {
  let coins: WalletCoin[] = [];
  let chain: ChainMock | null = null;
  const relayBodies: string[] = [];
  const bodies: string[] = [];
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
  await mockTauri(page, {
    local: CUSTOM_BACKEND,
    payjoin: engine,
    routes: async (p) => {
      coins = await mockWallet(p);
      chain = await chainMock(p, coins, { txid: R_COIN.txid, vout: R_COIN.vout, prevout: { scriptpubkey: Buffer.from(R_PAY.script).toString("hex"), scriptpubkey_asm: "", scriptpubkey_type: "v0_p2wpkh", scriptpubkey_address: RECIPIENT, value: R_COIN.value } });
      await p.route((u) => RELAYS.includes(u.hostname), (r) => {
        relayBodies.push(r.request().postData() ?? "");
        return r.fulfill({ status: 200, contentType: "message/ohttp-res", body: Buffer.from("ohttp response") });
      });
      // Every request body the "Rust side" gets, for the leak check (registered last, so it runs first)
      await p.route(() => true, (r) => { bodies.push(`${r.request().url()} ${r.request().postData() ?? ""}`); return r.fallback(); });
    },
  });
  return { get chain() { return chain!; }, relayBodies, bodies };
}

const dialog = (page: Page) => page.getByTestId("payjoin-dialog");
const selector = (page: Page) => page.getByTestId("coin-selector");
const pill = (page: Page) => page.getByTestId("pj-pill").first();

async function signStep(d: Locator) {
  await d.getByTestId("psbt-tab-copy").click();
  const psbt = await d.getByLabel("PSBT (base64)").inputValue();
  await d.getByTestId("psbt-signed-input").fill(signPsbt(psbt));
  await d.getByTestId("psbt-check").click();
  await expect(d.getByTestId("psbt-match")).toBeVisible();
  await d.getByTestId("psbt-continue").click();
}

async function toWaiting(page: Page) {
  await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: /Coin Selection Advisor/ }).click();
  const to = selector(page).getByLabel("Recipient address (optional)");
  await to.fill(URI);
  await to.blur();
  await expect(to).toHaveValue(RECIPIENT);
  await page.getByTestId("payjoin-signer").getByRole("button", { name: "Sparrow or other software" }).click();
  await expect(page.getByTestId("payjoin-banner")).toBeVisible();
  await selector(page).getByLabel("Amount (sats)").fill("80000");
  await selector(page).getByRole("button", { name: "Suggest selection" }).click();
  await selector(page).getByTestId("plan-create-tx").first().click();
  const d = dialog(page);
  // The dialog animates in: wait for it before probing the optional checkboxes
  await expect(d.getByTestId("pj-build")).toBeVisible();
  await page.waitForTimeout(300);
  const confirm = d.getByTestId("pj-confirm-warnings");
  if (await confirm.isVisible()) await confirm.check();
  const experimental = d.getByTestId("pj-confirm-experimental");
  if (await experimental.isVisible()) await experimental.check();
  await d.getByTestId("pj-build").click();
  await expect(d.getByTestId("pj-sign1")).toBeVisible({ timeout: 20_000 });
  await signStep(d);
  await expect(d.getByTestId("pj-waiting")).toBeVisible({ timeout: 20_000 });
}

async function checkToBroadcast(page: Page, n: Native) {
  const d = dialog(page);
  await expect(d.getByTestId("pj-continue")).toBeEnabled({ timeout: 30_000 });
  await expect(d.getByTestId("payjoin-card")).toContainText("You paid");
  await d.getByTestId("pj-continue").click();
  await expect(d.getByTestId("pj-sign2")).toBeVisible();
  await signStep(d);
  await d.getByTestId("pj-broadcast").click();
  await expect(page.getByText("Signed, ready to broadcast")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("broadcast-open").click();
  await page.getByTestId("broadcast-confirm").click();
  await expect.poll(() => n.chain.broadcasts.length).toBe(1);
  const txid = btc.Transaction.fromRaw(Buffer.from(n.chain.broadcasts[0]!, "hex"), RAW).id;
  await expect(page).toHaveURL(new RegExp(`#tx=${txid}&pj=`), { timeout: 20_000 });
  await expect(page.getByTestId("payjoin-card")).toContainText("You paid", { timeout: 20_000 });
}

const storedLocks = (page: Page) => page.evaluate(() => Object.keys((JSON.parse(sessionStorage.getItem("__e2e_store") ?? "{}") as Record<string, Record<string, string>>)["payjoin-sessions"] ?? {}).filter((k) => k.startsWith("lock:")));

test.describe.configure({ timeout: 120_000 });

test("native: Payjoin through the engine commands, relay requests as body_b64 over http_fetch", async ({ page }) => {
  const { state, engine } = fakeRecipient();
  state.answer = true;
  const n = await setup(page, engine);
  await toWaiting(page);
  expect(await storedLocks(page)).toHaveLength(1);
  await checkToBroadcast(page, n);
  // Each relay request reached the "Rust side" byte for byte, as the engine made it
  expect(n.relayBodies.length).toBeGreaterThanOrEqual(2);
  for (const body of n.relayBodies) expect(state.requests.has(body)).toBe(true);
  expect(n.bodies.filter((s) => s.includes(XPUB) || /pj=/i.test(s))).toEqual([]);
});

test("native: reload while waiting, the pill resumes from the app's store", async ({ page }) => {
  const { state, engine } = fakeRecipient();
  const n = await setup(page, engine);
  await toWaiting(page);
  // The reload keeps no wallet key: the wallet's link opens it again
  await page.reload();
  await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
  expect(await storedLocks(page)).toHaveLength(1);
  await expect(pill(page)).toBeVisible({ timeout: 20_000 });
  await pill(page).click();
  await expect(dialog(page).getByTestId("pj-waiting")).toBeVisible();
  state.answer = true;
  await expect(dialog(page).getByTestId("pj-check")).toBeVisible({ timeout: 60_000 });
  await checkToBroadcast(page, n);
});
