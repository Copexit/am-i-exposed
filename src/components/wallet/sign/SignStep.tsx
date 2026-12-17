"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { QRCodeSVG } from "qrcode.react";
import { Check, FileDown, Pause, Play, QrCode, Copy } from "lucide-react";
import * as btc from "@scure/btc-signer";
import { fmtN } from "@/lib/format";
import { saveBlob } from "@/lib/download";
import { nativeShareFile } from "@/lib/platform";
import { copyToClipboard } from "@/lib/clipboard";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { parseLocalTx } from "@/lib/input/local-tx";
import { bbqrPsbt, urPsbt } from "@/lib/input/qr-export";
import { matchSigned, toBase64, type Draft, type Mismatch } from "@/lib/wallet/psbt-builder";
import { InputExtras } from "@/components/InputExtras";
import { UsbPanel } from "./UsbPanel";

// Inlined per module, not imported: Turbopack folds the env checks here
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";
/** USB hardware wallets: the desktop app only (src/lib/hw) */
const HW_AVAILABLE = IS_NATIVE && !IS_MOBILE_APP;

/** Fee rate above this multiple of the backend's fastest estimate needs a confirm. */
export const HIGH_FEE_FACTOR = 3;
/** Fee above this share of the payment needs a confirm. */
export const HIGH_FEE_SHARE = 0.05;
/** Animated QR frame interval */
const FRAME_MS = 300;
const EXPORT_KEY = "ami-psbt-export";

type ExportTab = "usb" | "ur" | "bbqr" | "file" | "copy";
export type Built = { psbt: Uint8Array; draft: Draft; changeIndex: number | null; changeAddr: string | null };
type Checked = { kind: "ok"; payload: string } | { kind: "partial" } | { kind: "mismatch"; diffs: (Mismatch | string)[] } | { kind: "error" };

/** The confirm-before-continue warnings of the review step */
export function buildWarnings(t: ReturnType<typeof useTranslation>["t"], p: {
  fastest: number | "failed" | null; feeRate: number; fee: number; vsize: number; amount: number; own: boolean; frozen: boolean;
}): string[] {
  const { fastest, feeRate, fee, amount } = p;
  return [
    fastest === "failed"
      ? t("wallet.psbt.warnFeeUnknown", { defaultValue: "The fee rate could not be compared with a current estimate from the backend." }) : null,
    typeof fastest === "number" && feeRate > HIGH_FEE_FACTOR * fastest
      ? t("wallet.psbt.warnFeeRate", { rate: fmtN(feeRate), factor: (feeRate / fastest).toFixed(1), defaultValue: "The fee rate ({{rate}} sat/vB) is {{factor}}x the fastest estimate." }) : null,
    fee < p.vsize
      ? t("wallet.psbt.warnFeeLow", { defaultValue: "Below 1 sat/vB: the broadcast may be rejected, and some nodes will not relay it." }) : null,
    fee > HIGH_FEE_SHARE * amount
      ? t("wallet.psbt.warnFeeShare", { percent: ((fee / amount) * 100).toFixed(1), defaultValue: "The fee is {{percent}}% of the amount sent." }) : null,
    p.own ? t("wallet.psbt.warnOwn", { defaultValue: "The recipient is an address of this wallet." }) : null,
    p.frozen ? t("wallet.psbt.warnFrozen", { defaultValue: "A frozen coin is included." }) : null,
  ].filter((w): w is string => w !== null);
}

/** Below this, the countdown turns amber */
const SIGN_WARN_MS = 120_000;

/** Milliseconds left until `deadline` (epoch ms), ticking each second; null without a deadline. */
export function useCountdown(deadline?: number): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === undefined) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [deadline]);
  return deadline === undefined ? null : Math.max(0, deadline - now);
}

