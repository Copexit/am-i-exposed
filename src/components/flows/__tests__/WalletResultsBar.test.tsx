// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import "fake-indexeddb/auto";
import React from "react";
import { render, screen, cleanup, act } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k, i18n: { language: "en" } }),
}));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "mainnet", isUmbrel: false, customApiUrl: null, torStatus: "clearnet" }) }));
vi.mock("@/components/settings/NetworkSettings", () => ({ NetworkSettings: () => null }));
vi.mock("../WalletWorkspace", () => ({ WalletWorkspace: () => null }));
vi.mock("@/components/wallet/CoinOrigins", () => ({ CoinOrigins: () => null }));
vi.mock("@/components/services/ServiceCheck", () => ({ ServiceCheck: () => null }));

import { bookmarkStore } from "@/hooks/useBookmarks";
import { enableLock, lockNow, unlock, vaultStore } from "@/hooks/walletVault";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { WalletResults } from "../WalletResults";

// PBKDF2 at 600k iterations for enable and unlock
vi.setConfig({ testTimeout: 30_000 });
const PW = "correct horse battery";

beforeAll(() => {
  window.matchMedia = ((q: string) => ({ matches: true, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} } as unknown as typeof ResizeObserver;
});
beforeEach(() => { localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow(); });
afterEach(cleanup);

describe("WalletResults wallet bar", () => {
  it("a locked bookmark shows no name and no script type while locked, its name once unlocked", async () => {
    bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "B", score: 70, savedAt: 1, scriptType: "p2wpkh", network: "mainnet", label: "Savings" }]);
    expect(await enableLock(PW)).toBe(true);
    lockNow();
    const descriptor = { xpub: ZPUB, scriptType: "p2wpkh", network: "mainnet", accountPath: "m/84'/0'/0'", receiveAddresses: [], changeAddresses: [] };
    const base: Record<string, unknown> = { grade: "B", score: 70, findings: [] };
    const result = new Proxy(base, { get: (o, k) => (k in o ? o[k as string] : 0) });
    render(
      <WalletResults
        {...({ descriptor, result, addressInfos: [], utxoTraces: null, onBack: () => {}, onScan: () => {}, durationMs: 1, labelRecords: [], onLabelsChange: () => {}, query: ZPUB } as unknown as React.ComponentProps<typeof WalletResults>)}
      />,
    );
    const bar = screen.getByTestId("wallet-bar");
    expect(screen.getByTestId("wallet-bar-locked")).toBeTruthy();
    expect(bar.textContent).not.toContain("Savings");
    expect(bar.textContent).not.toContain("p2wpkh");
    await act(() => unlock(PW));
    expect(screen.getByTestId("wallet-bar").textContent).toContain("Savings");
  });
});
