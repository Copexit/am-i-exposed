import { test, expect } from "@playwright/test";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { mkdirSync, writeFileSync } from "fs";
import { fixtureRouter } from "../native/tauri-mock";

/**
 * Real-binary smoke: the debug app (TAURI_APP) under tauri-driver (WebDriver on
 * :4444, WebKitWebDriver on Linux, Xvfb in CI). Launch, first-run backend window,
 * a fixture mempool backend served here, one scan to a grade. Real Rust on the
 * way: ACL, http_fetch, the encrypted store, entity data, CSP.
 *
 * Plain W3C WebDriver over fetch, no client library.
 */
const APP = process.env.TAURI_APP;
const DRIVER = process.env.TAURI_DRIVER_URL ?? "http://127.0.0.1:4444";
const WHIRLPOOL_TX = "323df21f0b0756f98336437aa3d2fb87e02b59f1946b714a7b09df04d429dec2";
const LEGACY_TX = "0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4";
const PASSPHRASE = "smoke test passphrase";
// The W3C web element key
const elementId = (el: Record<string, string>): string => el["element-6066-11e4-a52e-4f735466cecf"]!;

test.skip(!APP, "TAURI_APP (path of the debug binary) not set");

async function wd<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${DRIVER}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as { value: T };
  if (!res.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json.value)}`);
  return json.value;
}

let server: Server;
let backend = "";
let session = "";

test.beforeAll(async () => {
  const dispatch = await fixtureRouter();
  server = createServer((req, res) => {
    void dispatch(`http://${req.headers.host}${req.url}`, req.method ?? "GET", null).then((out) => {
      if (out.kind !== "fulfill") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(out.res.status ?? 200, { ...(out.res.headers ?? {}), ...(out.res.contentType ? { "content-type": out.res.contentType } : {}) });
      res.end(out.res.body ?? "");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  backend = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

test.afterAll(async () => {
  if (session) await wd("DELETE", `/session/${session}`).catch(() => {});
  server?.close();
});

/** Displayed elements for a CSS selector or an XPath (starts with "/"). */
async function find(selector: string): Promise<string[]> {
  const using = selector.startsWith("/") ? "xpath" : "css selector";
  const found = await wd<Record<string, string>[]>("POST", `/session/${session}/elements`, { using, value: selector });
  const shown: string[] = [];
  for (const el of found) {
    const id = elementId(el);
    if (await wd<boolean>("GET", `/session/${session}/element/${id}/displayed`).catch(() => false)) shown.push(id);
  }
  return shown;
}

/** What the window shows (text, URL) plus a screenshot in test-results/, for a failure report. */
async function pageState(): Promise<string> {
  try {
    const png = await wd<string>("GET", `/session/${session}/screenshot`);
    mkdirSync("test-results", { recursive: true });
    writeFileSync("test-results/smoke-timeout.png", Buffer.from(png, "base64"));
  } catch {
    // A screenshot is a bonus
  }
  return wd<string>("POST", `/session/${session}/execute/sync`, {
    script: "return location.href + '\\n' + document.body.innerText.slice(0, 3000)",
    args: [],
  }).catch((e: unknown) => `(page unreadable: ${String(e)})`);
}

/** Every match, displayed or not (the lock screen fails WebKit's displayed check). */
async function findAll(selector: string): Promise<string[]> {
  const found = await wd<Record<string, string>[]>("POST", `/session/${session}/elements`, { using: "css selector", value: selector });
  return found.map(elementId);
}

/** The screen in front: lock (z 1000) first, then the backend window, then the Scan screen. */
const STATE_SCRIPT = `
  const shown = (el) => el && el.getClientRects().length > 0;
  if (shown(document.getElementById("app-lock-title"))) return "lock";
  if ([...document.querySelectorAll("h2")].some((h) => shown(h) && h.textContent.trim() === "Choose where blockchain data comes from")) return "backend";
  if (shown(document.querySelector("[data-testid='address-input']"))) return "scan";
  return null;
`;

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n--- page ---\n${await pageState()}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The first displayed match, waited for (sheets animate in); the error names the selector. */
const one = (selector: string, ms = 15_000) => waitFor(selector, async () => (await find(selector))[0], ms);

const click = (id: string) => wd("POST", `/session/${session}/element/${id}/click`, {});
const type = async (id: string, text: string) => {
  await wd("POST", `/session/${session}/element/${id}/clear`, {});
  await wd("POST", `/session/${session}/element/${id}/value`, { text });
};
const text = (id: string) => wd<string>("GET", `/session/${session}/element/${id}/text`);
const button = (label: string) => `//button[normalize-space()='${label}']`;

