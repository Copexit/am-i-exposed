import { test, expect, type Locator, type Page } from "@playwright/test";
import * as btc from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { CUSTOM_BACKEND, mockTauri } from "./tauri-mock";
import { DESCRIPTOR, FP, mockWallet, signPsbt, XPUB, type WalletCoin } from "../helpers/test-wallet";
import { chainMock, type ChainMock } from "../helpers/payjoin-stack";
import { createFakeEngine } from "../../src/lib/payjoin/__tests__/fake-engine";
import { createFakeReceiveEngine } from "../../src/lib/payjoin/receive/__tests__/fake-receive-engine";
import type { CheckAnswers, OriginalInfo } from "../../src/lib/payjoin/receive/types";

/**
 * Payjoin receiving in the native build (out-native/): the payjoin_recv_* commands are
 * answered by a scripted fake receive engine (the Rust engine is covered by payjoin-send-rs's
 * cargo tests), payjoin_ohttp_keys (the relay bootstrap) in Node, relay requests go through
 * http_fetch, the sessions live in the app's store (tauri-mock's in-memory store_* commands)
 * and the signature comes from a fake USB device (tauri-mock `hw`). The fake sender pays from a
 * real, signed P2TR coin; the Payjoin it completes and the Original the app broadcasts reach
 * the session address's history through chainMock.
 */

const RAW = { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true } as const;
const S_KEY = new Uint8Array(32).fill(0x66);
const S_PUB = schnorr.getPublicKey(S_KEY);
const S_PAY = btc.p2tr(S_PUB);
const S_COIN = { txid: "88".repeat(32), vout: 0, value: 200_000 };
const PAY = 50_000;
const S_FEE = 500;
/** The receiver's share of the fee in the fake proposal (the ceiling here is 58 vB x 5 sat/vB) */
const R_FEE = 100;
const RELAY_HOSTS = ["pj.bobspacebkk.com", "pj.pow.plan-b.foundation", "payjoin.lab.vinteum.org"];
const KEYS_B64 = Buffer.from("e2e ohttp key config").toString("base64");
const DEVICE = { id: "hid:2c97:0001:e2e", kind: "ledger", model: "nanoSPlus", label: "Ledger Nano S Plus", needsUnlock: false };
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const fromB64 = (s: string) => btc.Transaction.fromPSBT(Buffer.from(s, "base64"), RAW);
const scriptOf = (address: string) => btc.OutScript.encode(btc.Address(btc.NETWORK).decode(address));

/** The sender's Original paying `address`: one P2TR coin, signed for real (the app verifies it), change back to the sender. */
function makeOriginal(address: string): OriginalInfo {
  const tx = new btc.Transaction(RAW);
  tx.addInput({ txid: S_COIN.txid, index: S_COIN.vout, sequence: 0xfffffffd, witnessUtxo: { script: S_PAY.script, amount: BigInt(S_COIN.value) }, tapInternalKey: S_PUB });
  tx.addOutput({ script: scriptOf(address), amount: BigInt(PAY) });
  tx.addOutput({ script: S_PAY.script, amount: BigInt(S_COIN.value - PAY - S_FEE) });
  tx.signIdx(S_KEY, 0);
  tx.finalizeIdx(0);
  return {
    originalPsbtB64: b64(tx.toPSBT(0)),
    fallbackTxHex: hex(tx.extract()),
    feeRateSatVb: S_FEE / tx.vsize,
    version: 2,
    inputs: [{ outpoint: `${S_COIN.txid}:${S_COIN.vout}`, scriptHex: hex(S_PAY.script), value: S_COIN.value, scriptType: "p2tr" }],
    outputs: [{ scriptHex: hex(scriptOf(address)), value: PAY }, { scriptHex: hex(S_PAY.script), value: S_COIN.value - PAY - S_FEE }],
    params: { minFeeRateSatVb: 1, maxAdditionalFeeSat: null, feeOutputIndex: null, outputSubstitution: false },
  };
}

