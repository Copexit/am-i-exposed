"use client";

import { useId, useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { motion } from "motion/react";
import type { PayjoinView } from "@/lib/view/payjoin-claim";

/** CSS color per claimed party ("s" sender, "r" recipient). */
export const PARTY_VAR = { s: "var(--party-a)", r: "var(--party-b)" } as const;

/** The color switch between views, shared by the stage, its rows and the card. */
export const PARTY_EASE = "450ms cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * Two-option segmented control: "Clear view" | "Everyone else's view".
 * The selected pill slides between the options (an instant swap with reduced motion).
 * Arrow keys, Home and End move the selection (roving tabindex). Without `idBase` there are
 * no panels to control (the fullscreen header), so it is a radio group instead of tabs.
 */
export function PayjoinViewSwitch({ view, onChange, className = "", idBase }: { view: PayjoinView; onChange: (v: PayjoinView) => void; className?: string; /** Tab ids `${idBase}-tab-${v}`, panels `${idBase}-panel-${v}`. */ idBase?: string }) {
  const { t } = useTranslation();
  const pill = useId();
  const refs = useRef<Partial<Record<PayjoinView, HTMLButtonElement | null>>>({});
  const options: { v: PayjoinView; label: string; dot: string }[] = [
    { v: "clear", label: t("results.payjoin.viewClear", { defaultValue: "Clear view" }), dot: `linear-gradient(90deg, ${PARTY_VAR.s} 50%, ${PARTY_VAR.r} 50%)` },
    { v: "outsider", label: t("results.payjoin.viewOutsider", { defaultValue: "Everyone else's view" }), dot: "var(--muted)" },
  ];
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const i = options.findIndex((o) => o.v === view);
    const n = options.length;
    const next =
      e.key === "ArrowRight" || (!idBase && e.key === "ArrowDown") ? options[(i + 1) % n]
      : e.key === "ArrowLeft" || (!idBase && e.key === "ArrowUp") ? options[(i - 1 + n) % n]
      : e.key === "Home" ? options[0]
      : e.key === "End" ? options[n - 1]
      : undefined;
    if (!next) return;
    e.preventDefault();
    onChange(next.v);
    refs.current[next.v]?.focus();
  };
  return (
    <div role={idBase ? "tablist" : "radiogroup"} onKeyDown={onKeyDown} aria-label={t("results.payjoin.viewSwitch", { defaultValue: "Payjoin view" })} className={`flex gap-1 rounded-lg bg-surface-inset p-1 print:hidden ${className}`}>
      {options.map(({ v, label, dot }) => {
        const on = view === v;
        return (
          <button
            key={v}
            ref={(el) => { refs.current[v] = el; }}
            type="button"
            role={idBase ? "tab" : "radio"}
            id={idBase && `${idBase}-tab-${v}`}
            aria-controls={idBase && `${idBase}-panel-${v}`}
            aria-selected={idBase ? on : undefined}
            aria-checked={idBase ? undefined : on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(v)}
            className={`relative flex-1 inline-flex items-center justify-center gap-1.5 h-11 sm:h-8 px-3 rounded-md text-[12px] whitespace-nowrap cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-bitcoin ${on ? "text-foreground" : "text-muted hover:text-foreground"}`}
          >
            {on && (
              <motion.span
                layoutId={pill}
                aria-hidden="true"
                className="absolute inset-0 rounded-md bg-surface-2 shadow-(--shadow-card)"
                transition={{ type: "spring", stiffness: 520, damping: 40 }}
              />
            )}
            <span aria-hidden="true" className="relative z-10 size-2 rounded-full" style={{ background: dot, opacity: on ? 1 : 0.55, transition: `opacity ${PARTY_EASE}` }} />
            <span className="relative z-10">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