test("launch, first-run backend window, one scan", async () => {
  const s = await wd<{ sessionId: string }>("POST", "/session", {
    capabilities: { alwaysMatch: { browserName: "wry", "tauri:options": { application: APP } } },
  });
  session = s.sessionId;

  // Lock screen (no keychain on the runner: a passphrase protects the store), backend
  // window, then the Scan screen. Saving the backend reloads the app, so loop.
  let sawBackend = false;
  for (let step = 0; step < 6; step++) {
    const state = await waitFor("lock screen, backend window or Scan screen", async () => {
      // Read in the page: WebDriver's displayed check misses the fixed full-window lock screen in WebKit
      const seen = await wd<string | null>("POST", `/session/${session}/execute/sync`, { script: STATE_SCRIPT, args: [] });
      if (seen) return seen;
      // The store could not be opened at all: fail with what the app says
      const failed = await find("//h1[normalize-space()='Saved data cannot be opened']/..");
      if (failed[0]) throw new Error(`store: ${await text(failed[0])}`);
      return null;
    });
    console.log(`step ${step}: ${state}`);
    if (state === "scan") break;
    if (state === "lock") {
      for (const input of await findAll("[aria-labelledby='app-lock-title'] input[type='password']")) await type(input, PASSPHRASE);
      await click((await findAll("[aria-labelledby='app-lock-title'] button[type='submit']"))[0]!);
      // Argon2id in a debug build is slow: wait until the lock screen is gone
      await waitFor("the store to open", async () => (await wd<string | null>("POST", `/session/${session}/execute/sync`, { script: STATE_SCRIPT, args: [] })) !== "lock", 180_000);
      console.log(`step ${step}: passphrase set`);
      continue;
    }
    sawBackend = true;
    console.log(`step ${step}: backend window`);
    // Tor is preselected on first run: pick the own node
    await click(await one("//*[@role='radio'][contains(normalize-space(), 'My own node')]"));
    await type((await one("input[placeholder='http://umbrel.local:3006/api']")), backend);
    await click((await one(button("Test connection"))));
    // The first status line with text: the result (or the error, shown in the failure)
    const result = await waitFor("connection test", async () => {
      for (const id of await find("[role='status'], [role='alert']")) {
        const v = (await text(id)).trim();
        if (v) return v;
      }
      return null;
    });
    console.log(`step ${step}: test result: ${result}`);
    // Grouping follows the system locale (none on the CI runner)
    expect(result).toMatch(/block 880[,.\s\u00a0]?000/);
    await click((await one(button("Save and continue"))));
    await new Promise((r) => setTimeout(r, 1500));
  }
  expect(sawBackend).toBe(true);

  await type((await one("[data-testid='address-input']")), LEGACY_TX);
  await click((await one("[data-testid='scan-button']")));
  const score = await waitFor("score", async () => (await find("[data-testid='score-display'][data-grade]"))[0], 90_000);
  const grade = await wd<string>("GET", `/session/${session}/element/${score}/attribute/data-grade`);
  console.log(`grade ${grade}`);
  expect(grade).toMatch(/^[A-F][+]?$/);

  // Native Boltzmann (the Rust command, through the real IPC and capability): a 5x5
  // Whirlpool CoinJoin auto-computes its Link Probability Matrix
  await wd("POST", `/session/${session}/execute/sync`, { script: `location.hash = "#tx=${WHIRLPOOL_TX}"`, args: [] });
  const entropy = await waitFor("the Link Probability Matrix", () =>
    wd<string | null>("POST", `/session/${session}/execute/sync`, {
      script: `
        document.getElementById("analyst")?.scrollIntoView();
        const m = document.body.innerText.match(/[0-9.]+ bits entropy/);
        return m ? m[0] : null;
      `,
      args: [],
    }), 90_000);
  console.log(`boltzmann: ${entropy}`);
  expect(entropy).toMatch(/bits entropy/);
});

const ONION_TIP = "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api/blocks/tip/height";

test("built-in Tor connects and reaches the mempool.space onion", async () => {
  test.skip(!session, "needs the app session of the first test");
  const invoke = (cmd: string, args: unknown = {}) =>
    wd<unknown>("POST", `/session/${session}/execute/async`, {
      script: `const done = arguments[arguments.length - 1];
        window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})
          .then((v) => done({ ok: v instanceof ArrayBuffer ? Array.from(new Uint8Array(v)) : v ?? null }), (e) => done({ err: String(e) }));`,
      args: [],
    });
  console.log(`tor_start: ${JSON.stringify(await invoke("tor_start"))}`);
  let last = "";
  await waitFor("Tor to connect", async () => {
    const { ok } = (await invoke("tor_status")) as { ok?: { ready: boolean; progress: number; error: string | null } };
    last = JSON.stringify(ok);
    if (ok?.error) throw new Error(ok.error);
    return ok?.ready;
  }, 180_000).catch((e: unknown) => {
    throw new Error(`${String(e)}; last status ${last}`);
  });
  console.log(`tor ready: ${last}`);

  const out = (await invoke("http_fetch", {
    req: { id: 1, url: ONION_TIP, method: "GET", headers: [], body: null, proxy: "builtin-tor" },
  })) as { ok?: number[]; err?: string };
  expect(out.err, "http_fetch over Tor").toBeUndefined();
  // [u32 BE meta length][meta JSON [status, url, headers]][body]
  const bytes = Uint8Array.from(out.ok ?? []);
  const metaLen = new DataView(bytes.buffer).getUint32(0);
  const [status] = JSON.parse(new TextDecoder().decode(bytes.slice(4, 4 + metaLen))) as [number];
  const height = new TextDecoder().decode(bytes.slice(4 + metaLen));
  console.log(`onion tip: ${status} ${height}`);
  expect(status).toBe(200);
  expect(Number(height)).toBeGreaterThan(900_000);
});
