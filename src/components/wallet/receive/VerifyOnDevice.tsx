"use client";

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { HwError, hwDisplayAddress, hwList, onPairingCode } from "@/lib/hw";
import { hwErrorText } from "@/components/wallet/sign/UsbPanel";

/** Bech32 is case-insensitive (a device may answer in upper case); base58 is not */
const sameAddress = (a: string, b: string) => a === b || (/^(bc|tb|bcrt)1/i.test(a) && a.toLowerCase() === b.toLowerCase());

type Outcome = { kind: "match" } | { kind: "mismatch"; got: string } | { kind: "cancelled" } | { kind: "error"; text: string };

/**
 * Desktop app: the one connected USB hardware wallet shows the receive address at
 * account path + /0/index on its own screen; the address it derived is compared with the shown one.
 */
export function VerifyOnDevice({ address, addressIndex, accountPath, fingerprint, scriptType, network }: {
  address: string;
  addressIndex: number;
  /** "m/84'/0'/0'" */
  accountPath: string;
  /** The wallet's master fingerprint: a device holding another wallet refuses */
  fingerprint: string;
  scriptType: ScriptType;
  network: BitcoinNetwork;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  /** BitBox02 pairing code of the current request */
  const [pairing, setPairing] = useState<string | null>(null);

  useEffect(() => {
    let off: (() => void) | null = null, live = true;
    void onPairingCode(setPairing).then(f => { if (live) off = f; else f(); });
    return () => { live = false; off?.(); };
  }, []);

  async function verify() {
    setBusy(true); setOutcome(null); setPairing(null);
    try {
      const list = await hwList();
      const only = list.length === 1 ? list[0] : undefined;
      if (!only) {
        setOutcome({ kind: "error", text: list.length === 0
          ? t("wallet.psbt.usb.none", { defaultValue: "No hardware wallet found." })
          : t("wallet.psbt.usb.onlyOne", { defaultValue: "Several devices are connected. Leave only the one that signs for this wallet." }) });
        return;
      }
      // As Read from device: testnet and signet addresses are the same tb1 ones as testnet4's
      const net = network === "mainnet" ? "mainnet" : "testnet4";
      const got = await hwDisplayAddress(only.id, `${accountPath}/0/${addressIndex}`, scriptType, net, fingerprint);
      setOutcome(sameAddress(got.trim(), address) ? { kind: "match" } : { kind: "mismatch", got: got.trim() });
    } catch (e) {
      const code = e instanceof HwError ? e.code : "transport";
      setOutcome(code === "rejected" ? { kind: "cancelled" }
        : { kind: "error", text: code === "mismatch" ? t("wallet.psbt.usb.otherWallet", { defaultValue: "This device holds a different wallet." }) : hwErrorText(code, t) });
    } finally { setBusy(false); }
  }

  return (
    <div className="space-y-2 text-center" data-testid="receive-verify">
      <button type="button" data-testid="receive-verify-button" onClick={() => void verify()} disabled={busy}
        className="inline-flex items-center gap-2 min-h-[44px] px-4 rounded-lg border border-card-border text-[13px] text-foreground hover:border-bitcoin/50 hover:text-bitcoin transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default">
        {busy ? t("wallet.psbt.usb.confirm", { defaultValue: "Confirm on your device..." }) : t("wallet.receive.verify.button", { defaultValue: "Verify on device" })}
      </button>
      {busy && pairing && (
        <p role="status" className="text-[13px] text-foreground">
          {t("wallet.psbt.usb.pairing", { code: pairing, defaultValue: "Pairing code {{code}}: check that the device shows the same code, then confirm on it." })}
        </p>
      )}
      {busy && <p role="status" className="text-[13px] text-muted">{t("wallet.receive.verify.busy", { defaultValue: "Compare the address on the device screen with the one above, then confirm on the device." })}</p>}
      {outcome?.kind === "match" && <p role="status" data-testid="receive-verify-match" className="text-[13px] text-severity-good">{t("wallet.receive.verify.match", { defaultValue: "The device shows the same address." })}</p>}
      {outcome?.kind === "mismatch" && (
        <p role="alert" data-testid="receive-verify-mismatch" className="text-[13px] text-severity-critical break-all">
          {t("wallet.receive.verify.mismatch", { got: outcome.got, defaultValue: "The device shows a different address ({{got}}). Do not use the address on this screen." })}
        </p>
      )}
      {outcome?.kind === "cancelled" && <p role="status" data-testid="receive-verify-cancelled" className="text-[13px] text-muted">{t("wallet.receive.verify.cancelled", { defaultValue: "Cancelled on the device." })}</p>}
      {outcome?.kind === "error" && <p role="alert" data-testid="receive-verify-error" className="text-[13px] text-severity-critical">{outcome.text}</p>}
    </div>
  );
}
