"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTranslation } from "react-i18next";
import { motion, AnimatePresence } from "motion/react";
import { ChevronDown, Menu, X } from "lucide-react";
import { ConnectionBadge } from "@/components/ConnectionBadge";
import { ApiSettings } from "@/components/ApiSettings";
import { useDevMode } from "@/hooks/useDevMode";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { PrivacyNotice } from "./PrivacyNotice";
import { navItems, moreNavItems, isNavActive, graphHref, type NavItem } from "./nav";
import { useViewHash } from "./useLocationHash";
import { setHash } from "@/lib/hash-nav";
import { PayjoinPill } from "@/components/wallet/payjoin/PayjoinPill";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bitcoin";

export function SiteHeader() {
  const { t } = useTranslation();
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  // Over the connect sheet the Graph link keeps the shown tx
  const hash = useViewHash();
  const { devMode, toggleDevMode } = useDevMode();
  const [open, setOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);
  const clicks = useRef(0);
  const clickTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Keeps Tab inside bar + sheet while open, and returns focus to the toggle on close.
  useFocusTrap(headerRef, open);

  // Publish the header's live height (bar + privacy notice) for sticky elements below it.
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty("--header-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty("--header-h"); };
  }, []);

  useEffect(() => () => clearTimeout(clickTimer.current), []);

  useEffect(() => {
    if (!open) return;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const mq = window.matchMedia("(min-width: 768px)");
    const onWide = () => { if (mq.matches) setOpen(false); };
    document.addEventListener("keydown", onKey);
    mq.addEventListener("change", onWide);
    return () => {
      document.body.style.overflow = "";
      document.removeEventListener("keydown", onKey);
      mq.removeEventListener("change", onWide);
    };
  }, [open]);

  const onLogo = () => {
    // 5 rapid clicks (within 2s) toggle dev mode; otherwise go home and reset any scan.
    clicks.current++;
    if (clicks.current >= 5) {
      toggleDevMode();
      clicks.current = 0;
    } else if (window.location.pathname !== "/") {
      router.push("/");
    } else {
      setHash("");
    }
    setOpen(false);
    clearTimeout(clickTimer.current);
    clickTimer.current = setTimeout(() => { clicks.current = 0; }, 2000);
  };

  const navLabel = (key: string, label: string) => t(key, { defaultValue: label });
  // Scan on the scanner itself: back to an empty scan box (a shown result goes), like the logo
  const onScanLink = (e: MouseEvent) => {
    if (pathname !== "/") return;
    e.preventDefault();
    setHash("");
  };
  const hrefFor = (href: string) => (href === "/graph/" ? graphHref(pathname, hash) : href);
  // The graph explorer ships analysis code (heuristics, entity data): prefetch it on
  // intent (hover/focus/touch) instead of on every page view.
  const prefetchProps = (href: string) => {
    if (href !== "/graph/") return {};
    const warm = () => router.prefetch(href);
    return { prefetch: false, onMouseEnter: warm, onFocus: warm, onTouchStart: warm };
  };

  return (
    <header
      ref={headerRef}
      className="sticky top-0 z-40 border-b border-hairline bg-background/75 backdrop-blur-md"
      style={{ paddingTop: "env(safe-area-inset-top)" }}
    >
      <div className="mx-auto max-w-[1360px] h-14 lg:h-16 flex items-center gap-4 lg:gap-8 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] sm:px-6 lg:px-8">
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onLogo}
            aria-label={t("common.homeLink", { defaultValue: "am-i.exposed home" })}
            className={`rounded-md text-[17px] font-semibold tracking-tight text-foreground select-none whitespace-nowrap cursor-pointer hover:opacity-80 transition-opacity ${FOCUS}`}
          >
            am-i.<span className="text-bitcoin">exposed</span>
          </button>
          {devMode && (
            <span className="rounded px-1.5 py-px font-mono text-[10px] font-semibold text-severity-medium bg-severity-medium/15">DEV</span>
          )}
        </div>

        <nav aria-label={t("common.mainNavigation", { defaultValue: "Main navigation" })} className="hidden md:flex items-center gap-0.5 min-w-0">
          {navItems().map((item) => {
            const active = isNavActive(item.href, pathname);
            return (
              <Link
                key={item.href}
                href={hrefFor(item.href)}
                {...prefetchProps(item.href)}
                aria-current={active ? "page" : undefined}
                onClick={item.href === "/" ? onScanLink : undefined}
                className={`relative whitespace-nowrap rounded-lg px-2 lg:px-3 py-2 text-[14px] transition-colors ${FOCUS} ${
                  active ? "text-foreground" : "text-muted hover:text-foreground"
                }`}
              >
                {navLabel(item.key, item.label)}
                {active && (
                  <motion.span
                    layoutId="nav-active"
                    aria-hidden="true"
                    className="absolute left-2 right-2 lg:left-3 lg:right-3 -bottom-[11px] lg:-bottom-[15px] h-px bg-bitcoin"
                    transition={{ type: "spring", stiffness: 420, damping: 36 }}
                  />
                )}
              </Link>
            );
          })}
          <MoreMenu items={moreNavItems()} pathname={pathname} label={navLabel} />
        </nav>

        <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
          <PayjoinPill />
          <ConnectionBadge />
          <ApiSettings />
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-label={open ? t("common.closeMenu", { defaultValue: "Close menu" }) : t("common.openMenu", { defaultValue: "Open menu" })}
            aria-expanded={open}
            aria-controls="mobile-nav"
            className={`md:hidden -mr-2 inline-flex size-11 items-center justify-center rounded-lg text-muted hover:text-foreground transition-colors cursor-pointer ${FOCUS}`}
          >
            {open ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
      </div>

      {/* md+ keeps the one-line notice in the sticky bar; phones render it in flow (root layout) so it never covers content. */}
      <div className="hidden md:block"><PrivacyNotice /></div>

      <AnimatePresence>
        {open && (
          <motion.nav
            key="mobile-nav"
            id="mobile-nav"
            aria-label={t("common.mobileNavigation", { defaultValue: "Mobile navigation" })}
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.18, ease: "easeOut" }}
            className="md:hidden absolute inset-x-0 top-full h-[calc(100dvh-100%)] overflow-y-auto overscroll-contain border-t border-hairline bg-background px-4 pt-2"
            style={{ paddingBottom: "max(1.5rem, env(safe-area-inset-bottom))" }}
          >
            <ul className="divide-y divide-hairline">
              {[...navItems(), ...moreNavItems()].map((item) => {
                const active = isNavActive(item.href, pathname);
                return (
                  <li key={item.href}>
                    <Link
                      href={hrefFor(item.href)}
                      {...prefetchProps(item.href)}
                      onClick={(e) => { setOpen(false); if (item.href === "/") onScanLink(e); }}
                      aria-current={active ? "page" : undefined}
                      className={`flex min-h-14 items-center justify-between rounded-md text-[20px] tracking-tight ${FOCUS} ${
                        active ? "text-foreground" : "text-muted"
                      }`}
                    >
                      {navLabel(item.key, item.label)}
                      {active && <span className="size-1.5 rounded-full bg-bitcoin" aria-hidden="true" />}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </motion.nav>
        )}
      </AnimatePresence>
    </header>
  );
}

/** Desktop bar: the secondary pages (Guide, Install, About, Tutorial) behind "More". */
function MoreMenu({ items, pathname, label }: { items: readonly NavItem[]; pathname: string; label: (key: string, label: string) => string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const active = items.some((i) => isNavActive(i.href, pathname));
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); buttonRef.current?.focus(); } };
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("pointerdown", onDown); };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button
        ref={buttonRef}
        type="button"
        data-testid="nav-more"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="true"
        className={`inline-flex items-center gap-1 whitespace-nowrap rounded-lg px-2 lg:px-3 py-2 text-[14px] transition-colors cursor-pointer ${FOCUS} ${active ? "text-foreground" : "text-muted hover:text-foreground"}`}
      >
        {t("common.more", { defaultValue: "More" })}
        <ChevronDown size={14} aria-hidden="true" className={`transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <ul className="absolute left-0 top-full mt-2 z-50 w-48 rounded-xl border border-hairline-strong bg-surface-float shadow-(--shadow-pop) p-2">
          {items.map((item) => {
            const current = isNavActive(item.href, pathname);
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  onClick={() => setOpen(false)}
                  aria-current={current ? "page" : undefined}
                  className={`flex items-center justify-between rounded-lg px-3 min-h-[40px] text-[14px] hover:bg-surface-inset ${FOCUS} ${current ? "text-foreground" : "text-muted hover:text-foreground"}`}
                >
                  {label(item.key, item.label)}
                  {current && <span className="size-1.5 rounded-full bg-bitcoin" aria-hidden="true" />}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
