import { VIDEOS_ENABLED } from "@/lib/media/videos-enabled";

/** Primary navigation: the tool's main uses, the same on the website and in the apps. */
const PRIMARY_NAV = [
  { href: "/", key: "native.nav.scan", label: "Scan" },
  { href: "/wallets/", key: "connect.menu.label", label: "Wallets" },
  { href: "/graph/", key: "common.graphExplorer", label: "Graph" },
  { href: "/observatory/", key: "common.observatory", label: "Observatory" },
] as const;

/** Under "More". Guide stays active across the knowledge pages. */
const MORE_NAV = [
  { href: "/guide/", key: "common.guide", label: "Guide" },
  { href: "/install/", key: "common.install", label: "Install" },
  { href: "/about/", key: "common.about", label: "About" },
] as const;

export interface NavItem { href: string; key: string; label: string }

export function navItems(): readonly NavItem[] {
  return PRIMARY_NAV;
}

/** Tutorial is appended only on builds that ship the videos. */
export function moreNavItems(): readonly NavItem[] {
  return VIDEOS_ENABLED ? [...MORE_NAV, { href: "/tutorial/", key: "common.tutorial", label: "Tutorial" }] : MORE_NAV;
}

const strip = (p: string) => p.replace(/\/+$/, "") || "/";
const KNOWLEDGE = new Set(["/guide", "/faq", "/glossary"]);

/** The page itself or one of its subroutes (/observatory/p2p/, /guide/labeling/). */
const within = (cur: string, target: string) => cur === target || (target !== "/" && cur.startsWith(`${target}/`));

export function isNavActive(href: string, pathname: string): boolean {
  const cur = strip(pathname);
  const target = strip(href);
  return target === "/guide" ? [...KNOWLEDGE].some((k) => within(cur, k)) : within(cur, target);
}

/** Graph link opens the current tx when one is loaded on the scanner. */
export function graphHref(pathname: string, hash: string): string {
  const m = strip(pathname) === "/" && hash.match(/^#tx=([a-fA-F0-9]{64})$/);
  return m ? `/graph/#txid=${m[1]}` : "/graph/";
}
