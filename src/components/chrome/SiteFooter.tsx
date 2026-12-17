"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Github } from "lucide-react";
import { useTranslation } from "react-i18next";
import { VIDEOS_ENABLED } from "@/lib/media/videos-enabled";

const LINK = "inline-flex items-center gap-1.5 py-2 text-muted hover:text-foreground transition-colors rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bitcoin";

export function SiteFooter() {
  const { t } = useTranslation();
  const pathname = usePathname() ?? "/";

  // Graph page is full-screen, no footer
  if (/^\/graph\/?$/.test(pathname)) return null;

  const ext = { target: "_blank", rel: "noopener noreferrer" } as const;

  return (
    <footer className="mt-16 border-t border-hairline">
      <div
        className="mx-auto max-w-[1360px] px-4 sm:px-6 lg:px-8 pt-8 flex flex-col gap-6 md:flex-row md:items-end md:justify-between"
        style={{ paddingBottom: "max(2rem, env(safe-area-inset-bottom))" }}
      >
        <div className="space-y-1.5">
          <p className="text-[15px] font-semibold tracking-tight text-foreground">
            am-i.<span className="text-bitcoin">exposed</span>
          </p>
          <p className="text-[13px] text-muted">
            {t("common.tagline", { defaultValue: "Your privacy. Diagnosed." })}{" "}
            <span className="text-faint">{t("common.by", { defaultValue: "by" })}</span>{" "}
            <a href="https://github.com/copexit" {...ext} className="text-muted hover:text-foreground transition-colors">Copexit</a>
            {" "}&{" "}
            <a href="https://x.com/multicripto" {...ext} className="text-muted hover:text-foreground transition-colors">Arkad</a>
          </p>
        </div>

        <nav
          aria-label={t("common.footerNavigation", { defaultValue: "Footer navigation" })}
          className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px]"
        >
          <Link href="/observatory/" className={LINK}>{t("observatory.pageTitle", { defaultValue: "Privacy Observatory" })}</Link>
          <Link href="/observatory/wabisabi/" className={LINK}>{t("observatory.tabs.wabisabi", { defaultValue: "WabiSabi (Wasabi)" })}</Link>
          <Link href="/observatory/whirlpool/" className={LINK}>{t("observatory.tabs.whirlpool", { defaultValue: "Whirlpool (Ashigaru)" })}</Link>
          <Link href="/observatory/payjoin/" className={LINK}>{t("observatory.tabs.payjoin", { defaultValue: "Payjoin" })}</Link>
          <Link href="/observatory/p2p/" className={LINK}>{t("observatory.tabs.p2p", { defaultValue: "P2P markets" })}</Link>
          <Link href="/guide/labeling/" className={LINK}>{t("guide.toc.labeling", { defaultValue: "Labeling recommendations" })}</Link>
          <Link href="/guide/spending/" className={LINK}>{t("guide.toc.checklist", { defaultValue: "Spending checklist" })}</Link>
          <Link href="/install/#node" className={LINK}>{t("common.setupGuide", { defaultValue: "Setup Guide" })}</Link>
          {VIDEOS_ENABLED && <Link href="/tutorial/" className={LINK}>{t("common.tutorial", { defaultValue: "Tutorial" })}</Link>}
          <Link href="/agents/" className={LINK}>{t("common.agentsCli", { defaultValue: "Agents & CLI" })}</Link>
          <a href="https://github.com/Copexit/am-i-exposed" {...ext} className={LINK}>
            <Github size={14} aria-hidden="true" />
            GitHub
          </a>
          {process.env.NEXT_PUBLIC_APP_VERSION && (
            <span className="num py-2 text-faint">v{process.env.NEXT_PUBLIC_APP_VERSION}</span>
          )}
        </nav>
      </div>
    </footer>
  );
}
