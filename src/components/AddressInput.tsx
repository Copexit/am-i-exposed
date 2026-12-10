"use client";

import { useState, useRef, useCallback, useEffect, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { motion, useMotionValue, useSpring } from "motion/react";
import { ArrowRight } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import { detectInputType, cleanInput, payjoinOptsFor, type ScanOptions } from "@/lib/analysis/detect-input";
import { useAddressAutocomplete } from "@/hooks/useAddressAutocomplete";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { useTheme } from "@/hooks/useTheme";
import { COLORS, HUES, hexToRgba } from "@/lib/palette";
import { Spinner } from "./ui/Spinner";
import { InputExtras, useFileDrop } from "./InputExtras";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

function InputTypeHint({ value, network }: { value: string; network: BitcoinNetwork }) {
  const { t } = useTranslation();
  const type = detectInputType(value, network);
  if (type === "invalid") return null;

  const label = type === "txid"
    ? t("input.detectedTxid", { defaultValue: "Transaction ID" })
    : type === "xpub"
      ? t("input.detectedXpub", { defaultValue: "Extended public key (wallet)" })
      : type === "psbt"
        ? t("input.detectedPsbt", { defaultValue: "PSBT (unsigned transaction)" })
        : type === "rawtx"
          ? t("input.detectedRawTx", { defaultValue: "Raw transaction" })
          : t("input.detectedAddress", { defaultValue: "Bitcoin address" });
  return (
    <p className="text-muted text-sm mt-1.5 text-center">
      {t("input.detected", { defaultValue: "Detected:" })}{" "}
      <span className="text-muted">{label}</span>
    </p>
  );
}

interface AddressInputProps {
  onSubmit: (input: string, opts?: ScanOptions) => void;
  isLoading: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  /** Placeholder override (e.g. a shorter one that fits a phone). */
  placeholder?: string;
}

export function AddressInput({ onSubmit, isLoading, inputRef: externalRef, placeholder: placeholderOverride }: AddressInputProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pasteSuccess, setPasteSuccess] = useState(false);
  const pasteTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(pasteTimerRef.current), []);
  const internalRef = useRef<HTMLInputElement>(null);
  const inputRef = externalRef ?? internalRef;
  const { network } = useNetwork();
  const { theme } = useTheme();
  const isLight = theme === "light";
  const {
    suggestions, selectedIndex, isOpen,
    fetchSuggestions, close: closeSuggestions, selectIndex, moveSelection, getSelected,
  } = useAddressAutocomplete();
  const dropdownRef = useRef<HTMLUListElement>(null);

  // Magnetic button effect
  const magnetX = useMotionValue(0);
  const magnetY = useMotionValue(0);
  const springX = useSpring(magnetX, { stiffness: 150, damping: 15 });
  const springY = useSpring(magnetY, { stiffness: 150, damping: 15 });
  const buttonRef = useRef<HTMLButtonElement>(null);

  const handleButtonMouseMove = useCallback((e: React.MouseEvent) => {
    // Only on pointer devices (not touch)
    if (!window.matchMedia("(pointer: fine)").matches) return;
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    magnetX.set((e.clientX - centerX) * 0.2);
    magnetY.set((e.clientY - centerY) * 0.2);
  }, [magnetX, magnetY]);

  const handleButtonMouseLeave = useCallback(() => {
    magnetX.set(0);
    magnetY.set(0);
  }, [magnetX, magnetY]);

  // One-shot claim from a pasted link; the paste timer submits the cleaned txid, not the link
  const pendingPj = useRef<ScanOptions | undefined>(undefined);

  const submit = useCallback(
    (raw: string) => {
      const opts = pendingPj.current ?? payjoinOptsFor(raw, cleanInput(raw));
      pendingPj.current = undefined;
      const cleaned = cleanInput(raw);
      if (!cleaned) return;
      const type = detectInputType(cleaned, network);
      if (type === "invalid") {
        setError(
          t("input.errorInvalid", { defaultValue: "That doesn't look like an address, txid, xpub, PSBT or raw transaction. Check and try again." }),
        );
        return;
      }
      setError(null);
      setValue(cleaned);
      onSubmit(cleaned, opts);
    },
    [onSubmit, network, t],
  );

  const fileDrop = useFileDrop(submit, setError);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    submit(value);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text");
    if (pasted) {
      const cleaned = cleanInput(pasted.trim());
      if (!cleaned) return;
      const claim = payjoinOptsFor(pasted, cleaned);
      const type = detectInputType(cleaned, network);
      if (type !== "invalid") {
        e.preventDefault();
        pendingPj.current = claim;
        setValue(cleaned);
        closeSuggestions();
        setPasteSuccess(true);
        clearTimeout(pasteTimerRef.current);
        pasteTimerRef.current = setTimeout(() => {
          setPasteSuccess(false);
          submit(cleaned);
        }, 300);
      }
    }
  };

  const placeholder = placeholderOverride ?? t("home.placeholder", { defaultValue: "Address, txid, xpub, descriptor, PSBT or raw tx" });
  const buttonLabel = t("input.buttonScan", { defaultValue: "Scan" });

  return (
    <form onSubmit={handleSubmit} className="w-full max-w-3xl">
      <div
        className={`relative group rounded-xl ${fileDrop.dragging ? "ring-2 ring-bitcoin/40" : ""}`}
        onDragOver={fileDrop.onDragOver}
        onDragLeave={fileDrop.onDragLeave}
        onDrop={fileDrop.onDrop}
      >
        {/* Ambient glow behind input */}
        <div className="absolute -inset-2 opacity-30 group-focus-within:opacity-60 transition-opacity duration-500 pointer-events-none blur-2xl">
          <div className="absolute inset-0 rounded-2xl overflow-hidden">
            <SpinningConic
              background={isLight
                ? `conic-gradient(${hexToRgba(HUES.violet400, 0.15)}, ${hexToRgba(HUES.amber400, 0.15)}, ${hexToRgba(HUES.blue300, 0.15)}, ${hexToRgba(HUES.violet400, 0.15)})`
                : `conic-gradient(${hexToRgba(HUES.violet500, 0.3)}, ${hexToRgba(COLORS.bitcoin, 0.3)}, ${hexToRgba(HUES.blue500, 0.3)}, ${hexToRgba(HUES.violet500, 0.3)})`}
            />
          </div>
        </div>
        {/* Animated border wrapper */}
        <div
          className="relative rounded-xl p-px overflow-hidden"
          style={pasteSuccess ? { background: "var(--success)" } : undefined}
        >
          {!pasteSuccess && (
            <SpinningConic
              background={isLight
                ? `conic-gradient(var(--card-border), ${hexToRgba(HUES.amber400, 0.3)}, ${hexToRgba(HUES.violet400, 0.25)}, ${hexToRgba(HUES.blue300, 0.25)}, var(--card-border))`
                : `conic-gradient(var(--card-border), ${hexToRgba(COLORS.bitcoin, 0.4)}, ${hexToRgba(HUES.violet500, 0.3)}, ${hexToRgba(HUES.blue500, 0.3)}, var(--card-border))`}
            />
          )}
          <input
            data-testid="address-input"
            id="main-input"
            ref={inputRef}
            type="text"
            value={value}
            onChange={(e) => {
              const v = e.target.value;
              setValue(v);
              pendingPj.current = undefined;
              setError(null);
              fetchSuggestions(v);
              // Cancel any pending paste-to-submit timer if user edits the input
              if (pasteTimerRef.current) {
                clearTimeout(pasteTimerRef.current);
                setPasteSuccess(false);
              }
            }}
            onKeyDown={(e) => {
              if (!isOpen) return;
              if (e.key === "ArrowDown") { e.preventDefault(); moveSelection(1); }
              else if (e.key === "ArrowUp") { e.preventDefault(); moveSelection(-1); }
              else if (e.key === "Enter" && selectedIndex >= 0) {
                e.preventDefault();
                const addr = getSelected();
                if (addr) { setValue(addr); closeSuggestions(); submit(addr); }
              }
              else if (e.key === "Escape") { closeSuggestions(); }
            }}
            onBlur={() => {
              // Delay close so click on suggestion registers first
              setTimeout(closeSuggestions, 150);
            }}
            onPaste={handlePaste}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            // Phones: focusing opens the keyboard over the history and examples
            autoFocus={!IS_MOBILE_APP}
            role="combobox"
            aria-label={placeholder}
            aria-describedby={error ? "input-error" : undefined}
            aria-expanded={isOpen}
            aria-controls={isOpen ? "address-suggestions" : undefined}
            aria-activedescendant={selectedIndex >= 0 ? `suggestion-${selectedIndex}` : undefined}
            className="relative w-full glass rounded-[11px] pl-4 pr-40 sm:pl-5 sm:pr-60 py-4
              font-mono text-sm sm:text-base text-foreground placeholder:text-muted/70
              focus:shadow-[0_0_20px_--alpha(var(--color-bitcoin)/20%)]
              transition-all duration-200 border-0
              focus-visible:outline-2 focus-visible:outline-bitcoin/50"
          />
        </div>
        <div data-testid="input-actions" className="absolute right-3 top-1/2 -translate-y-1/2 z-10 flex items-center gap-1">
          <InputExtras wallet onPayload={submit} onError={setError} />
          {isLoading ? (
            <Spinner />
          ) : (
            <motion.button
              data-testid="scan-button"
              ref={buttonRef}
              type="submit"
              disabled={!value.trim()}
              onMouseMove={handleButtonMouseMove}
              onMouseLeave={handleButtonMouseLeave}
              style={{ background: "var(--bitcoin-gradient)", x: springX, y: springY, boxShadow: isLight ? `0 2px 8px ${hexToRgba(COLORS.bitcoin, 0.3)}` : undefined }}
              aria-label={buttonLabel}
              className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] sm:px-5 py-2 text-black font-semibold text-sm sm:text-base rounded-lg
                hover:brightness-110 transition-[filter] duration-150 disabled:opacity-30
                disabled:cursor-not-allowed cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none"
            >
              <ArrowRight size={18} aria-hidden="true" className="sm:hidden" />
              <span className="hidden sm:inline">{buttonLabel}</span>
            </motion.button>
          )}
        </div>
        {/* Autocomplete dropdown (address prefix or entity name) */}
        {isOpen && suggestions.length > 0 && (
          <ul
            id="address-suggestions"
            ref={dropdownRef}
            role="listbox"
            className="absolute left-0 right-0 top-full mt-1 z-50 rounded-lg border border-card-border
              bg-surface-elevated/95 backdrop-blur-lg shadow-xl overflow-hidden"
          >
            {suggestions.map((s, i) => (
              <li
                key={`${s.value}-${i}`}
                id={`suggestion-${i}`}
                role="option"
                aria-selected={i === selectedIndex}
                onMouseDown={(e) => {
                  e.preventDefault();
                  setValue(s.value);
                  closeSuggestions();
                  submit(s.value);
                }}
                onMouseEnter={() => selectIndex(i)}
                className={`px-4 py-2.5 cursor-pointer transition-colors text-left
                  ${i === selectedIndex ? "bg-bitcoin/15 text-foreground" : "text-muted hover:bg-surface-inset hover:text-foreground"}`}
              >
                {s.type === "entity" ? (
                  <div className="flex flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-foreground font-semibold text-xs sm:text-sm">{s.entityName}</span>
                      <span className="text-muted/60 text-[10px]">{s.category}</span>
                    </div>
                    <span className="font-mono text-[11px] text-muted/70 truncate">
                      {s.value}
                    </span>
                  </div>
                ) : (
                  <span className="font-mono text-xs sm:text-sm">
                    <span className="text-bitcoin">{s.value.slice(0, value.trim().length)}</span>
                    <span>{s.value.slice(value.trim().length)}</span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      {error && (
        <p data-testid="input-error" id="input-error" role="alert" className="text-danger text-sm mt-2 text-center">
          {error}
        </p>
      )}
      {!error && value.trim().length > 10 && (
        <InputTypeHint value={value.trim()} network={network} />
      )}
    </form>
  );
}

/**
 * A conic gradient turning behind its clipping parent. Rotating a square
 * larger than the parent's diagonal draws the same rays as animating the
 * gradient's start angle, but as a transform it runs on the compositor: no
 * style, paint or backdrop-blur work on the main thread every frame.
 */
function SpinningConic({ background }: { background: string }) {
  return (
    <div
      aria-hidden="true"
      className="absolute left-1/2 top-1/2 w-[150%] aspect-square -translate-x-1/2 -translate-y-1/2 pointer-events-none"
    >
      <div className="size-full animate-[spin_4s_linear_infinite] will-change-transform" style={{ background }} />
    </div>
  );
}
