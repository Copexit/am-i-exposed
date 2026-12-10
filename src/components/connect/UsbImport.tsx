"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, Usb } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { usbAccountPath, usbDescriptor } from "@/lib/connect/usb";
import { HwError, hwFingerprint, hwList, hwXpub, onPairingCode, type HwCode, type HwDevice } from "@/lib/hw";
import { openExternal } from "@/lib/platform";
import { UDEV_URL, hwErrorText, isLinux } from "@/components/wallet/sign/UsbPanel";

const TYPES: ScriptType[] = ["p2wpkh", "p2tr", "p2sh-p2wpkh", "p2pkh"];
const codeOf = (e: unknown): HwCode => (e instanceof HwError ? e.code : "transport");

/** USB tab of the import step (desktop app): reads the fingerprint and the account xpub, hands a descriptor with its origin. */
export function UsbImport({ usbKind, onPayload }: {
  /** The chosen device's kind (DeviceSpec.usbKind): only a device of this kind is preselected, and it is listed first */
  usbKind?: string;
  onPayload: (descriptor: string) => void;
}) {
  const { t } = useTranslation();
  const { network } = useNetwork();
  const typeId = useId();
  const accountId = useId();
  const [devices, setDevices] = useState<HwDevice[] | null>(null);
  const [id, setId] = useState<string | null>(null);
  const [scriptType, setScriptType] = useState<ScriptType>("p2wpkh");
  const [account, setAccount] = useState("0");
  const [busy, setBusy] = useState<"list" | "read" | null>("list");
  const [error, setError] = useState<HwCode | null>(null);
  /** BitBox02 pairing code of the current read */
  const [pairing, setPairing] = useState<string | null>(null);

  /** The current read: bumped on each read and on unmount, so a stale or orphaned read hands nothing over */
  const readToken = useRef(0);
  const offRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { readToken.current++; offRef.current?.(); offRef.current = null; }, []);

  const onList = useCallback((list: HwDevice[]) => {
    const sorted = usbKind ? [...list].sort((a, b) => Number(b.kind === usbKind) - Number(a.kind === usbKind)) : list;
    const candidates = usbKind ? sorted.filter((d) => d.kind === usbKind) : sorted;
    setDevices(sorted); setBusy(null);
    setId(candidates.length === 1 ? candidates[0]!.id : null);
  }, [usbKind]);
  const onListError = useCallback((e: unknown) => { setError(codeOf(e)); setDevices([]); setBusy(null); }, []);
  useEffect(() => { hwList().then(onList, onListError); }, [onList, onListError]);
  const refresh = () => { setBusy("list"); setError(null); hwList().then(onList, onListError); };

  const device = devices?.find((d) => d.id === id) ?? null;
  const accountOk = /^\d{1,10}$/.test(account) && Number(account) < 2 ** 31;

  async function read() {
    if (!device || !accountOk) return;
    const token = ++readToken.current;
    const live = () => token === readToken.current;
    setBusy("read"); setError(null); setPairing(null);
    try {
      // A BitBox02 pairs on every opening: listen before the first read
      if (device.kind === "bitbox02") {
        const off = await onPairingCode((code) => { if (live()) setPairing(code); });
        if (!live()) { off(); return; }
        offRef.current = off;
      }
      const path = usbAccountPath(scriptType, network, Number(account));
      // Fingerprint first, then the xpub (the Trezor root-key read is fixed in hw.rs, not here)
      const fp = await hwFingerprint(device.id, network);
      const xpub = await hwXpub(device.id, path, network);
      let descriptor: string;
      try {
        descriptor = usbDescriptor(fp, path, xpub, scriptType);
      } catch (e) {
        throw new HwError(e instanceof Error && /network/i.test(e.message) ? "wrong-network" : "unsupported");
      }
      if (live()) onPayload(descriptor);
    } catch (e) {
      if (live()) setError(codeOf(e));
    } finally {
      if (live()) {
        offRef.current?.();
        offRef.current = null;
        setPairing(null);
        setBusy(null);
      }
    }
  }

  const errorText = (code: HwCode) =>
    code === "locked" ? t("connect.usb.err.locked", { defaultValue: "Unlock the device and try again." })
    : code === "wrong-network" ? t("connect.usb.err.wrong-network", { defaultValue: "Open the Bitcoin app for this network on the device." })
    : hwErrorText(code, t);

  const typeLabel: Record<ScriptType, string> = {
    p2wpkh: t("connect.confirm.type.p2wpkh", { defaultValue: "Native SegWit (bc1q...)" }),
    p2tr: t("connect.confirm.type.p2tr", { defaultValue: "Taproot (bc1p...)" }),
    "p2sh-p2wpkh": t("connect.confirm.type.p2sh-p2wpkh", { defaultValue: "Nested SegWit (3...)" }),
    p2pkh: t("connect.confirm.type.p2pkh", { defaultValue: "Legacy (1...)" }),
  };
  const field = "min-h-[44px] w-full rounded-lg border border-card-border bg-surface-inset px-3 text-sm text-foreground focus-visible:border-bitcoin/50 focus-visible:outline-none";

  return (
    <div className="space-y-3" data-testid="connect-usb">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] text-muted">{t("wallet.psbt.usb.hint", { defaultValue: "Connect and unlock your device. A Ledger needs its Bitcoin app open." })}</p>
        <button type="button" onClick={refresh} disabled={busy !== null}
          className="inline-flex shrink-0 items-center gap-1.5 min-h-[44px] px-3 rounded-lg border border-hairline-strong text-[13px] text-foreground hover:border-bitcoin/50 cursor-pointer disabled:opacity-50 disabled:cursor-default focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none">
          <RefreshCw size={14} aria-hidden="true" className={busy === "list" ? "animate-spin" : ""} />
          {t("wallet.psbt.usb.refresh", { defaultValue: "Refresh" })}
        </button>
      </div>

      {devices && devices.length === 0 && (
        <div className="rounded-lg bg-surface-inset px-4 py-3 text-[13px] text-muted space-y-1">
          <p>{t("connect.usb.none", { defaultValue: "No device found. Connect it and unlock it." })}</p>
          {isLinux() && (
            <p>
              {t("wallet.psbt.usb.udev", { defaultValue: "Linux needs udev rules for hardware wallets." })}{" "}
              <button type="button" onClick={() => void openExternal(UDEV_URL)} className="inline-flex items-center min-h-[44px] text-bitcoin hover:underline cursor-pointer">
                {t("wallet.psbt.usb.udevLink", { defaultValue: "How to install them" })}
              </button>
            </p>
          )}
        </div>
      )}

      {devices && devices.length > 0 && (
        <>
          <ul className="space-y-1.5" aria-label={t("wallet.psbt.usb.devices", { defaultValue: "Connected devices" })}>
            {devices.map((d) => (
              <li key={d.id}>
                <button type="button" aria-pressed={d.id === id} onClick={() => setId(d.id)} disabled={busy !== null}
                  className={`w-full flex items-center gap-2 min-h-[44px] px-3 rounded-lg border text-left text-[13px] cursor-pointer disabled:cursor-default focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none ${d.id === id ? "border-bitcoin/50 bg-bitcoin/5 text-foreground" : "border-card-border text-foreground hover:border-bitcoin/50"}`}>
                  <Usb size={15} aria-hidden="true" className="shrink-0 text-muted" />
                  <span className="flex-1 truncate">{d.label}</span>
                </button>
              </li>
            ))}
          </ul>

          <details className="rounded-lg border border-card-border px-3">
            <summary className="flex items-center min-h-[44px] text-sm text-muted cursor-pointer">{t("settings.advanced", { defaultValue: "Advanced" })}</summary>
            <div className="grid gap-3 pb-3 sm:grid-cols-2">
              <label htmlFor={typeId} className="space-y-1 text-[13px] text-muted">
                <span className="block">{t("connect.confirm.walletType", { defaultValue: "Wallet type" })}</span>
                <select id={typeId} value={scriptType} onChange={(e) => setScriptType(e.target.value as ScriptType)} disabled={busy !== null} className={field}>
                  {TYPES.map((v) => <option key={v} value={v}>{typeLabel[v]}</option>)}
                </select>
              </label>
              <label htmlFor={accountId} className="space-y-1 text-[13px] text-muted">
                <span className="block">{t("connect.usb.account", { defaultValue: "Account" })}</span>
                <input id={accountId} type="number" inputMode="numeric" min={0} step={1} value={account} onChange={(e) => setAccount(e.target.value)}
                  disabled={busy !== null} aria-invalid={!accountOk} className={`${field} font-mono`} />
              </label>
            </div>
          </details>

          <button type="button" onClick={() => void read()} disabled={busy !== null || !device || !accountOk}
            className="inline-flex w-full items-center justify-center min-h-[44px] rounded-lg px-4 bg-bitcoin text-black text-sm font-medium hover:bg-bitcoin/90 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none">
            {t("connect.usb.read", { defaultValue: "Read from device" })}
          </button>
        </>
      )}

      {busy === "read" && pairing && (
        <div role="status" className="rounded-lg bg-surface-inset px-4 py-3 text-center space-y-1">
          <p className="font-mono text-2xl tracking-wider text-foreground" data-testid="usb-pairing-code">{pairing}</p>
          <p className="text-[13px] text-muted">{t("connect.usb.pairing", { defaultValue: "Check that the BitBox02 shows the same code." })}</p>
        </div>
      )}
      {busy === "read" && !pairing && <p role="status" className="text-[13px] text-muted">{t("wallet.psbt.usb.reading", { defaultValue: "Reading the device..." })}</p>}
      {error && <p role="alert" className="text-sm text-severity-high">{errorText(error)}</p>}
    </div>
  );
}
