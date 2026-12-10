// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

/** Encrypted store (store.rs) stand-in and the Tauri plugins the watch uses. */
const db = new Map<string, Map<string, string>>();
const ns = (n: string) => db.get(n) ?? db.set(n, new Map()).get(n)!;
const invoke = vi.fn(async (cmd: string, a: { ns: string; entries?: [string, string | null][] } = { ns: "" }): Promise<unknown> => {
  if (cmd === "store_get_all") return [...ns(a.ns)];
  if (cmd === "store_write") {
    for (const [k, v] of a.entries ?? []) {
      if (v === null) ns(a.ns).delete(k);
      else ns(a.ns).set(k, v);
    }
    return null;
  }
  if (cmd === "launched_hidden") return true;
  throw new Error(`unexpected ${cmd}`);
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

let granted = false;
const sendNotification = vi.fn();
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => granted),
  requestPermission: vi.fn(async () => (granted ? "granted" : "denied")),
  sendNotification,
}));

const trayClose = vi.fn(async () => {});
const setText = vi.fn(async () => {});
const trayNew = vi.fn(async (_o: { menu: { items: { id?: string; text?: string }[] } }) => ({ close: trayClose }));
vi.mock("@tauri-apps/api/tray", () => ({ TrayIcon: { new: trayNew } }));
vi.mock("@tauri-apps/api/menu", () => ({
  MenuItem: { new: vi.fn(async (o: { text: string }) => ({ ...o, setText })) },
  Menu: { new: vi.fn(async (o: { items: unknown[] }) => o) },
}));
vi.mock("@tauri-apps/api/app", () => ({ defaultWindowIcon: vi.fn(async () => null), exit: vi.fn() }));

const unlisten = vi.fn();
const onCloseRequested = vi.fn(async () => unlisten);
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested, hide: vi.fn(), show: vi.fn(async () => {}), setFocus: vi.fn(async () => {}) }) }));

const autostart = { on: false };
vi.mock("@tauri-apps/plugin-autostart", () => ({
  enable: vi.fn(async () => { autostart.on = true; }),
  disable: vi.fn(async () => { autostart.on = false; }),
  isEnabled: vi.fn(async () => autostart.on),
}));

type Platform = typeof import("../../platform");
type Store = typeof import("../watch-store");
type Saved = typeof import("../saved-wallets");
let p: Platform;
let w: Store;
let saved: Saved;

const entry = (id: string) => ({ id, input: "xpub", scriptType: "p2wpkh" as const, network: "mainnet" as const, seen: [], checkedAt: 0, alerts: [] });

describe("wallet watch, native (Tauri mocked)", () => {
  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    p = await import("../../platform");
    w = await import("../watch-store");
    saved = await import("../saved-wallets");
  });

  beforeEach(() => {
    db.clear();
    w._resetWatchForTest();
    vi.clearAllMocks();
  });

  it("keeps entries in the encrypted store and drops them with their saved scan", async () => {
    await w.saveWatchEntry(entry("k1"));
    await w.saveWatchEntry(entry("k2"));
    expect([...ns("wallet-watch").keys()].sort()).toEqual(["k1", "k2"]);
    w._resetWatchForTest();
    expect((await w.loadWatch()).map((e) => e.id).sort()).toEqual(["k1", "k2"]);

    await saved.forgetWallet("k1").catch(() => {});
    await vi.waitFor(() => expect([...ns("wallet-watch").keys()]).toEqual(["k2"]));
    expect(w.watchedWallets().map((e) => e.id)).toEqual(["k2"]);
    await w.updateWatchEntry("gone", (e) => ({ ...e, checkedAt: 1 }));
    expect(ns("wallet-watch").has("gone")).toBe(false);
  });

  it("notifies only with permission, and only the text given", async () => {
    granted = false;
    expect(await p.requestNotificationPermission()).toBe(false);
    await p.notifyNative("Privacy alert", "A saved wallet spent CoinJoin change");
    expect(sendNotification).not.toHaveBeenCalled();
    granted = true;
    expect(await p.requestNotificationPermission()).toBe(true);
    await p.notifyNative("Privacy alert", "A saved wallet spent CoinJoin change");
    expect(sendNotification).toHaveBeenCalledWith({ title: "Privacy alert", body: "A saved wallet spent CoinJoin change" });
  });

  it("\"Payjoin: signature needed\": generic text only, and only with permission", async () => {
    granted = false;
    await p.notifySignatureNeeded();
    expect(sendNotification).not.toHaveBeenCalled();
    granted = true;
    await p.notifySignatureNeeded();
    expect(sendNotification).toHaveBeenCalledWith({
      title: "Payjoin: signature needed",
      body: "Open am-i.exposed to sign the payment arriving. The signature window is 15 minutes.",
    });
  });

  it("creates the tray once, updates its status, removes it", async () => {
    const spec = { status: "Watching 1 wallet", open: "Open", quit: "Quit", onOpen: () => {} };
    await p.setWatchTray(spec);
    await p.setWatchTray({ ...spec, status: "Watching 2 wallets" });
    expect(trayNew).toHaveBeenCalledTimes(1);
    expect(trayNew.mock.calls[0]![0].menu.items.map((i) => i.id ?? i.text)).toEqual(["watch-status", "watch-open", "watch-quit"]);
    expect(setText).toHaveBeenCalledWith("Watching 2 wallets");
    await p.setWatchTray(null);
    expect(trayClose).toHaveBeenCalledTimes(1);
  });

  it("hides on close only while the tray mode is on", async () => {
    await p.setCloseToTray(true);
    await p.setCloseToTray(true);
    expect(onCloseRequested).toHaveBeenCalledTimes(1);
    await p.setCloseToTray(false);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("toggles start at login, and starts hidden only with the tray setting", async () => {
    await p.setAutostart(true);
    expect(await p.isAutostartOn()).toBe(true);
    await p.setAutostart(false);
    expect(await p.isAutostartOn()).toBe(false);
    localStorage.setItem(p.WATCH_TRAY_KEY, "1");
    expect(await p.startsHidden()).toBe(true);
  });
});