/** The engine's to_sign: the Original's inputs (UTXO data only) plus the chosen coin, the session output raised by the coin minus R_FEE. */
function makeProposal(o: OriginalInfo, coin: { outpoint: string; value: number; scriptHex: string }, sessionHex: string): string {
  const orig = fromB64(o.originalPsbtB64);
  const p = new btc.Transaction({ version: orig.version, lockTime: orig.lockTime, ...RAW });
  for (let i = 0; i < orig.inputsLength; i++) {
    const inp = orig.getInput(i);
    p.addInput({ txid: inp.txid!, index: inp.index!, sequence: inp.sequence!, witnessUtxo: inp.witnessUtxo! });
  }
  const [txid, vout] = coin.outpoint.split(":");
  p.addInput({ txid: txid!, index: Number(vout), sequence: orig.getInput(0).sequence!, witnessUtxo: { script: Buffer.from(coin.scriptHex, "hex"), amount: BigInt(coin.value) } });
  for (let i = 0; i < orig.outputsLength; i++) {
    const out = orig.getOutput(i);
    const raise = hex(out.script!) === sessionHex ? BigInt(coin.value - R_FEE) : 0n;
    p.addOutput({ script: out.script!, amount: out.amount! + raise });
  }
  return b64(p.toPSBT(0));
}

/** What the sender broadcasts after the proposal: its own input signed next to the receiver's final one. */
function completePayjoin(finalizedB64: string): string {
  const t = fromB64(finalizedB64);
  t.updateInput(0, { witnessUtxo: { script: S_PAY.script, amount: BigInt(S_COIN.value) }, tapInternalKey: S_PUB }, true);
  t.signIdx(S_KEY, 0);
  t.finalizeIdx(0);
  return hex(t.extract());
}

/** The fake receive engine and its sender: polls answer "waiting" until `deliver`, then the Original once; a finalized proposal posts on the next request. */
function fakeReceiver() {
  let open!: () => void;
  const st = {
    gate: new Promise<void>((r) => { open = r; }),
    openGateway: () => open(),
    address: "", directory: "", keys: "", deliver: false, delivered: false, finalized: false, posted: false,
    original: null as OriginalInfo | null, toSign: "", payjoinHex: "", checks: [] as CheckAnswers[],
    requests: new Set<string>(), keyCalls: [] as [string, string][], n: 0,
  };
  const original = () => (st.original ??= makeOriginal(st.address));
  const engine = createFakeReceiveEngine({
    recvCreate: async (_id, a) => {
      Object.assign(st, { address: a.address, directory: a.directory, keys: a.ohttpKeysB64 });
      const pj = encodeURIComponent(`${a.directory.toUpperCase()}/E2ERECEIVEMAILBOX#EX1TEST`);
      return { events: ["created"], uri: `bitcoin:${a.address}?pj=${pj}`, expiresAt: Math.floor(Date.now() / 1000) + a.expirySecs, mailboxHash: "ab".repeat(32) };
    },
    recvNextRequest: async (id, relay) => {
      const bodyB64 = b64(Buffer.from(`ohttp receive request ${++st.n}`.padEnd(64, ".")));
      st.requests.add(bodyB64);
      return { reqId: `${id}-${st.n}`, url: `${relay}/`, bodyB64, contentType: "message/ohttp-req" };
    },
    recvProcessResponse: async () => {
      if (st.finalized && !st.posted) { st.posted = true; return { eventsAppended: ["posted"], outcome: "posted", relaySuspect: false, error: null }; }
      if (st.deliver && !st.delivered) { st.delivered = true; return { eventsAppended: ["original"], outcome: "original", relaySuspect: false, error: null }; }
      return { eventsAppended: [], outcome: "waiting", relaySuspect: false, error: null };
    },
    recvOriginal: async () => original(),
    recvCheck: async (_id, a) => {
      st.checks.push(a);
      const ok = a.broadcastOk && !a.owned.some(Boolean) && !a.seen.some(Boolean) && a.outputs.some(Boolean);
      return { eventsAppended: ["checked"], state: ok ? "wants-outputs" : "replyable-error", error: ok ? null : "refused" };
    },
    recvContribute: async (_id, cands) => {
      const coin = cands[0];
      if (!coin) throw new Error("no candidate");
      st.toSign = makeProposal(original(), coin, hex(scriptOf(st.address)));
      return { eventsAppended: ["contributed"], toSignB64: st.toSign, chosen: coin.outpoint, receiverFeeSat: R_FEE, senderFeeSat: 0 };
    },
    recvToSign: async () => st.toSign,
    recvFinalize: async (_id, signed) => {
      st.payjoinHex = completePayjoin(signed);
      st.finalized = true;
      return ["finalized"];
    },
    recvCancel: async () => ({ eventsAppended: ["cancelled"], fallbackTxHex: st.original?.fallbackTxHex ?? null }),
    recvClassify: async (_id, txHex) => (txHex === st.payjoinHex ? "payjoin" : "fallback"),
    recvClose: async () => ["closed"],
    recvResume: async () => ({ state: st.finalized ? "monitor" : st.delivered ? "sign" : "polling", fallbackTxHex: st.original?.fallbackTxHex ?? null }),
  });
  return { st, engine };
}

