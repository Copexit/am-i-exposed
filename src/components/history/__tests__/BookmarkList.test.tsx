// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string, o: { defaultValue?: string } = {}) => o.defaultValue ?? k }) }));

import { BookmarkList } from "../BookmarkList";
import { bookmarkStore, type Bookmark } from "@/hooks/useBookmarks";
import { enableLock, lockNow, unlock, vaultStore } from "@/hooks/walletVault";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";

const PW = "correct horse";

beforeEach(() => { localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow(); });
afterEach(() => { cleanup(); lockNow(); });

describe("BookmarkList with the wallet lock", () => {
  it("locked shows Locked wallet and no type line; unlock shows the name without a reload", async () => {
    bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "B", score: 70, savedAt: 1, label: "Cold storage", scriptType: "p2wpkh", network: "mainnet" }]);
    expect(await enableLock(PW)).toBe(true);
    lockNow();
    const list: Bookmark[] = bookmarkStore.getSnapshot();
    render(<BookmarkList bookmarks={list} onSelect={() => {}} onRemoveBookmark={() => {}} />);
    const item = screen.getByTestId("wallet-bookmark-item");
    expect(item.textContent).toContain("Locked wallet");
    for (const s of ["Cold storage", "p2wpkh", "mainnet", " · "]) expect(item.innerHTML).not.toContain(s);
    // The icon is hidden: the text already says it
    expect(item.querySelector('svg[aria-label="Locked wallet"]')).toBeNull();
    await act(async () => { await unlock(PW); });
    expect(item.textContent).toContain("Cold storage");
    expect(item.textContent).toContain("p2wpkh · mainnet");
  }, 30_000);
});
