// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { HDKey } from "@scure/bip32";
import { walletId, walletKey } from "@/lib/wallet/psbt-builder";
import type { MigrationCoin } from "@/lib/wallet/migration/plan";
import { DEST_TPUB, plan } from "@/lib/wallet/migration/__tests__/fixtures";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
const net = vi.hoisted(() => ({ network: "signet", config: { mempoolBaseUrl: "https://mempool.space/signet/api" } }));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ ...net, apiReady: true }) }));
vi.mock("@/lib/api/client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api/client")>()),
  createApiClient: () => ({ getRecommendedFees: async () => ({ fastestFee: 5, halfHourFee: 4, hourFee: 3 }) }),
}));
vi.mock("@/hooks/useWalletAnalysis", () => ({ fetchTipHeight: async () => 250_000 }));
vi.mock("@/hooks/useBookmarks", () => ({ useBookmarks: () => ({ bookmarks: [] }) }));

import { MigrateDialog } from "../MigrateDialog";
import { loadMigration, saveMigration, MIGRATION_KEY } from "@/lib/wallet/migration/store";

afterEach(() => { cleanup(); localStorage.clear(); net.network = "signet"; net.config.mempoolBaseUrl = "https://mempool.space/signet/api"; vi.restoreAllMocks(); });

const pub = (seed: number, path: string, versions: { public: number; private: number }) => {
  const a = HDKey.fromMasterSeed(new Uint8Array(32).fill(seed)).derive(path);
  return new HDKey({ versions, publicKey: a.publicKey!, chainCode: a.chainCode!, depth: 3, index: a.index, parentFingerprint: a.parentFingerprint }).publicExtendedKey;
};
const T = { public: 0x043587cf, private: 0x04358394 };
const SOURCE = walletKey(pub(1, "m/84'/1'/0'", T), "p2wpkh");
const SOURCE_MAIN = walletKey(pub(1, "m/84'/0'/0'", { public: 0x0488b21e, private: 0x0488ade4 }), "p2wpkh");
const txid = (n: number) => n.toString(16).padStart(64, "0");
const coin = (n: number, confirmed = true): MigrationCoin => ({ txid: txid(n), vout: 0, value: 100_000, address: `tb1qcoin${n}`, chain: 0, index: n, confirmed });

function open(coins: MigrationCoin[] = [], key = SOURCE) {
  render(<MigrateDialog sourceKey={key} sourceQuery="q" coins={coins} onClose={() => {}} />);
}

describe("MigrateDialog", () => {
  it("a testnet destination on mainnet: the network error", () => {
    net.network = "mainnet";
    open([], SOURCE_MAIN);
    fireEvent.change(screen.getByTestId("migrate-dest"), { target: { value: DEST_TPUB } });
    expect(screen.getByTestId("migrate-dest-error").textContent).toMatch(/another network/);
    expect((screen.getByTestId("migrate-make") as HTMLButtonElement).disabled).toBe(true);
  });

  it("the wallet itself is refused as destination", () => {
    open();
    fireEvent.change(screen.getByTestId("migrate-dest"), { target: { value: `wpkh(${SOURCE.hdKey.publicExtendedKey}/<0;1>/*)` } });
    expect(screen.getByTestId("migrate-dest-error").textContent).toMatch(/being migrated/);
    // Same key under another address type, or bare: still this wallet
    for (const v of [`tr(${SOURCE.hdKey.publicExtendedKey}/<0;1>/*)`, SOURCE.hdKey.publicExtendedKey]) {
      fireEvent.change(screen.getByTestId("migrate-dest"), { target: { value: v } });
      expect(screen.getByTestId("migrate-dest-error").textContent).toMatch(/being migrated/);
    }
  });

  it("a bare tpub asks for its address type (the source's by default) and the plan keeps it", async () => {
    open([coin(1)]);
    fireEvent.change(screen.getByTestId("migrate-dest"), { target: { value: DEST_TPUB } });
    const type = screen.getByTestId("migrate-dest-type") as HTMLSelectElement;
    expect(type.value).toBe("p2wpkh");
    fireEvent.change(type, { target: { value: "p2tr" } });
    fireEvent.click(screen.getByTestId("migrate-make"));
    await screen.findByTestId("migrate-plan");
    expect(loadMigration(walletId(SOURCE))!.destScriptType).toBe("p2tr");
  });

  it("Make plan: confirmed coins become rows, an unconfirmed one is left out", async () => {
    open([coin(1), coin(2), coin(3), coin(4, false)]);
    fireEvent.change(screen.getByTestId("migrate-dest"), { target: { value: DEST_TPUB } });
    fireEvent.click(screen.getByTestId("migrate-window-7"));
    fireEvent.click(screen.getByTestId("migrate-make"));
    await screen.findByTestId("migrate-plan");
    expect(screen.getAllByTestId("migrate-row")).toHaveLength(3);
    expect(screen.getByTestId("migrate-skipped").textContent).toMatch(/not confirmed yet/);
    const saved = loadMigration(walletId(SOURCE))!;
    expect(saved).toMatchObject({ windowDays: 7, createdTip: 250_000, endHeight: 250_000 + 7 * 144, mode: "app", nextIndex: 0 });
    // Every row is inside the next wave (7 days): signing is offered
    expect(screen.getByTestId("migrate-sign-wave")).toBeTruthy();
  });

  it("a saved plan opens on its table", () => {
    saveMigration(plan([{ id: "a:0", coins: [coin(1)], height: 251_000, status: "planned" }], { sourceId: walletId(SOURCE) }));
    open();
    expect(screen.getAllByTestId("migrate-row")).toHaveLength(1);
    expect(screen.queryByTestId("migrate-dest")).toBeNull();
  });

  it("privacy gate: shown on a public backend, hidden on a local one", () => {
    open();
    expect(screen.getByTestId("migrate-gate")).toBeTruthy();
    cleanup();
    net.config.mempoolBaseUrl = "http://127.0.0.1:3006/api";
    open();
    expect(screen.queryByTestId("migrate-gate")).toBeNull();
  });

  it("End plan, once confirmed, deletes the stored plan", async () => {
    saveMigration(plan([{ id: "a:0", coins: [coin(1)], height: 251_000, status: "planned" }], { sourceId: walletId(SOURCE) }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    open();
    fireEvent.click(screen.getByTestId("migrate-end"));
    await waitFor(() => expect(localStorage.getItem(MIGRATION_KEY)).toBeNull());
    expect(confirm).toHaveBeenCalled();
    expect(await screen.findByTestId("migrate-dest")).toBeTruthy();
  });

  it("warns not to spend from the destination while the migration runs", () => {
    open();
    expect(screen.getByTestId("migrate-no-spend").textContent).toMatch(/Do not spend from the destination wallet/);
  });

  it("a plan of another network is read-only", () => {
    saveMigration(plan([{ id: "a:0", coins: [coin(1)], height: 251_000, status: "planned" }], { sourceId: walletId(SOURCE), network: "testnet4" }));
    open();
    expect(screen.getByTestId("migrate-other-network").textContent).toMatch(/testnet4/);
    expect(screen.queryByTestId("migrate-sign-wave")).toBeNull();
  });
});
