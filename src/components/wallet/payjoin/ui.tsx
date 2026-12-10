import type { ReactNode } from "react";

export const PRIMARY = "inline-flex items-center justify-center gap-2 h-11 px-5 rounded-lg bg-bitcoin/90 hover:bg-bitcoin text-black font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bitcoin";
export const SECONDARY = "inline-flex items-center justify-center gap-2 h-11 px-4 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer disabled:opacity-50 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bitcoin";
export const GHOST = "inline-flex items-center justify-center h-11 px-4 rounded-lg text-muted hover:text-foreground cursor-pointer disabled:opacity-50 disabled:cursor-default";

/** Each step's heading: the dialog moves focus here when the step changes. */
export function StepHeading({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="space-y-1">
      <h3 data-step-heading tabIndex={-1} className="text-[17px] font-semibold tracking-tight text-foreground text-balance outline-none">{children}</h3>
      {sub && <p className="text-[13px] text-muted leading-relaxed max-w-[62ch]">{sub}</p>}
    </div>
  );
}

/** Time left or passed, as m:ss (h:mm:ss past an hour). */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

export function when(ms: number, lang: string): string {
  return new Date(ms).toLocaleString(lang, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}
