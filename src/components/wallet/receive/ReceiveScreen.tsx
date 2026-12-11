"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { motion } from "motion/react";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy, X } from "lucide-react";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { WalletKey } from "@/lib/wallet/psbt-builder";
import { nextReceiveAddress, receiveAddressOnNetwork } from "@/lib/payjoin/receive/address";
import { PAYJOIN_USED_KEY, storage } from "@/lib/platform";
import { copyToClipboard } from "@/lib/clipboard";
import { SATS_PER_BTC } from "@/lib/constants";
import { HW_AVAILABLE } from "@/lib/hw";
import { VerifyOnDevice } from "./VerifyOnDevice";

const MAX_SATS = 21_000_000 * SATS_PER_BTC;
const FIELD = "w-full h-11 bg-surface-inset border border-card-border rounded-lg px-3 text-sm text-foreground num placeholder:text-faint focus:border-bitcoin/50 focus-visible:outline-none transition-colors";

/**
 * Addresses this screen showed in this page session, per wallet: two opens never show
 * one address, so two payers are never given the same one. Memory only (like change
 * reservations), so the Payjoin records stay closed on a device that never used Payjoin;
 * an address handed to a Payjoin session is marked permanently by the session's create.
 * ponytail: forgotten on reload, an unpaid shown address can be shown again; persist it if that matters.
 */
const shown = new Map<string, Set<string>>();

/** Addresses the Payjoin flow handed out; empty without opening anything on a device that never used Payjoin. Throws when the records cannot be read. */
async function payjoinGiven(walletId: string): Promise<ReadonlySet<string>> {
  let used = false;
  try { used = storage.getItem(PAYJOIN_USED_KEY) === "1"; } catch { /* storage unavailable: no session was ever created here */ }
  if (!used) return new Set();
  const { payjoinStore } = await import("@/lib/payjoin/store");
  return payjoinStore().givenOut(walletId);
}

/** A whole number of sats from 1 to 21M BTC, or undefined. */
function parseSats(v: string): number | undefined {
  if (!/^\d+$/.test(v.trim())) return undefined;
  const n = Number(v);
  return n > 0 && n <= MAX_SATS ? n : undefined;
}

/** BIP21 amount in BTC, without floats: 120000 sats is "0.0012". */
function btcAmount(sats: number): string {
  const frac = String(sats % SATS_PER_BTC).padStart(8, "0").replace(/0+$/, "");
  return `${Math.floor(sats / SATS_PER_BTC)}${frac ? `.${frac}` : ""}`;
}

export interface ReceiveScreenProps {
  walletId: string;
  network: BitcoinNetwork;
  walletKey: WalletKey;
  infos: readonly WalletAddressInfo[];
  onClose: () => void;
  /** The label for the shown address, saved with the wallet's labels; absent: the label field is not shown */
  onLabel?: (address: string, label: string) => void;
  /** A receive session's address (opened from the Payjoin pill): shown instead of a new one */
  address?: string;
  /** The amount the screen opens with (a session's requested amount when opened for it) */
  initialAmount?: number;
  /** The Payjoin option (Connect wallet leaves it out); `hidePlain(true)` while it shows its own request in place of the plain QR */
  /** `addressIndex`: the new address's external index (absent for a session's fixed address) */
  /** The wallet's master fingerprint and account path (desktop app): with both, a new address can be verified on a USB device */
  deviceOrigin?: { fingerprint: string; accountPath: string };
  payjoinSlot?: (p: { address: string; addressIndex?: number; amount?: number; label?: string; hidePlain: (hidden: boolean) => void }) => ReactNode;
}