interface Native { chain: ChainMock; urls: string[]; relayHosts: string[]; hwCalls: string[]; pageRequests: string[] }

async function setup(page: Page, f: ReturnType<typeof fakeReceiver>): Promise<Native> {
  let chain: ChainMock | null = null;
  const urls: string[] = [];
  const relayHosts: string[] = [];
  const hwCalls: string[] = [];
  const pageRequests: string[] = [];
  page.on("request", (r) => pageRequests.push(r.url()));
  await page.addInitScript(() => {
    sessionStorage.setItem("xpub-privacy-ack", "1");
    localStorage.setItem("analysis-settings", JSON.stringify({ walletGapLimit: 2 }));
  });
  await mockTauri(page, {
    local: CUSTOM_BACKEND,
    // Only the engine version (stored with a new session) comes from the send engine
    payjoin: createFakeEngine(),
    payjoinReceive: f.engine,
    ohttpKeys: (relay, directory) => { f.st.keyCalls.push([relay, directory]); return KEYS_B64; },
    hw: (cmd, a) => {
      hwCalls.push(cmd);
      if (cmd === "hw_list") return [DEVICE];
      if (cmd === "hw_fingerprint") return FP;
      if (cmd === "hw_sign_psbt") return signPsbt(String(a.psbtBase64));
      throw "unsupported";
    },
    routes: async (p) => {
      const coins: WalletCoin[] = await mockWallet(p);
      chain = await chainMock(p, coins, {
        txid: S_COIN.txid, vout: S_COIN.vout,
        prevout: { scriptpubkey: hex(S_PAY.script), scriptpubkey_asm: "", scriptpubkey_type: "v1_p2tr", scriptpubkey_address: S_PAY.address!, value: S_COIN.value },
      }, { history: true });
      // The relay: held until the test opens the gateway (the QR waits for its first answer)
      await p.route((u) => RELAY_HOSTS.includes(u.hostname), async (r) => {
        relayHosts.push(new URL(r.request().url()).hostname);
        await f.st.gate;
        return r.fulfill({ status: 200, contentType: "message/ohttp-res", body: Buffer.from("ohttp response") });
      });
      // Every request the "Rust side" gets, for the leak checks (registered last, so it runs first)
      // OHTTP bodies are encrypted bytes, where /pj=/ can match by chance: only text bodies are kept
      await p.route(() => true, (r) => {
        const q = r.request();
        urls.push(`${q.url()} ${q.headers()["content-type"]?.startsWith("message/ohttp") ? "" : q.postData() ?? ""}`);
        return r.fallback();
      });
    },
  });
  return { get chain() { return chain!; }, urls, relayHosts, hwCalls, pageRequests };
}

const screen = (page: Page) => page.getByTestId("receive-screen");
const pill = (page: Page) => page.getByTestId("pj-pill");

async function loadWallet(page: Page) {
  await expect(page.getByText("Wallet Privacy Audit")).toBeVisible({ timeout: 20_000 });
}

/** Receive -> Payjoin switch -> consent -> signer: the session is created and connecting. Returns the address shown. */
async function startReceive(page: Page): Promise<string> {
  await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
  await loadWallet(page);
  await page.getByTestId("receive-open").click();
  const rs = screen(page);
  const address = (await rs.getByTestId("receive-address").textContent())!.trim();
  expect(address).toMatch(/^bc1p/);
  await rs.getByTestId("pj-receive-switch").click();
  await expect(rs.getByTestId("pj-receive-consent")).toBeVisible();
  await rs.getByTestId("pj-receive-accept").click();
  await rs.getByTestId("payjoin-signer").getByRole("button", { name: "Ledger", exact: true }).click();
  return address;
}

/** After a reload (which keeps no wallet key): the wallet's link opens it again and the pill opens the session's Receive screen. */
async function reopen(page: Page): Promise<Locator> {
  await page.reload();
  // The reloaded page has started (its notice) before the link opens: a hash change before then is not seen
  await expect(page.getByTestId("session-wallet-gone")).toBeVisible({ timeout: 15_000 });
  await page.goto(`/#xpub=${encodeURIComponent(DESCRIPTOR)}`);
  await loadWallet(page);
  await expect(pill(page)).toBeVisible({ timeout: 20_000 });
  await pill(page).click();
  await expect(screen(page)).toBeVisible();
  return screen(page);
}

