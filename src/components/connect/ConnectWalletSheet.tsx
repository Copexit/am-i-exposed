"use client";

import { useId, useReducer, useRef, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, X } from "lucide-react";
import { SheetPanel } from "@/components/native/SheetPanel";
import { useModal } from "@/components/native/top-modal";
import { useNetwork } from "@/context/NetworkContext";
import { deviceById, type DeviceSpec } from "@/lib/connect/devices";
import { connectReducer, initialConnect, type ConnectState } from "@/lib/connect/state";
import { setSigner } from "@/lib/payjoin/signer";
import { walletId, walletKey } from "@/lib/wallet/psbt-builder";
import { rememberFingerprint } from "@/components/wallet/sign/build";
import type { WalletPayloadResult } from "@/lib/connect/payload";
import type { WalletScanOptions } from "@/hooks/useScanner";
import { ConfirmStep } from "./ConfirmStep";
import { ConnectionStep } from "./ConnectionStep";
import { DeviceGrid, deviceName } from "./DeviceGrid";
import { ImportStep } from "./ImportStep";

const TOTAL_STEPS = 7;

export interface ConnectWalletSheetProps {
  /** From the hash: device to open at, or null for the grid */
  initialDevice: string | null;
  onClose: () => void;
  /** The confirmed single-sig payload after the connection step; page.tsx passes startWalletScan */
  onStartScan: (payload: string, opts: WalletScanOptions) => void;
}

/**
 * Remember what the confirm card learned: a typed fingerprint for a bare xpub (descriptors carry
 * their own) and the signer device answer, so Create transaction does not ask again.
 */
export function commitConnectChoices(s: ConnectState, spec: DeviceSpec | null): void {
  if (!s.payload || !s.parsed) return;
  if (s.fingerprint && !s.parsed.fingerprint) rememberFingerprint(s.payload, s.fingerprint);
  if (spec?.signer) setSigner(walletId(walletKey(s.payload, s.parsed.scriptType)), spec.signer);
}

/** Guided watch-only import: pick a device, follow its export steps, hand over the payload. */
export function ConnectWalletSheet({ initialDevice, onClose, onStartScan }: ConnectWalletSheetProps): JSX.Element {
  const { t } = useTranslation();
  const { network } = useNetwork();
  const [s, dispatch] = useReducer(connectReducer, initialDevice, (deviceId) => connectReducer(initialConnect, { type: "open", deviceId }));
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const handedOver = useRef(false);
  const titleId = useId();
  const close = () => (closeRef.current ? closeRef.current() : onClose());
  useModal(ref, true, close);

  const spec = s.step === 2 ? deviceById(s.deviceId) : null;
  const title = s.step === 4
    ? t("connect.connection.title", { defaultValue: "Who sees this wallet" })
    : s.step === 3
    ? t("connect.confirm.title", { defaultValue: "Check the wallet" })
    : !spec
    ? t("connect.title", { defaultValue: "Connect a wallet" })
    : spec.id === "xpub"
      ? t("connect.pasteTitle", { defaultValue: "Paste an xpub or descriptor" })
      : t("connect.exportFrom", { name: deviceName(spec, t), defaultValue: "Export from {{name}}" });

  const imported = (result: WalletPayloadResult) => dispatch({ type: "imported", result });

  const confirm = (fingerprint: string | null, accountPath: string | null) => dispatch({ type: "confirm", fingerprint, accountPath });

  // Phase 3: Continue on the connection step ends the sheet (no storage step yet), handed over once.
  // The step told the user who sees the wallet: that counts as the xpub warning.
  const connectionOk = () => {
    if (handedOver.current || !s.payload) return;
    handedOver.current = true;
    dispatch({ type: "connectionOk" });
    commitConnectChoices(s, deviceById(s.deviceId));
    onStartScan(s.payload, { persist: true, acknowledged: true, source: "connect" });
    close();
  };
  const canGoBack = s.step >= 2 && s.step <= 4;

  const iconBtn = "shrink-0 h-11 w-11 flex items-center justify-center rounded-full text-muted hover:text-foreground hover:bg-surface-inset cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-background/80 backdrop-blur-sm sm:p-4 native-safe-top"
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <SheetPanel
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onDismiss={onClose}
        closeRef={closeRef}
        header={
          <div className="px-5 sm:px-6 pt-1 sm:pt-4 pb-3">
            <div className="flex items-center gap-1 -mx-2">
              {canGoBack && (
                <button type="button" onClick={() => dispatch({ type: "back" })} aria-label={t("connect.back", { defaultValue: "Back" })} className={iconBtn}>
                  <ArrowLeft size={20} aria-hidden="true" />
                </button>
              )}
              <span className={`flex-1 font-mono text-[11px] text-muted ${canGoBack ? "" : "pl-2"}`}>
                {t("connect.stepOf", { n: s.step, total: TOTAL_STEPS, defaultValue: "Step {{n}} of {{total}}" })}
              </span>
              <button type="button" onClick={close} aria-label={t("common.close", { defaultValue: "Close" })} className={iconBtn}>
                <X size={20} aria-hidden="true" />
              </button>
            </div>
            <h2 id={titleId} className="text-[20px] font-semibold text-foreground text-balance">{title}</h2>
            {s.step === 1 && (
              <p className="mt-1 text-sm text-muted">{t("connect.subtitle", { defaultValue: "Watch-only: keys stay on the device." })}</p>
            )}
          </div>
        }
        className="glass w-full sm:max-w-[560px] max-h-[calc(100svh-24px)] flex flex-col rounded-t-2xl sm:rounded-2xl border border-card-border shadow-lg"
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 sm:px-6 pb-5">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={s.step}
              initial={{ opacity: 0, x: 12 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -12 }}
              transition={{ duration: 0.18, ease: "easeOut" }}
            >
              {s.step === 4 ? (
                <ConnectionStep onContinue={connectionOk} />
              ) : s.step === 3 ? (
                <ConfirmStep state={s} appNetwork={network} onConfirm={confirm} onBack={() => dispatch({ type: "back" })} />
              ) : s.step > 3 ? null : spec ? (
                <ImportStep
                  spec={spec}
                  method={s.method}
                  error={s.error}
                  onMethod={(via) => dispatch({ type: "method", via })}
                  onImported={imported}
                  onFileError={(error) => dispatch({ type: "fileError", error })}
                />
              ) : (
                <DeviceGrid onPick={(id) => dispatch({ type: "device", id })} />
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </SheetPanel>
    </div>
  );
}
