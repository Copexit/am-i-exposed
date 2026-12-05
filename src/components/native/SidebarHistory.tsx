"use client";

import { useTranslation } from "react-i18next";
import { useRecentScans } from "@/hooks/useRecentScans";
import { useBookmarks } from "@/hooks/useBookmarks";
import { gradeColor, truncateId } from "@/lib/constants";

interface Item {
  input: string;
  type: "txid" | "address";
  grade: string;
  label?: string;
}

/**
 * Recent scans and bookmarks in the desktop sidebar: one click from any
 * screen. Transactions and addresses only: wallet bookmarks (a key) open from
 * the Scan screen, so no key ever goes into a URL.
 */
export function SidebarHistory({ onOpen }: { onOpen: (type: "txid" | "address", input: string) => void }) {
  const { t } = useTranslation();
  const { scans } = useRecentScans();
  const { bookmarks } = useBookmarks();
  const saved = bookmarks.filter((b): b is typeof b & Item => b.type === "txid" || b.type === "address").slice(0, 8);
  if (scans.length === 0 && saved.length === 0) return null;
  return (
    <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-2 space-y-3">
      <Group title={t("native.sidebar.bookmarks", { defaultValue: "Bookmarks" })} items={saved} onOpen={onOpen} />
      <Group title={t("native.sidebar.recent", { defaultValue: "Recent" })} items={scans} onOpen={onOpen} />
    </div>
  );
}

function Group({ title, items, onOpen }: { title: string; items: Item[]; onOpen: (type: "txid" | "address", input: string) => void }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h2 className="px-2 pb-1 text-[10px] font-medium uppercase tracking-wider text-faint">{title}</h2>
      <ul className="space-y-px">
        {items.map((it) => (
          <li key={it.input}>
            <button
              type="button"
              onClick={() => onOpen(it.type, it.input)}
              title={it.input}
              className="w-full flex items-center gap-2 rounded-md px-2 py-1 text-left text-[12px] text-muted hover:bg-surface-inset hover:text-foreground"
            >
              <span className={`w-6 shrink-0 font-bold ${gradeColor(it.grade)}`}>{it.grade}</span>
              <span className={`truncate ${it.label ? "" : "num"}`}>{it.label || truncateId(it.input)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
