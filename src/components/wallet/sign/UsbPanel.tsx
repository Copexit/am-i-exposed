"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, Usb } from "lucide-react";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { HwError, hwFingerprint, hwList, hwSignPsbt, onPairingCode, psbtFingerprints, type HwCode, type HwDevice } from "@/lib/hw";
import { SIGNER_DEVICES, signerSupport } from "@/lib/payjoin/signer";
import { openExternal } from "@/lib/platform";
import { toBase64 } from "@/lib/wallet/psbt-builder";

type T = ReturnType<typeof useTranslation>["t"];

export const UDEV_URL = "https://github.com/bitcoin-core/HWI/tree/master/hwilib/udev";

export const HW_ERR_EN: Record<HwCode, string> = {
  "not-found": "The device is no longer connected. Plug it in and refresh.",
  locked: "The device is locked or not ready. Unlock it, open its Bitcoin app if it has one, then try again.",
  busy: "The device is busy with another request. Wait for it to finish or unplug and reconnect it, then try again.",
  rejected: "Signing was cancelled on the device, or the device found nothing of its own to sign.",
  unsupported: "This device cannot do this here.",
  transport: "The device could not be reached. Reconnect it and close other wallet apps that may hold it.",
  "wrong-network": "The device is set up for another network. Open the app or settings for this network on it.",
  "account-path": "This device cannot sign for this wallet's account path.",
  mismatch: "The connected device holds a different wallet than the one checked. Nothing was signed.",
  invalid: "The request was malformed and was not sent to the device.",
};

export const hwErrorText = (code: HwCode, t: T) => t(`wallet.psbt.usb.err.${code}`, { defaultValue: HW_ERR_EN[code] });

const codeOf = (e: unknown): HwCode => (e instanceof HwError ? e.code : "transport");
export const isLinux = () => typeof navigator !== "undefined" && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);