/** "Sign within m:ss": amber under 2 minutes, red at zero. */
export function SignWithin({ left }: { left: number }) {
  const { t } = useTranslation();
  const s = Math.ceil(left / 1000);
  const time = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  const tone = left <= 0 ? "text-severity-high" : left < SIGN_WARN_MS ? "text-severity-medium" : "text-foreground";
  return (
    <p role="timer" data-testid="sign-countdown" className={`text-[13px] font-medium num ${tone}`}>
      {t("wallet.psbt.signWithin", { time, defaultValue: "Sign within {{time}}" })}
    </p>
  );
}

export function SignStep({ built, amount, network, onExported, onSigned, check: customCheck, deviceLines, payjoin, deadline, onDeadline, continueLabel }: {
  built: Built;
  amount: number;
  network: BitcoinNetwork;
  onExported: () => void;
  onSigned: (payload: string) => void;
  /** Replaces the default matchSigned + parseLocalTx check (the Payjoin dialog checks against its own expectations) */
  check?: (payload: string) => { ok: true; payload: string } | { ok: false; diffs: string[] };
  /** Replaces the one-output device-verify block */
  deviceLines?: React.ReactNode;
  /** A Payjoin PSBT: the USB tab refuses devices that cannot sign one */
  payjoin?: boolean;
  /** Epoch ms the signature must come back by: a countdown shows, and at zero the step disables */
  deadline?: number;
  /** Called once when the deadline is reached */
  onDeadline?: () => void;
  /** Replaces "Analyze and broadcast" on the button that hands the signed copy back */
  continueLabel?: string;
}) {
  const { t } = useTranslation();
  const left = useCountdown(deadline);
  const over = left === 0;
  const deadlineRef = useRef(onDeadline);
  deadlineRef.current = onDeadline;
  useEffect(() => { if (over) deadlineRef.current?.(); }, [over]);
  const [tab, setTab] = useState<ExportTab>(() => {
    try { const s = localStorage.getItem(EXPORT_KEY); if (s === "ur" || s === "bbqr" || s === "file" || s === "copy" || (s === "usb" && HW_AVAILABLE)) return s; } catch { /* storage unavailable */ }
    return HW_AVAILABLE ? "file" : "ur";
  });
  const pick = (k: ExportTab) => { setTab(k); try { localStorage.setItem(EXPORT_KEY, k); } catch { /* storage unavailable */ } };
  const [paste, setPaste] = useState("");
  const [checked, setChecked] = useState<Checked | null>(null);
  const [copied, setCopied] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  /** Signed over USB: the result sits below the device controls, so it is brought into view */
  const [usbSigned, setUsbSigned] = useState(false);
  const resultRef = useRef<HTMLDivElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  const b64 = useMemo(() => toBase64(built.psbt), [built.psbt]);
  const filename = useMemo(() => {
    let id = "";
    try { id = btc.Transaction.fromPSBT(built.psbt).id.slice(0, 8); } catch { /* unsigned legacy id */ }
    return `am-i-exposed-${id || "unsigned"}.psbt`;
  }, [built.psbt]);
  const sats = t("common.sats", { defaultValue: "sats" });

  useEffect(() => { if (tab === "ur" || tab === "bbqr") onExported(); }, [tab, onExported]);
  useEffect(() => {
    if (!usbSigned || !checked) return;
    resultRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    continueRef.current?.focus({ preventScroll: true });
  }, [usbSigned, checked]);

  async function saveFile() {
    const blob = new Blob([built.psbt as BlobPart], { type: "application/octet-stream" });
    if (await nativeShareFile(blob, filename) || await saveBlob(filename, blob)) onExported();
  }

  function check(text: string) {
    const payload = text.trim();
    if (!payload) return;
    if (customCheck) {
      const r = customCheck(payload);
      setChecked(r.ok ? { kind: "ok", payload: r.payload } : { kind: "mismatch", diffs: r.diffs });
      return;
    }
    const diffs = matchSigned(built.draft, payload, network);
    if (diffs.length > 0) { setChecked(diffs[0]!.kind === "not-psbt" ? { kind: "error" } : { kind: "mismatch", diffs }); return; }
    try {
      const local = parseLocalTx(payload, network);
      setChecked(local.status === "signed" ? { kind: "ok", payload } : { kind: "partial" });
    } catch {
      setChecked({ kind: "error" });
    }
  }

  const tabs: { k: ExportTab; label: string }[] = [
    ...(HW_AVAILABLE ? [{ k: "usb" as const, label: t("wallet.psbt.tabUsb", { defaultValue: "Device (USB)" }) }] : []),
    { k: "ur", label: t("wallet.psbt.tabUr", { defaultValue: "QR" }) },
    { k: "bbqr", label: t("wallet.psbt.tabBbqr", { defaultValue: "QR (Coldcard)" }) },
    { k: "file", label: t("wallet.psbt.tabFile", { defaultValue: "File" }) },
    { k: "copy", label: t("wallet.psbt.tabCopy", { defaultValue: "Copy" }) },
  ];

  const body = (
    <>
      {left !== null && <SignWithin left={left} />}
      <div role="tablist" aria-label={t("wallet.psbt.exportAs", { defaultValue: "Send to the signer as" })} className="flex flex-wrap gap-1 rounded-lg bg-surface-inset p-1">
        {tabs.map(({ k, label }) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} data-testid={`psbt-tab-${k}`} onClick={() => pick(k)}
            className={`flex-1 h-9 px-3 rounded-md text-[13px] whitespace-nowrap cursor-pointer ${tab === k ? "bg-surface-2 text-foreground shadow-(--shadow-card)" : "text-muted hover:text-foreground"}`}>
            {label}
          </button>
        ))}
      </div>

      <div role="tabpanel" className="flex flex-col items-center gap-3">
        {/* Signed and identical: the device controls are done, the result below is what matters */}
        {!over && tab === "usb" && !(usbSigned && checked?.kind === "ok") && (
          <UsbPanel psbt={built.psbt} network={network} payjoin={payjoin} onSending={onExported} onSigned={(p) => { setPaste(p); check(p); setUsbSigned(true); }} />
        )}
        {!over && (tab === "ur" || tab === "bbqr") && <AnimatedQr key={tab} psbt={built.psbt} format={tab} />}
        {tab === "file" && (
          <div className="w-full space-y-2 text-center py-2">
            <button type="button" data-testid="psbt-save" onClick={() => void saveFile()} className="inline-flex items-center gap-2 h-11 px-5 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer">
              <FileDown size={16} aria-hidden="true" />
              {IS_MOBILE_APP ? t("wallet.psbt.share", { defaultValue: "Share PSBT file" }) : t("wallet.psbt.save", { defaultValue: "Save PSBT file" })}
            </button>
            <p className="text-[13px] text-muted">{t("wallet.psbt.fileHelp", { name: filename, defaultValue: "{{name}}: copy it to the signer's SD card (Coldcard) or open it in the signing app." })}</p>
          </div>
        )}
        {tab === "copy" && (
          <div className="w-full space-y-2">
            <textarea readOnly value={b64} rows={4} className="w-full rounded-lg bg-surface-inset border border-card-border p-3 font-mono text-[12px] text-foreground break-all selectable" aria-label={t("wallet.psbt.base64", { defaultValue: "PSBT (base64)" })} />
            <button type="button" data-testid="psbt-copy" onClick={() => void copyToClipboard(b64).then(ok => { if (ok) { setCopied(true); onExported(); } })}
              className="inline-flex items-center gap-2 h-10 px-4 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer">
              {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              {copied ? t("common.copied", { defaultValue: "Copied" }) : t("wallet.psbt.copy", { defaultValue: "Copy PSBT" })}
            </button>
          </div>
        )}
      </div>

      <div className="rounded-lg bg-surface-inset px-4 py-3 text-[13px] leading-relaxed space-y-1">
        <p className="text-foreground font-medium">{t("wallet.psbt.verifyTitle", { defaultValue: "Check on the signer before you sign" })}</p>
        {deviceLines ?? (
          <>
            <p className="text-muted">
              {t("wallet.psbt.verifyPay", { amount: fmtN(amount), defaultValue: "Pays {{amount}} sats to" })}{" "}
              <span className="font-mono text-foreground break-all">{built.draft.outputs.find(o => o.changeIndex === undefined)!.address}</span>
            </p>
            <p className="text-muted num">{t("wallet.psbt.verifyFee", { fee: fmtN(built.draft.fee), defaultValue: "Fee {{fee}} sats" })}</p>
            {built.changeAddr && (
              <p className="text-muted">
                {t("wallet.psbt.verifyChange", { amount: fmtN(built.draft.outputs.find(o => o.changeIndex !== undefined)!.value), defaultValue: "Change {{amount}} sats, shown as yours (change) to" })}{" "}
                <span className="font-mono text-foreground break-all">{built.changeAddr}</span>
              </p>
            )}
          </>
        )}
      </div>

      <section className="space-y-3 border-t border-hairline pt-4" aria-labelledby="signed-title">
        <h3 id="signed-title" className="text-[15px] font-medium text-foreground">{t("wallet.psbt.signedTitle", { defaultValue: "Signed it? Bring it back" })}</h3>
        <div className="flex items-center gap-2">
          <InputExtras onPayload={(p) => { setPaste(p); check(p); setUsbSigned(false); }} onError={setFileError} />
          <span className="text-[13px] text-muted">{t("wallet.psbt.signedHelp", { defaultValue: "Scan the signed QR, open the signed file, or paste it below." })}</span>
        </div>
        {fileError && <p role="alert" className="text-severity-critical text-[13px]">{fileError}</p>}
        <textarea value={paste} onChange={e => { setPaste(e.target.value); setChecked(null); setUsbSigned(false); }} rows={3} spellCheck={false} data-testid="psbt-signed-input"
          placeholder={t("wallet.psbt.pastePlaceholder", { defaultValue: "Signed PSBT (base64 or hex) or signed transaction hex" })}
          className="w-full rounded-lg bg-surface-inset border border-card-border p-3 font-mono text-[12px] text-foreground focus:border-bitcoin/50 focus-visible:outline-none" />
        <button type="button" data-testid="psbt-check" onClick={() => { check(paste); setUsbSigned(false); }} disabled={!paste.trim()}
          className="h-10 px-4 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer disabled:opacity-50 disabled:cursor-default">
          {t("wallet.psbt.check", { defaultValue: "Check signed transaction" })}
        </button>

        <div ref={resultRef} className="space-y-3 empty:hidden">
          {checked?.kind === "ok" && (
            <div role="status" data-testid="psbt-match" className="rounded-lg border border-severity-good/40 bg-severity-good/10 px-4 py-3 space-y-3">
              <p className="flex gap-2 text-foreground"><Check size={16} className="shrink-0 mt-0.5 text-severity-good" aria-hidden="true" />{t("wallet.psbt.matches", { defaultValue: "Signed, and identical to the transaction reviewed here: same coins, outputs and fee." })}</p>
              <button ref={continueRef} type="button" data-testid="psbt-continue" onClick={() => onSigned(checked.payload)} className="h-11 px-5 rounded-lg bg-bitcoin/90 hover:bg-bitcoin text-black font-semibold cursor-pointer">
                {continueLabel ?? t("wallet.psbt.continue", { defaultValue: "Analyze and broadcast" })}
              </button>
            </div>
          )}
          {checked?.kind === "partial" && <p role="alert" className="text-severity-medium">{t("wallet.psbt.partial", { defaultValue: "This transaction is not fully signed yet. Sign every input on the signer, then bring it back." })}</p>}
          {checked?.kind === "error" && <p role="alert" className="text-severity-critical">{t("wallet.psbt.unreadable", { defaultValue: "This is not a PSBT or transaction that can be read." })}</p>}
          {checked?.kind === "mismatch" && (
            <div role="alert" data-testid="psbt-mismatch" className="rounded-lg border border-severity-critical/40 bg-severity-critical/10 px-4 py-3 space-y-1.5">
              <p className="font-medium text-foreground">{t("wallet.psbt.mismatch", { defaultValue: "This is not the transaction reviewed here. Do not broadcast it." })}</p>
              <ul className="text-[13px] text-foreground space-y-1">
                {checked.diffs.map((d, i) => <li key={i} className="break-all">{typeof d === "string" ? d : describeMismatch(d, t, sats)}</li>)}
              </ul>
            </div>
          )}
        </div>
      </section>
    </>
  );
  // Only with a deadline: the send flow keeps its layout (the fieldset would break the parent's spacing)
  return left === null ? body : <fieldset disabled={over} data-testid="sign-step" className="min-w-0 space-y-5">{body}</fieldset>;
}

