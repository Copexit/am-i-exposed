// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o: { defaultValue?: string } = {}) => o.defaultValue ?? k, i18n: { language: "en" } }),
}));

import { CacheSettingsPanel } from "../CacheSettingsPanel";
import { bookmarkStore } from "@/hooks/useBookmarks";
import { enableLock, lockNow, unlock, vaultStore } from "@/hooks/walletVault";
import { clearSavedWallets, saveSnapshot, walletKey, SNAPSHOT_VERSION } from "@/lib/wallet/saved-wallets";
import { ZPUB, parsed } from "@/lib/wallet/__tests__/fake-chain";

const PW = "correct horse";
const BASE = "https://mempool.space/api";
const KEY = walletKey(parsed, BASE);

beforeEach(async () => { localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow(); await clearSavedWallets(); });
afterEach(() => { cleanup(); lockNow(); });

describe("CacheSettingsPanel saved wallets with the wallet lock", () => {
  it("locked: no script type, network or name; unlocked: the vault entry's", async () => {
    const now = Date.now();
    await saveSnapshot(KEY, ZPUB, BASE, {
      v: SNAPSHOT_VERSION, scannedAt: now, fullScanAt: now, gapLimit: 20, tipHeight: 1, scriptType: "p2wpkh",
      lastUsed: { 0: -1, 1: -1 }, infos: [], traces: [], labels: [],
    });
    bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "B", score: 70, savedAt: 1, label: "Cold storage", scriptType: "p2wpkh", network: "mainnet", snapshotKey: KEY }]);
    expect(await enableLock(PW)).toBe(true);
    lockNow();
    render(<CacheSettingsPanel />);
    const list = await screen.findByTestId("saved-wallets");
    expect(list.textContent).toContain(KEY.slice(0, 8));
    for (const s of ["Cold storage", "p2wpkh", "mainnet"]) expect(list.innerHTML).not.toContain(s);
    await act(async () => { await unlock(PW); });
    expect(list.textContent).toContain("Cold storage");
    expect(list.textContent).toContain("p2wpkh · mainnet");
  }, 30_000);
});
