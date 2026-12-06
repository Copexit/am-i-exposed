// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const downloadJson = vi.fn<(name: string, json: string) => Promise<boolean>>();
vi.mock("@/lib/download", () => ({ downloadJson: (n: string, j: string) => downloadJson(n, j) }));
vi.mock("@/hooks/backup", () => ({ buildBackup: async () => ({ bookmarks: [{}, {}], graphs: [] }) }));
vi.mock("@/lib/crypto/envelope", () => ({ sealJson: async () => ({ sealed: true }) }));
vi.mock("@/lib/wallet/saved-wallets", () => ({ listSavedWallets: async () => [] }));

import { BackupExportDialog } from "../BackupExportDialog";

async function submit() {
  const onDone = vi.fn();
  render(<BackupExportDialog walletCount={0} onDone={onDone} onCancel={() => {}} />);
  fireEvent.change(screen.getByTestId("backup-password"), { target: { value: "correct horse battery" } });
  fireEvent.change(screen.getByTestId("backup-password-repeat"), { target: { value: "correct horse battery" } });
  fireEvent.click(screen.getByTestId("backup-export-submit"));
  await waitFor(() => expect(downloadJson).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
  return onDone;
}

describe("BackupExportDialog", () => {
  beforeEach(() => downloadJson.mockReset());

  it("reports success only after the file was saved", async () => {
    downloadJson.mockResolvedValue(true);
    const onDone = await submit();
    expect(onDone).toHaveBeenCalledWith({ bookmarks: 2, graphs: 0 });
  });

  it("says nothing was saved when the save dialog is cancelled", async () => {
    downloadJson.mockResolvedValue(false);
    const onDone = await submit();
    expect(onDone).not.toHaveBeenCalled();
    expect((screen.getByTestId("backup-export-submit") as HTMLButtonElement).disabled).toBe(false);
  });
});
