"use client";

import type { ReactNode } from "react";
import { motion } from "motion/react";
import { AlertTriangle, Check, Eye, Shield, type Server } from "lucide-react";

/** Long onion hosts shortened to stay on one line: "mempoolhqx...onion". */
export function shortHost(host: string): string {
  return host.length > 22 && host.endsWith(".onion") ? `${host.slice(0, 10)}\u2026onion` : host;
}

/**
 * The answer to both questions as one picture: this device, the Tor hop when there
 * is one, the server, and what the server learns. Updates as the choices change.
 */
export function RouteLine({
  device: Device,
  deviceLabel,
  hop,
  serverIcon: ServerIcon,
  serverLabel,
  tone,
  note,
  mono,
}: {
  device: typeof Server;
  deviceLabel: string;
  hop: string | null;
  serverIcon: typeof Server;
  serverLabel: string;
  tone: "good" | "muted" | "warn";
  /** What the server learns; omitted when the caller states it elsewhere */
  note?: string;
  /** The server label is a host name */
  mono: boolean;
}) {
  // Through Tor: a dashed line (wrapped in Tor); direct: solid, amber when the server sees the IP address
  const line = `mt-5 flex-1 min-w-2 border-t ${hop ? "border-dashed border-bitcoin/60" : tone === "warn" ? "border-severity-medium/70" : "border-hairline-strong"}`;
  const NoteIcon = tone === "good" ? Check : tone === "warn" ? AlertTriangle : Eye;
  return (
    <div className="rounded-xl border border-hairline bg-surface-inset/60 px-3 sm:px-4 pt-4 pb-3.5 space-y-3" data-testid="route-line">
      <div className="flex items-start" aria-hidden="true">
        <Hop icon={Device} label={deviceLabel} />
        <span className={line} />
        {hop && <Hop key="tor" icon={Shield} label={hop} accent appear />}
        {hop && <span className={line} />}
        <Hop icon={ServerIcon} label={serverLabel} mono={mono} />
      </div>
      {note && <p className={`flex items-start gap-2 text-xs leading-relaxed ${tone === "good" ? "text-severity-good" : tone === "warn" ? "text-foreground" : "text-muted"}`}>
        <NoteIcon size={14} className={`shrink-0 mt-px ${tone === "warn" ? "text-severity-medium" : ""}`} aria-hidden="true" />
        <span>{note}</span>
      </p>}
    </div>
  );
}

function Hop({ icon: Icon, label, accent, mono, appear }: { icon: typeof Server; label: ReactNode; accent?: boolean; mono?: boolean; appear?: boolean }) {
  return (
    <motion.span
      initial={appear ? { opacity: 0, scale: 0.85 } : false}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.18, ease: "easeOut" }}
      className="flex flex-col items-center gap-1.5 w-[28%] max-w-28 shrink-0"
    >
      <span
        className={`grid place-items-center size-10 rounded-full border ${
          accent ? "border-bitcoin/60 bg-bitcoin/10 text-bitcoin" : "border-hairline-strong bg-surface-1 text-foreground"
        }`}
      >
        <Icon size={18} />
      </span>
      <span className={`max-w-full line-clamp-2 text-center text-[11px] leading-snug text-muted text-balance ${mono ? "font-mono break-all" : ""}`}>{label}</span>
    </motion.span>
  );
}