/** The shared minimal Receive screen: a fresh external address, its QR and payment request, an optional amount and local label. */
export function ReceiveScreen({ walletId, network, walletKey, infos, onClose, onLabel, address: fixed, initialAmount, deviceOrigin, payjoinSlot }: ReceiveScreenProps) {
  const { t } = useTranslation();
  const id = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [addressIndex, setAddressIndex] = useState<number | undefined>(undefined);
  const [failed, setFailed] = useState<"records" | "network" | null>(null);
  const [amount, setAmount] = useState(initialAmount !== undefined ? String(initialAmount) : "");
  const [label, setLabel] = useState("");
  const [copied, setCopied] = useState(false);
  const [plainHidden, setPlainHidden] = useState(false);
  // The scan as it was when the screen opened: a refresh while open does not change the address
  const initial = useRef({ walletKey, infos, fixed });

  useFocusTrap(dialogRef, true);
  useEffect(() => { dialogRef.current?.focus(); }, []);

  useEffect(() => {
    let live = true;
    const given = initial.current.fixed ? Promise.resolve(new Set<string>()) : payjoinGiven(walletId);
    given.then(g => {
      if (!live) return;
      const mine = shown.get(walletId) ?? new Set<string>();
      const { fixed: f } = initial.current;
      const next: { address: string; index?: number } = f ? { address: f } : nextReceiveAddress(initial.current.walletKey, initial.current.infos, new Set([...g, ...mine]));
      const a = next.address;
      // A key of another network (mainnet xpub on a signet scan): its address cannot be paid here
      if (!receiveAddressOnNetwork(a, network)) { setFailed("network"); return; }
      shown.set(walletId, mine.add(a));
      setAddress(a);
      setAddressIndex(next.index);
    }, () => { if (live) setFailed("records"); });
    return () => { live = false; };
  }, [walletId, network]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const sats = parseSats(amount);
  const uri = address ? `bitcoin:${address}${sats !== undefined ? `?amount=${btcAmount(sats)}` : ""}` : "";
  const trimmed = label.trim();
  /** The label last handed to onLabel: blur and close save it once */
  const savedLabel = useRef("");
  const saveLabel = () => {
    if (!address || !onLabel || !trimmed || trimmed === savedLabel.current) return;
    savedLabel.current = trimmed;
    onLabel(address, trimmed);
  };
  /** Every close path saves a typed label first (unmount fires no blur) */
  const close = () => { saveLabel(); onClose(); };
  // Re-registered every render, so Escape sees the label as typed
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
      className="fixed inset-0 z-50 flex items-stretch sm:items-center justify-center sm:p-4 bg-black/60 backdrop-blur-sm"
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <motion.div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        data-testid="receive-screen"
        data-network={network}
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
        className="relative w-full sm:max-w-md h-full sm:h-auto sm:max-h-[90vh] overflow-y-auto bg-surface-elevated sm:border border-hairline-strong sm:rounded-2xl shadow-2xl outline-none"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-5 sm:px-7 pt-[max(1rem,env(safe-area-inset-top))] pb-3 bg-surface-elevated border-b border-hairline">
          <h2 id={`${id}-title`} className="text-[17px] font-semibold text-foreground">{t("wallet.receive.title", { defaultValue: "Receive" })}</h2>
          <button type="button" onClick={close} aria-label={t("common.close", { defaultValue: "Close" })} className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] -mr-3 text-muted hover:text-foreground cursor-pointer">
            <X size={18} />
          </button>
        </div>

        <div className="px-5 sm:px-7 py-5 space-y-5 text-sm pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {failed === "network" ? (
            <p role="alert" className="text-[13px] text-severity-high leading-relaxed">
              {t("wallet.receive.wrongNetwork", { defaultValue: "This wallet's addresses are not valid on this network, so no address is shown." })}
            </p>
          ) : failed ? (
            <p role="alert" className="text-[13px] text-severity-high leading-relaxed">
              {t("wallet.receive.unavailable", { defaultValue: "The Payjoin records cannot be read, so no address is shown: it could be one already handed out. Try again later." })}
            </p>
          ) : !address ? (
            <p role="status" className="text-[13px] text-muted">{t("wallet.receive.loading", { defaultValue: "Choosing an address..." })}</p>
          ) : (
            <>
              {!plainHidden && <div className="flex justify-center">
                <QRCodeSVG value={uri} size={240} level="M" marginSize={2} bgColor="#ffffff" fgColor="#000000" className="w-[min(240px,70vw)] h-auto rounded-lg"
                  aria-label={t("wallet.receive.qr", { defaultValue: "QR code of the payment request" })} />
              </div>}
              <div className="space-y-2">
                <p data-testid="receive-address" className="font-mono text-[13px] text-foreground break-all selectable text-center">{address}</p>
                <div className="flex justify-center">
                  <button
                    type="button"
                    data-testid="receive-copy"
                    onClick={() => void copyToClipboard(address).then(ok => setCopied(ok))}
                    className="inline-flex items-center gap-2 min-h-[44px] px-4 rounded-lg border border-card-border text-[13px] text-foreground hover:border-bitcoin/50 hover:text-bitcoin transition-colors cursor-pointer"
                  >
                    {copied ? <Check size={14} /> : <Copy size={14} />}
                    {copied ? t("wallet.receive.copied", { defaultValue: "Copied" }) : t("wallet.receive.copy", { defaultValue: "Copy address" })}
                  </button>
                </div>
              </div>
              {HW_AVAILABLE && deviceOrigin && addressIndex !== undefined && (
                <VerifyOnDevice key={address} address={address} addressIndex={addressIndex} accountPath={deviceOrigin.accountPath} fingerprint={deviceOrigin.fingerprint}
                  scriptType={walletKey.scriptType} network={network} />
              )}
              <div className="space-y-1.5">
                <label htmlFor={`${id}-amount`} className="block text-[13px] text-muted">{t("wallet.receive.amount", { defaultValue: "Amount (sats, optional)" })}</label>
                <input id={`${id}-amount`} data-testid="receive-amount" type="text" inputMode="numeric" autoComplete="off"
                  value={amount} onChange={e => setAmount(e.target.value)} readOnly={plainHidden} aria-invalid={amount.trim() !== "" && sats === undefined} className={FIELD} />
              </div>
              {onLabel && (
                <div className="space-y-1.5">
                  <label htmlFor={`${id}-label`} className="block text-[13px] text-muted">{t("wallet.receive.label", { defaultValue: "Label (optional)" })}</label>
                  <input id={`${id}-label`} data-testid="receive-label" type="text" autoComplete="off" spellCheck={false} aria-describedby={`${id}-label-note`}
                    value={label} onChange={e => setLabel(e.target.value)} onBlur={saveLabel} className={FIELD} />
                  <p id={`${id}-label-note`} className="text-[13px] text-muted leading-relaxed">
                    {t("wallet.receive.labelNote", { defaultValue: "Saved with this wallet's labels on this device. Never part of the payment request." })}
                  </p>
                </div>
              )}
              {payjoinSlot?.({ address, ...(addressIndex !== undefined ? { addressIndex } : {}), ...(sats !== undefined ? { amount: sats } : {}), ...(trimmed ? { label: trimmed } : {}), hidePlain: setPlainHidden })}
            </>
          )}
        </div>
      </motion.div>
    </motion.div>,
    document.body,
  );
}