/** Device (USB) tab of SignStep: the signed PSBT goes to `onSigned`, which runs the same check as a pasted one. */
export function UsbPanel({ psbt, network, payjoin, onSending, onSigned }: {
  psbt: Uint8Array;
  network: BitcoinNetwork;
  /** A Payjoin: devices that cannot sign one are refused (wallet.payjoin.reason.signer) */
  payjoin?: boolean;
  onSending: () => void;
  onSigned: (payload: string) => void;
}) {
  const { t } = useTranslation();
  const expected = useMemo(() => psbtFingerprints(psbt), [psbt]);
  const [devices, setDevices] = useState<HwDevice[] | null>(null);
  const [id, setId] = useState<string | null>(null);
  const [fp, setFp] = useState<string | null>(null);
  const [busy, setBusy] = useState<"list" | "fp" | "sign" | null>("list");
  const [error, setError] = useState<HwCode | null>(null);
  /** BitBox02 pairing code of the current operation */
  const [pairing, setPairing] = useState<string | null>(null);

  useEffect(() => {
    let off: (() => void) | null = null, live = true;
    void onPairingCode(setPairing).then(f => { if (live) off = f; else f(); });
    return () => { live = false; off?.(); };
  }, []);

  const readFp = useCallback(async (dev: string) => {
    setId(dev); setFp(null); setError(null); setPairing(null); setBusy("fp");
    try { setFp(await hwFingerprint(dev, network)); } catch (e) { setError(codeOf(e)); } finally { setBusy(null); }
  }, [network]);

  const onList = useCallback((list: HwDevice[]) => {
    setDevices(list); setBusy(null);
    const first = list[0];
    // A BitBox02 pairs on every read: its fingerprint is read on Sign instead
    if (list.length === 1 && first?.kind === "bitbox02") { setId(first.id); setFp(null); }
    else if (list.length === 1 && first) void readFp(first.id); else setId(null);
  }, [readFp]);
  const onListError = useCallback((e: unknown) => { const code = codeOf(e);
    setError(code); setBusy(null);
    // Busy: the list shown is still right
    setDevices(d => (code === "busy" && d ? d : []));
  }, []);

  useEffect(() => { hwList().then(onList, onListError); }, [onList, onListError]);
  const refresh = () => { setBusy("list"); setError(null); setFp(null); hwList().then(onList, onListError); };

  const device = devices?.find(d => d.id === id) ?? null;
  const blocked = payjoin && device && signerSupport(SIGNER_DEVICES.find(s => s === device.kind) ?? "other") === "blocked";
  const mismatch = fp !== null && expected.length > 0 && !expected.includes(fp);

  async function sign() {
    if (!device) return;
    setBusy("sign"); setError(null); setPairing(null);
    try {
      let f = fp;
      if (!f) {
        f = await hwFingerprint(device.id, network);
        setFp(f);
        if (expected.length > 0 && !expected.includes(f)) return;
      }
      onSending();
      onSigned(await hwSignPsbt(device.id, toBase64(psbt), network, f));
    } catch (e) { setError(codeOf(e)); } finally { setBusy(null); }
  }

  return (
    <div className="w-full space-y-3 py-1" data-testid="usb-panel">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] text-muted">{t("wallet.psbt.usb.hint", { defaultValue: "Connect and unlock your device. A Ledger needs its Bitcoin app open." })}</p>
        <button type="button" data-testid="usb-refresh" onClick={refresh} disabled={busy !== null}
          className="inline-flex items-center gap-1.5 h-9 px-3 rounded-md border border-hairline-strong text-[13px] text-foreground hover:border-bitcoin/50 cursor-pointer disabled:opacity-50 disabled:cursor-default">
          <RefreshCw size={14} aria-hidden="true" className={busy === "list" ? "animate-spin" : ""} />
          {t("wallet.psbt.usb.refresh", { defaultValue: "Refresh" })}
        </button>
      </div>

      {devices && devices.length === 0 && (
        <div className="rounded-lg bg-surface-inset px-4 py-3 text-[13px] text-muted space-y-1" data-testid="usb-none">
          <p>{t("wallet.psbt.usb.none", { defaultValue: "No hardware wallet found." })}</p>
          {isLinux() && (
            <p data-testid="usb-udev">
              {t("wallet.psbt.usb.udev", { defaultValue: "Linux needs udev rules for hardware wallets." })}{" "}
              <button type="button" onClick={() => void openExternal(UDEV_URL)} className="text-bitcoin hover:underline cursor-pointer">
                {t("wallet.psbt.usb.udevLink", { defaultValue: "How to install them" })}
              </button>
            </p>
          )}
        </div>
      )}

      {devices && devices.length > 0 && (
        <ul className="space-y-1.5" aria-label={t("wallet.psbt.usb.devices", { defaultValue: "Connected devices" })}>
          {devices.map(d => (
            <li key={d.id}>
              <button type="button" data-testid="usb-device" aria-pressed={d.id === id} onClick={() => void readFp(d.id)} disabled={busy !== null}
                className={`w-full flex items-center gap-2 h-11 px-3 rounded-lg border text-left text-[13px] cursor-pointer disabled:cursor-default ${d.id === id ? "border-bitcoin/50 bg-bitcoin/5 text-foreground" : "border-card-border text-foreground hover:border-bitcoin/50"}`}>
                <Usb size={15} aria-hidden="true" className="shrink-0 text-muted" />
                <span className="flex-1 truncate">{d.label}</span>
                {d.id === id && fp && <span className="font-mono text-muted" data-testid="usb-fingerprint">{fp}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}

      {busy !== null && pairing && (
        <p role="status" data-testid="usb-pairing" className="text-[13px] text-foreground">
          {t("wallet.psbt.usb.pairing", { code: pairing, defaultValue: "Pairing code {{code}}: check that the device shows the same code, then confirm on it." })}
        </p>
      )}
      {busy === "fp" && <p role="status" className="text-[13px] text-muted">{t("wallet.psbt.usb.reading", { defaultValue: "Reading the device..." })}</p>}
      {mismatch && (
        <p role="alert" data-testid="usb-mismatch" className="text-[13px] text-severity-critical">
          {t("wallet.psbt.usb.mismatch", { got: fp, expected: expected.join(", "), defaultValue: "This device holds a different wallet (fingerprint {{got}}, expected {{expected}})." })}
        </p>
      )}
      {blocked && <p role="alert" data-testid="usb-blocked" className="text-[13px] text-severity-medium">{t("wallet.payjoin.reason.signer", { defaultValue: "This device cannot sign Payjoin transactions." })}</p>}
      {error && <p role="alert" data-testid="usb-error" className="text-[13px] text-severity-critical">{hwErrorText(error, t)}</p>}

      {device && (
        <button type="button" data-testid="usb-sign" onClick={() => void sign()} disabled={busy !== null || (!fp && device.kind !== "bitbox02") || mismatch || !!blocked}
          className="h-11 px-5 rounded-lg bg-bitcoin/90 hover:bg-bitcoin text-black font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default">
          {busy === "sign" ? t("wallet.psbt.usb.confirm", { defaultValue: "Confirm on your device..." }) : t("wallet.psbt.usb.sign", { defaultValue: "Sign on device" })}
        </button>
      )}
    </div>
  );
}