/** Seconds left on the sign screen's countdown */
async function secondsLeft(rs: Locator): Promise<number> {
  const text = (await rs.getByTestId("sign-countdown").first().textContent()) ?? "";
  const m = /(\d+):(\d\d)/.exec(text);
  expect(m, text).not.toBeNull();
  return Number(m![1]) * 60 + Number(m![2]);
}

/**
 * The leak checks every test ends with. `quiet`: how many backend requests the session made
 * before a transaction paid its address (after that the wallet's own scan may read it).
 */
function noLeaks(n: Native, f: ReturnType<typeof fakeReceiver>, quiet = n.urls.length) {
  const all = [...n.urls, ...n.pageRequests];
  // No request carries the xpub or the payment request
  expect(all.filter((s) => s.includes(XPUB) || /pj=/i.test(s))).toEqual([]);
  // No request to the directory except through the relay; no repo key file (the relay bootstrap answered)
  expect(n.relayHosts.filter((h) => h === new URL(f.st.directory).hostname)).toEqual([]);
  expect(all.filter((s) => s.includes("raw.githubusercontent.com"))).toEqual([]);
  // Never a backend lookup of the sender's coin, the Original's or the Payjoin's txid
  const txids = [S_COIN.txid, f.st.original && btc.Transaction.fromRaw(Buffer.from(f.st.original.fallbackTxHex, "hex"), RAW).id, f.st.payjoinHex && btc.Transaction.fromRaw(Buffer.from(f.st.payjoinHex, "hex"), RAW).id]
    .filter((x): x is string => !!x);
  expect(n.urls.slice(0, quiet).filter((s) => txids.some((t) => s.split(" ")[0]!.includes(t)))).toEqual([]);
}

test.describe.configure({ timeout: 180_000 });

test("native receive: consent, QR only after the gateway answers, sign on USB, Payjoin received; reload resumes open, sign, posted and confirming", async ({ page }) => {
  const f = fakeReceiver();
  const n = await setup(page, f);
  const address = await startReceive(page);
  const rs = screen(page);

  // Connecting: the keys came from the relay bootstrap, through a relay the directory's operator does not run
  await expect(rs.getByTestId("pj-receive-connecting")).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => n.relayHosts.length, { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(rs.getByTestId("pj-receive-copy")).toHaveCount(0);
  // No QR at all while connecting: neither the Payjoin request's nor the plain address's
  await expect(rs.getByLabel("QR code of the payment request")).toHaveCount(0);
  expect(f.st.address).toBe(address);
  expect(f.st.keys).toBe(KEYS_B64);
  expect(f.st.keyCalls.length).toBeGreaterThan(0);
  for (const [relay, directory] of f.st.keyCalls) expect(new URL(relay).hostname).not.toBe(new URL(directory).hostname);

  // The gateway answers: the request shows
  f.st.openGateway();
  await expect(rs.getByTestId("pj-receive-copy")).toBeVisible({ timeout: 20_000 });
  await expect(rs).toContainText("Payjoin on. Valid until");
  await expect(rs.getByLabel("QR code of the payment request")).toHaveCount(1);

  // Reload while open: the pill brings the request back
  let again = await reopen(page);
  await expect(again.getByTestId("pj-receive-copy")).toBeVisible({ timeout: 20_000 });

  // The sender's Original: checked, a coin chosen, the sign screen with its countdown
  f.st.deliver = true;
  const mark = n.urls.length;
  // ponytail: temporary probe for the stall after a reopen (CI only shows it), removed with the fix
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") errors.push(m.text()); });
  await expect(again.getByTestId("pj-receive-sign")).toBeVisible({ timeout: 30_000 }).catch((e: unknown) => {
    console.log("PROBE st", JSON.stringify({ delivered: f.st.delivered, checks: f.st.checks.length, n: f.st.n, toSign: !!f.st.toSign }));
    console.log("PROBE urls", n.urls.slice(mark).map((u) => u.replace(/\/[0-9a-z]{30,}/gi, "/<id>")).join("\n"));
    console.log("PROBE errors", errors.join("\n"));
    throw e;
  });
  expect(f.st.checks[0]).toEqual({ broadcastOk: true, owned: [false], seen: [false], outputs: [true, false] });
  await expect(again.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 20_000 });
  const before = await secondsLeft(again);
  expect(before).toBeLessThanOrEqual(15 * 60);
  expect(before).toBeGreaterThan(13 * 60);

  // Reload in sign: the countdown resumes with the time left, not a new window
  again = await reopen(page);
  await expect(pill(page)).toHaveAccessibleName(/Signature needed/);
  await expect(again.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 30_000 });
  expect(await secondsLeft(again)).toBeLessThanOrEqual(before);

  // Signed on the USB device: handed to the sender
  await again.getByTestId("psbt-tab-usb").click();
  await expect(again.getByTestId("usb-fingerprint")).toHaveText(FP);
  await again.getByTestId("usb-sign").click();
  await expect(again.getByTestId("psbt-match")).toBeVisible();
  await again.getByTestId("psbt-continue").click();
  await expect(again.getByTestId("pj-receive-status")).toContainText("Sent to the sender. Waiting for the payment to appear.", { timeout: 30_000 });
  expect(n.hwCalls).toContain("hw_sign_psbt");
  expect(f.st.posted).toBe(true);

  // Reload in posted: still waiting
  again = await reopen(page);
  await expect(again.getByTestId("pj-receive-status")).toContainText("Sent to the sender. Waiting for the payment to appear.", { timeout: 20_000 });

  // The sender broadcasts the Payjoin; a reload checks the address at once: confirming
  const quiet = n.urls.length;
  n.chain.injectBroadcast(f.st.payjoinHex);
  again = await reopen(page);
  await expect(again.getByTestId("pj-receive-status")).toContainText("Payment seen. Waiting for 1 confirmation.", { timeout: 30_000 });

  // One confirmation: received with Payjoin, with the amounts read from the record
  n.chain.mine();
  again = await reopen(page);
  const done = again.getByTestId("pj-receive-received-payjoin");
  await expect(done).toContainText("Received with Payjoin.", { timeout: 30_000 });
  await expect(done.getByTestId("pj-receive-outcome-amounts")).toContainText("50,000");
  expect(n.chain.broadcasts).toHaveLength(0);
  noLeaks(n, f, quiet);
});