export function describeMismatch(d: Mismatch, t: ReturnType<typeof useTranslation>["t"], sats: string): string {
  switch (d.kind) {
    case "output": return t("wallet.psbt.diffOutput", { n: d.index + 1, got: `${fmtN(d.got.value)} ${sats} ${d.got.address}`, expected: `${fmtN(d.expected.value)} ${sats} ${d.expected.address}`, defaultValue: "Output {{n}}: {{got}} instead of {{expected}}" });
    case "output-count": return t("wallet.psbt.diffOutputs", { got: d.got, expected: d.expected, defaultValue: "{{got}} outputs instead of {{expected}}" });
    case "inputs": return t("wallet.psbt.diffInputs", { defaultValue: "The coins spent are different." });
    case "locktime": return t("wallet.psbt.diffLocktime", { got: d.got, expected: d.expected, defaultValue: "Locktime {{got}} instead of {{expected}}" });
    case "sequence": return t("wallet.psbt.diffSequence", { defaultValue: "Replace-by-fee or sequence settings changed." });
    case "version": return t("wallet.psbt.diffVersion", { defaultValue: "The transaction version changed." });
    default: return "";
  }
}


function AnimatedQr({ psbt, format }: { psbt: Uint8Array; format: "ur" | "bbqr" }) {
  const { t } = useTranslation();
  const frames = useMemo(() => {
    if (format === "bbqr") { const parts = bbqrPsbt(psbt); return { count: parts.length, at: (i: number) => parts[i % parts.length]! }; }
    const ur = urPsbt(psbt);
    // Plain fragments first, then fountain mixes: a missed frame is covered by later ones.
    return { count: ur.seqLen, at: (i: number) => ur.part(i + 1) };
  }, [psbt, format]);
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused || frames.count <= 1) return;
    const id = setInterval(() => setI(n => n + 1), FRAME_MS);
    return () => clearInterval(id);
  }, [paused, frames]);
  const shown = format === "bbqr" ? i % frames.count : i;
  return (
    <div className="flex flex-col items-center gap-2">
      <button type="button" onClick={() => setPaused(p => !p)} data-testid="psbt-qr" aria-label={paused ? t("wallet.psbt.qrPlay", { defaultValue: "Resume the QR animation" }) : t("wallet.psbt.qrPause", { defaultValue: "Pause the QR animation" })}
        className="rounded-xl bg-white p-3 cursor-pointer">
        <QRCodeSVG value={frames.at(shown)} size={280} level="L" marginSize={2} bgColor="#ffffff" fgColor="#000000" className="w-[min(280px,70vw)] h-auto" />
      </button>
      <p className="flex items-center gap-2 text-[13px] text-muted num" aria-live="off">
        {frames.count > 1 && (paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />)}
        <QrCode size={13} aria-hidden="true" />
        {frames.count > 1
          ? t("wallet.psbt.qrFrames", { n: (shown % frames.count) + 1, of: frames.count, defaultValue: "Frame {{n}} of {{of}}, tap to pause" })
          : t("wallet.psbt.qrSingle", { defaultValue: "One QR code" })}
      </p>
    </div>
  );
}
