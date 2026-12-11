"use client";

import { useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { PageShell } from "@/components/PageShell";
import { PageCta } from "@/components/PageCta";
import { KnowledgeTabBar } from "@/components/KnowledgeTabBar";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "motion/react";
import { FAQ_ITEMS, FAQ_DEFAULTS as DEFAULTS } from "@/data/faq";

export function FaqPage() {
  const { t } = useTranslation();
  const [open, setOpen] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const toggle = (id: string) => setOpen((prev) => (prev === id ? null : id));

  const filteredItems = search.trim()
    ? FAQ_ITEMS.filter((item) => {
        const q = search.toLowerCase();
        const question = t(item.qKey, { defaultValue: DEFAULTS[item.qKey] }).toLowerCase();
        const answer = t(item.aKey, { defaultValue: DEFAULTS[item.aKey] }).toLowerCase();
        return question.includes(q) || answer.includes(q);
      })
    : FAQ_ITEMS;

  return (
    <PageShell>
        <KnowledgeTabBar />

        {/* Title */}
        <div className="space-y-3">
          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-foreground">
            {t("faq.title", { defaultValue: "Frequently Asked Questions" })}
          </h1>
          <p className="text-muted text-lg leading-relaxed max-w-2xl">
            {t("faq.subtitle", { defaultValue: "Common questions about Bitcoin privacy and how am-i.exposed works." })}
          </p>
        </div>

        {/* Search box */}
        <div className="relative">
          <Search size={16} aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("faq.searchPlaceholder", { defaultValue: "Search questions..." })}
            className={`w-full pl-9 ${search ? "pr-24" : "pr-4"} py-2.5 rounded-lg bg-surface-inset border border-card-border text-sm text-foreground placeholder:text-muted/70 focus:outline-none focus:border-bitcoin/50 transition-colors`}
            aria-label={t("faq.searchLabel", { defaultValue: "Search FAQ" })}
          />
          {search && (
            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">
              {filteredItems.length} {t("faq.results", { defaultValue: "results" })}
            </span>
          )}
        </div>

        {/* FAQ accordion */}
        <div className="space-y-3">
          {filteredItems.map((item) => (
            <div
              key={item.id}
              id={item.id}
              className="rounded-xl border border-card-border bg-surface-elevated/50 overflow-hidden"
            >
              <button
                id={`faq-trigger-${item.id}`}
                onClick={() => toggle(item.id)}
                aria-expanded={open === item.id}
                aria-controls={`faq-panel-${item.id}`}
                className="w-full flex items-center justify-between gap-4 px-5 py-4 text-left cursor-pointer min-h-[44px] rounded-lg hover:bg-surface-elevated transition-colors"
              >
                <span className="text-sm font-medium text-foreground leading-relaxed">
                  {t(item.qKey, { defaultValue: DEFAULTS[item.qKey] })}
                </span>
                <ChevronDown
                  size={16}
                  className={`shrink-0 text-muted transition-transform duration-200 ${open === item.id ? "rotate-180" : ""}`}
                />
              </button>
              <AnimatePresence>
                {open === item.id && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: "auto", opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className="overflow-hidden"
                  >
                    <div id={`faq-panel-${item.id}`} role="region" aria-labelledby={`faq-trigger-${item.id}`} className="px-5 pb-4 text-sm text-muted leading-relaxed space-y-3">
                      {t(item.aKey, { defaultValue: DEFAULTS[item.aKey] }).split("\n\n").map((para: string, i: number) => (
                        <p key={i}>{para}</p>
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          ))}
        </div>

        <PageCta
          text={t("faq.cta", { defaultValue: "Still have questions? Check the methodology or scan a transaction to see for yourself." })}
          scanLabel={t("faq.scanNow", { defaultValue: "Scan now" })}
        />
    </PageShell>
  );
}
