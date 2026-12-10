"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Trans, useTranslation } from "react-i18next";
import { FileUp } from "lucide-react";
import { QrScanBody } from "@/components/QrScanner";
import { readInputFile, InputFileError } from "@/lib/input/file";
import { toWalletPayload, type WalletPayloadResult } from "@/lib/connect/payload";
import type { DeviceSpec, ImportVia } from "@/lib/connect/devices";
import type { ConnectError } from "@/lib/connect/state";
import { APP_INSTALL_PATH } from "@/lib/install";
import { UsbImport } from "./UsbImport";

// Inlined per module, not imported: Turbopack folds the env checks here
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
// USB import: the desktop app only (HW_AVAILABLE in src/lib/hw)
const USB_IMPORT = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET !== "mobile";

/** The tab to show: the device's best method this platform can use (USB skipped where it is unavailable). */
export function firstAvailable(importVia: readonly ImportVia[], usb: boolean): ImportVia | null {
  return importVia.find((v) => v !== "usb" || usb) ?? null;
}

const isQr = (v: ImportVia | null) => v === "qr-ur" || v === "qr-bbqr";

export function ImportStep({ spec, method, error, onMethod, onImported, onFileError }: {
  spec: DeviceSpec;
  /** From the reducer, platform-blind: may be "usb" where USB is unavailable */
  method: ImportVia | null;
  error: ConnectError | null;
  onMethod: (via: ImportVia) => void;
  onImported: (result: WalletPayloadResult) => void;
  onFileError: (error: "file-too-large" | "file-unreadable") => void;
}) {
  const { t } = useTranslation();
  const fileRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [scanKey, setScanKey] = useState(0);
  // The scanner ended (result, Cancel, or a cancelled native scan): unmounted until "Scan again"
  const [scanStopped, setScanStopped] = useState(false);
  const [dragging, setDragging] = useState(false);

  // Web: USB stays visible but inert, with the line saying why. Android app: no USB tab.
  const tabs = spec.importVia.filter((v) => v !== "usb" || USB_IMPORT || !IS_NATIVE);
  const selected = method && (method !== "usb" || USB_IMPORT) ? method : firstAvailable(spec.importVia, USB_IMPORT);
  const usbLine = !USB_IMPORT && !IS_NATIVE && spec.importVia.includes("usb");

  const submit = (input: string) => {
    const result = toWalletPayload(input);
    // A refused paste may be a private key: it does not stay on screen
    if (result.kind === "invalid") setText("");
    onImported(result);
  };

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      submit(await readInputFile(file));
    } catch (err) {
      const reason = err instanceof InputFileError ? err.reason : "unreadable";
      if (reason === "multisig") onImported({ kind: "multisig" });
      else onFileError(reason === "too-large" ? "file-too-large" : "file-unreadable");
    }
  };

  const label = (v: ImportVia) => {
    switch (v) {
      case "qr-ur":
      case "qr-bbqr": return t("connect.tab.qr", { defaultValue: "Scan QR" });
      case "file": return t("connect.tab.file", { defaultValue: "Load file" });
      case "usb": return t("connect.tab.usb", { defaultValue: "USB" });
      case "paste": return t("connect.tab.paste", { defaultValue: "Paste" });
    }
  };

  const errorText = {
    multisig: t("connect.error.multisig", { defaultValue: "Multisig wallets are not supported yet. Single-signature wallets only, for now." }),
    transaction: t("connect.error.transaction", { defaultValue: "This looks like a transaction. Scan it from the main field instead." }),
    invalid: t("connect.error.invalid", { defaultValue: "This is not a wallet export. Expected an xpub, a descriptor, or a wallet file." }),
    "file-too-large": t("input.errorFileTooLarge", { defaultValue: "That file is larger than 2 MB." }),
    "file-unreadable": t("input.errorFileUnreadable", { defaultValue: "That file could not be read." }),
  } satisfies Record<ConnectError, string>;

  const button = "inline-flex items-center justify-center gap-2 min-h-[44px] rounded-lg px-4 text-sm font-medium transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none";

  return (
    <div className="space-y-4">
      <ol className="list-decimal pl-5 space-y-1.5 text-[15px] leading-relaxed text-foreground marker:text-muted">
        {spec.steps.map((key) => (
          <li key={key}>
            <Trans i18nKey={key} components={{ mono: <code className="font-mono text-[13px]" /> }} />
          </li>
        ))}
      </ol>

      {tabs.length > 1 && (
        <div
          role="radiogroup"
          aria-label={t("connect.methods", { defaultValue: "Import method" })}
          className="flex gap-1 p-1 rounded-lg bg-surface-inset border border-card-border"
        >
          {tabs.map((v) => {
            const inert = v === "usb" && !USB_IMPORT;
            return (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={v === selected}
                aria-disabled={inert || undefined}
                onClick={() => { if (!inert && v !== selected) { setScanStopped(false); onMethod(v); } }}
                className={`flex-1 min-h-[44px] rounded-md px-2 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none ${
                  v === selected
                    ? "bg-surface-elevated text-foreground shadow-sm ring-1 ring-hairline-strong"
                    : inert ? "text-faint cursor-default" : "text-muted hover:text-foreground cursor-pointer"
                }`}
              >
                {label(v)}
              </button>
            );
          })}
        </div>
      )}

      {usbLine && (
        <p className="text-[13px] text-muted">
          {t("connect.usbNeedsApp", { defaultValue: "USB needs the desktop app." })}{" "}
          <Link href={APP_INSTALL_PATH} className="text-bitcoin hover:underline underline-offset-4">
            {t("connect.getApp", { defaultValue: "Get the app" })}
          </Link>
        </p>
      )}

      {isQr(selected) && !scanStopped && (
        <div className="rounded-lg border border-card-border overflow-hidden">
          <QrScanBody key={scanKey} onResult={submit} onClose={() => setScanStopped(true)} />
        </div>
      )}

      {selected === "file" && (
        <div
          className={`flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center transition-colors ${dragging ? "border-bitcoin bg-bitcoin/5" : "border-hairline-strong"}`}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); e.stopPropagation(); setDragging(true); }
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            e.stopPropagation();
            setDragging(false);
            void readFile(e.dataTransfer.files[0]);
          }}
        >
          <button type="button" onClick={() => fileRef.current?.click()} className={`${button} bg-surface-2 text-foreground hover:bg-surface-inset border border-hairline`}>
            <FileUp size={16} aria-hidden="true" />
            {t("connect.chooseFile", { defaultValue: "Choose a file" })}
          </button>
          <span className="text-[13px] text-muted">{t("connect.dropFile", { defaultValue: "or drop it here" })}</span>
          <input
            ref={fileRef}
            type="file"
            data-testid="connect-file"
            className="hidden"
            aria-hidden="true"
            tabIndex={-1}
            onChange={(e) => { void readFile(e.target.files?.[0]); e.target.value = ""; }}
          />
        </div>
      )}

      {selected === "usb" && <UsbImport usbKind={spec.usbKind} onPayload={submit} />}

      {selected === "paste" && (
        <form
          className="space-y-3"
          onSubmit={(e) => { e.preventDefault(); if (text.trim()) submit(text); }}
        >
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={t("connect.pasteTitle", { defaultValue: "Paste an xpub or descriptor" })}
            placeholder={t("connect.pasteTitle", { defaultValue: "Paste an xpub or descriptor" })}
            className="w-full resize-none rounded-lg border border-card-border bg-surface-inset px-3 py-2 font-mono text-[13px] text-foreground break-all placeholder:font-sans placeholder:text-muted/70 focus-visible:border-bitcoin/50 focus-visible:outline-none"
          />
          <button type="submit" disabled={!text.trim()} className={`${button} w-full bg-bitcoin text-black hover:bg-bitcoin/90 disabled:opacity-50 disabled:cursor-not-allowed`}>
            {t("connect.continue", { defaultValue: "Continue" })}
          </button>
        </form>
      )}

      {error && <p role="alert" className="text-sm text-severity-high">{errorText[error]}</p>}

      {isQr(selected) && scanStopped && (
        <button
          type="button"
          onClick={() => { setScanStopped(false); setScanKey((k) => k + 1); if (selected) onMethod(selected); }}
          className={`${button} bg-surface-2 text-foreground border border-hairline`}
        >
          {t("qr.scanAgain", { defaultValue: "Scan again" })}
        </button>
      )}
    </div>
  );
}
