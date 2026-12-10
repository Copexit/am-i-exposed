// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { HDKey } from "@scure/bip32";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k, i18n: { language: "en" } }),
}));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "signet" }) }));
vi.mock("../WalletWorkspace", () => ({ WalletWorkspace: () => null }));
vi.mock("@/components/wallet/SavedScanBar", () => ({ SavedScanBar: () => null }));
vi.mock("@/components/wallet/WalletBookmarkButton", () => ({ WalletBookmarkButton: () => null }));
vi.mock("@/components/wallet/CoinOrigins", () => ({ CoinOrigins: () => null }));
vi.mock("@/components/services/ServiceCheck", () => ({ ServiceCheck: () => null }));

import { WalletResults } from "../WalletResults";

describe("WalletResults audit scope", () => {
  it("shows the active network, not the key version prefix", () => {
    const descriptor = { xpub: "tpubX", scriptType: "p2wpkh", network: "testnet", accountPath: "m/84'/1'/0'", receiveAddresses: [], changeAddresses: [] };
    const base: Record<string, unknown> = { grade: "A", findings: [] };
    // Any other numeric stat reads as 0.
    const result = new Proxy(base, { get: (o, k) => (k in o ? o[k as string] : 0) });
    render(
      <WalletResults
        {...({ descriptor, result, addressInfos: [], utxoTraces: [], onBack: () => {}, onScan: () => {}, durationMs: 1, labelRecords: [], onLabelsChange: () => {}, query: "tpubX" } as unknown as React.ComponentProps<typeof WalletResults>)}
      />,
    );
    const row = screen.getByText("Network").parentElement;
    expect(row?.textContent).toContain("Signet");
    expect(row?.textContent).not.toContain("testnet");
  });

  it("Receive opens the Receive screen; a label typed there is saved as the address's label", async () => {
    const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
    const tpub = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
    const descriptor = { xpub: tpub, scriptType: "p2wpkh", network: "testnet", receiveAddresses: [], changeAddresses: [] };
    const result = new Proxy({ grade: "A", findings: [] } as Record<string, unknown>, { get: (o, k) => (k in o ? o[k as string] : 0) });
    const onLabelsChange = vi.fn();
    render(
      <WalletResults
        {...({ descriptor, result, addressInfos: [], utxoTraces: [], onBack: () => {}, onScan: () => {}, durationMs: 1, labelRecords: [{ type: "tx", ref: "a".repeat(64), label: "kept" }], onLabelsChange, query: tpub } as unknown as React.ComponentProps<typeof WalletResults>)}
      />,
    );
    fireEvent.click(screen.getByTestId("receive-open"));
    const address = (await screen.findByTestId("receive-address")).textContent;
    fireEvent.change(screen.getByTestId("receive-label"), { target: { value: "Rent" } });
    fireEvent.blur(screen.getByTestId("receive-label"));
    expect(onLabelsChange).toHaveBeenCalledWith([{ type: "tx", ref: "a".repeat(64), label: "kept" }, { type: "addr", ref: address, label: "Rent" }]);
  });

  it("no Receive for an input that is not a single-sig key", () => {
    const descriptor = { xpub: "tpubX", scriptType: "p2wpkh", network: "testnet", receiveAddresses: [], changeAddresses: [] };
    const result = new Proxy({ grade: "A", findings: [] } as Record<string, unknown>, { get: (o, k) => (k in o ? o[k as string] : 0) });
    render(
      <WalletResults
        {...({ descriptor, result, addressInfos: [], utxoTraces: [], onBack: () => {}, onScan: () => {}, durationMs: 1, labelRecords: [], onLabelsChange: () => {}, query: "tpubX" } as unknown as React.ComponentProps<typeof WalletResults>)}
      />,
    );
    expect(screen.queryByTestId("receive-open")).toBeNull();
  });
});
