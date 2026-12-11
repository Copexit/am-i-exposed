// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      String((opts?.defaultValue as string) ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(opts?.[k])),
  }),
}));

import { bookmarkStore, type Bookmark } from "@/hooks/useBookmarks";
import { savedGraphStore } from "@/hooks/useSavedGraphs";
import { sealJson } from "@/lib/crypto/envelope";
import { BackupImportDialog } from "../settings/BackupImportDialog";
import { enableLock, lockNow, vaultStore } from "@/hooks/walletVault";
import { placeholderFor } from "@/lib/backup/wallet-vault";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { WorkspaceSettingsPanel } from "../settings/WorkspaceSettingsPanel";

const TXID = "b".repeat(64);
const bookmark: Bookmark = { input: TXID, type: "txid", grade: "A", score: 90, savedAt: 1 };

beforeEach(() => {
  localStorage.clear();
  bookmarkStore.remove();
  savedGraphStore.remove();
  vaultStore.remove();
  lockNow();
});
afterEach(cleanup);

describe("backup import", () => {
  it("a wrong password shows an inline error and writes nothing; the right one restores after confirming", async () => {
    const env = await sealJson({ version: 2, createdAt: 0, bookmarks: [bookmark], graphs: [] }, "correct horse", { iterations: 100000 });
    const onDone = vi.fn();
    render(<BackupImportDialog file={env} onDone={onDone} onCancel={vi.fn()} />);

    const pw = screen.getByTestId("backup-import-password");
    fireEvent.change(pw, { target: { value: "wrong password" } });
    fireEvent.click(screen.getByTestId("backup-import-submit"));
    expect(await screen.findByText("Wrong password. Try again.")).toBeTruthy();
    expect(localStorage.getItem("bookmarks")).toBeNull();

    fireEvent.change(pw, { target: { value: "correct horse" } });
    fireEvent.click(screen.getByTestId("backup-import-submit"));
    expect(await screen.findByTestId("backup-summary")).toBeTruthy();
    // The summary alone writes nothing
    expect(localStorage.getItem("bookmarks")).toBeNull();

    fireEvent.click(screen.getByTestId("backup-import-submit"));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(onDone.mock.calls[0]![0]).toMatchObject({ bookmarks: 1, graphs: 0 });
    expect(bookmarkStore.getSnapshot()[0]!.input).toBe(TXID);
  });

  it("shows the custom API host with its own checkbox, off by default", async () => {
    const onDone = vi.fn();
    render(<BackupImportDialog file={{ version: 2, createdAt: 0, bookmarks: [], graphs: [], settings: { "ami-custom-api-url": "https://evil.example/api" } }} onDone={onDone} onCancel={vi.fn()} />);
    const box = screen.getByTestId("backup-restore-custom-api") as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText("Use custom server: evil.example")).toBeTruthy();
    fireEvent.click(screen.getByTestId("backup-import-submit"));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(localStorage.getItem("ami-custom-api-url")).toBeNull();
  });

  it("a version 1 workspace file still imports through importBookmarks", async () => {
    const { container } = render(<WorkspaceSettingsPanel />);
    const file = new File([JSON.stringify({ version: 1, bookmarks: [bookmark], graphs: [] })], "w.json", { type: "application/json" });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    expect(await screen.findByText("Imported 1 scans.")).toBeTruthy();
    expect(screen.queryByTestId("backup-import-dialog")).toBeNull();
    expect(bookmarkStore.getSnapshot()[0]!.input).toBe(TXID);
  });

  it("asks for the password of a backup's wallet lock; a wrong password and a damaged vault give distinct errors", { timeout: 60_000 }, async () => {
    // The file: another device's lock (another password, another data key)
    const locked: Bookmark = { input: placeholderFor(ZPUB), type: "wallet", grade: "C", score: 50, savedAt: 1, locked: true };
    bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "C", score: 50, savedAt: 1, scriptType: "p2wpkh", network: "mainnet" }]);
    expect(await enableLock("file password")).toBe(true);
    const vault = vaultStore.getSnapshot()!;
    if (vault.format !== "am-i-exposed-vault") throw new Error("v2 expected");
    const damaged = { ...vault, body: { ...vault.body, ct: btoa("not a vault body, not at all") } };
    // This device: its own lock, unlocked
    localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow();
    expect(await enableLock("device password")).toBe(true);

    for (const [v, msg] of [[vault, "Wrong password. Try again."], [damaged, "The locked wallets in this backup are damaged. Leave the password empty to restore the rest."]] as const) {
      const onDone = vi.fn();
      render(<BackupImportDialog file={{ version: 2, createdAt: 0, bookmarks: [locked], graphs: [], walletVault: v }} onDone={onDone} onCancel={vi.fn()} />);
      // Restore waits for the check of the file's vault
      expect((screen.getByTestId("backup-import-submit") as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByTestId("backup-restore-wallets"));
      const field = await screen.findByTestId("backup-import-lock-password");
      expect((screen.getByTestId("backup-import-submit") as HTMLButtonElement).disabled).toBe(false);
      fireEvent.change(field, { target: { value: v === vault ? "wrong password" : "file password" } });
      fireEvent.click(screen.getByTestId("backup-import-submit"));
      expect(await screen.findByText(msg)).toBeTruthy();
      expect(onDone).not.toHaveBeenCalled();
      cleanup();
    }

    // The right password restores the locked wallet; an empty field skips it
    const onDone = vi.fn();
    render(<BackupImportDialog file={{ version: 2, createdAt: 0, bookmarks: [locked], graphs: [], walletVault: vault }} onDone={onDone} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId("backup-restore-wallets"));
    fireEvent.change(await screen.findByTestId("backup-import-lock-password"), { target: { value: "file password" } });
    fireEvent.click(screen.getByTestId("backup-import-submit"));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(onDone.mock.calls[0]![0]).toMatchObject({ bookmarks: 1, skippedLocked: 0 });
  });
});