test("native receive: Receive without Payjoin on the sign screen broadcasts the sender's Original, then received without Payjoin", async ({ page }) => {
  const f = fakeReceiver();
  f.st.openGateway();
  const n = await setup(page, f);
  await startReceive(page);
  const rs = screen(page);
  await expect(rs.getByTestId("pj-receive-copy")).toBeVisible({ timeout: 20_000 });
  f.st.deliver = true;
  await expect(rs.getByTestId("pj-receive-amounts")).toBeVisible({ timeout: 30_000 });

  await rs.getByTestId("pj-receive-without").click();
  // The stored Original goes to the wallet's backend, nothing else
  await expect.poll(() => n.chain.broadcasts.length, { timeout: 30_000 }).toBe(1);
  expect(n.chain.broadcasts[0]).toBe(f.st.original!.fallbackTxHex);
  await expect(rs.getByTestId("pj-receive-status")).toContainText("Payment seen. Waiting for 1 confirmation.", { timeout: 30_000 });
  const quiet = n.urls.length;

  n.chain.mine();
  const again = await reopen(page);
  const done = again.getByTestId("pj-receive-received-plain");
  await expect(done).toContainText("Received without Payjoin.", { timeout: 30_000 });
  await expect(done.getByTestId("pj-receive-why")).toContainText("Payjoin was stopped, so the sender's normal payment was broadcast.");
  await expect(done.getByTestId("pj-receive-why")).toContainText("Your coin that would have joined is free again.");
  expect(f.st.finalized).toBe(false);
  noLeaks(n, f, quiet);
});

test("native receive: Stop while the request is open ends it, nothing is broadcast, a new request needs a new address", async ({ page }) => {
  const f = fakeReceiver();
  f.st.openGateway();
  const n = await setup(page, f);
  await startReceive(page);
  const rs = screen(page);
  await expect(rs.getByTestId("pj-receive-copy")).toBeVisible({ timeout: 20_000 });

  await rs.getByTestId("pj-receive-stop").click();
  await expect(rs.getByTestId("pj-receive-ended")).toContainText("Payjoin request ended.", { timeout: 20_000 });
  await expect(rs.getByTestId("pj-receive-copy")).toHaveCount(0);
  await expect(rs.getByTestId("pj-receive-new-address")).toBeVisible();
  await expect(rs.getByTestId("pj-receive-switch")).toBeDisabled();
  expect(n.chain.broadcasts).toHaveLength(0);
  noLeaks(n, f);
});
