// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { HDKey } from "@scure/bip32";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k, i18n: { language: "en" } }),
}));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "signet" }) }));
vi.mock("../WalletWorkspace", () => ({ WalletWorkspace: () => null }));
// The bar itself is tested in WalletBar.test.tsx: here only its Receive action
vi.mock("@/components/wallet/WalletBar", () => ({
  WalletBar: ({ onReceive }: { onReceive?: () => void }) => (onReceive ? <button type="button" data-testid="receive-open" onClick={onReceive}>Receive</button> : null),
}));
vi.mock("@/components/wallet/CoinOrigins", () => ({ CoinOrigins: () => null }));
vi.mock("@/components/services/ServiceCheck", () => ({ ServiceCheck: () => null }));
vi.mock("@/components/wallet/payjoin/receive/ReceivePayjoin", () => ({ ReceivePayjoin: () => <div data-testid="pj-switch-slot" /> }));
/** The sessions provider: its receives, and the wallets registered for receive refreshes */
const pjs = vi.hoisted(() => ({ receives: [] as unknown[], registered: [] as [string, (n: string) => Promise<unknown>][] }));
vi.mock("@/hooks/usePayjoinSessions", async (orig) => ({
  ...(await orig<typeof import("@/hooks/usePayjoinSessions")>()),
  usePayjoinSessions: () => ({ sessions: [], receives: pjs.receives }),
  registerReceiveWallet: (id: string, f: (n: string) => Promise<unknown>) => { pjs.registered.push([id, f]); return () => {}; },
}));

import { WalletResults } from "../WalletResults";
import { receiveOpenRequest } from "@/hooks/usePayjoinSessions";
import { walletId, walletKey, walletPayment } from "@/lib/wallet/psbt-builder";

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

  it("registers the wallet for its receive sessions' refreshes; a session of another network gets nothing", async () => {
    const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
    const tpub = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
    const descriptor = { xpub: tpub, scriptType: "p2wpkh", network: "testnet", receiveAddresses: [], changeAddresses: [] };
    const result = new Proxy({ grade: "A", findings: [] } as Record<string, unknown>, { get: (o, k) => (k in o ? o[k as string] : 0) });
    pjs.registered.length = 0;
    render(
      <WalletResults
        {...({ descriptor, result, addressInfos: [], utxoTraces: [], onBack: () => {}, onScan: () => {}, durationMs: 1, labelRecords: [], onLabelsChange: () => {}, query: tpub } as unknown as React.ComponentProps<typeof WalletResults>)}
      />,
    );
    expect(pjs.registered.map(([id]) => id)).toEqual([walletId(walletKey(tpub, "p2wpkh"))]);
    expect(await pjs.registered[0]![1]("mainnet")).toBeNull();
  });

  it("the pill's receiveOpenRequest for a session of this wallet opens its Receive screen with the session's address and amount", async () => {
    const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
    const tpub = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
    const key = walletKey(tpub, "p2wpkh");
    const address = walletPayment(key, 0, 9).pay.address!;
    pjs.receives = [
      { lock: { id: "other", walletId: "someone-else", network: "signet", address: walletPayment(key, 0, 8).pay.address! } },
      { lock: { id: "r9", walletId: walletId(key), network: "signet", address, amount: 120_000 } },
    ];
    const descriptor = { xpub: tpub, scriptType: "p2wpkh", network: "testnet", receiveAddresses: [], changeAddresses: [] };
    const result = new Proxy({ grade: "A", findings: [] } as Record<string, unknown>, { get: (o, k) => (k in o ? o[k as string] : 0) });
    // Another wallet's session is left for its own view
    receiveOpenRequest.set("other");
    render(
      <WalletResults
        {...({ descriptor, result, addressInfos: [], utxoTraces: [], onBack: () => {}, onScan: () => {}, durationMs: 1, labelRecords: [], onLabelsChange: () => {}, query: tpub } as unknown as React.ComponentProps<typeof WalletResults>)}
      />,
    );
    expect(screen.queryByTestId("receive-screen")).toBeNull();
    expect(receiveOpenRequest.get()).toBe("other");
    act(() => receiveOpenRequest.set("r9"));
    expect((await screen.findByTestId("receive-address")).textContent).toBe(address);
    expect((screen.getByTestId("receive-amount") as HTMLInputElement).value).toBe("120000");
    expect(receiveOpenRequest.get()).toBeNull();
    pjs.receives = [];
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

  it("the Payjoin switch only for the script types Payjoin receive supports: none for a legacy P2PKH wallet", async () => {
    const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/44'/1'/0'");
    const tpub = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
    const result = new Proxy({ grade: "A", findings: [] } as Record<string, unknown>, { get: (o, k) => (k in o ? o[k as string] : 0) });
    for (const [scriptType, shown] of [["p2wpkh", true], ["p2pkh", false]] as const) {
      const descriptor = { xpub: tpub, scriptType, network: "testnet", receiveAddresses: [], changeAddresses: [] };
      const { unmount } = render(
        <WalletResults
          {...({ descriptor, result, addressInfos: [], utxoTraces: [], onBack: () => {}, onScan: () => {}, durationMs: 1, labelRecords: [], onLabelsChange: () => {}, query: tpub } as unknown as React.ComponentProps<typeof WalletResults>)}
        />,
      );
      fireEvent.click(screen.getByTestId("receive-open"));
      await screen.findByTestId("receive-address");
      if (shown) expect(await screen.findByTestId("pj-switch-slot")).toBeTruthy();
      else expect(screen.queryByTestId("pj-switch-slot")).toBeNull();
      unmount();
    }
  });
});

