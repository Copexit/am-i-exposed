"use client";

import { useEffect, type KeyboardEvent } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslation } from "react-i18next";
import { PageShell } from "@/components/PageShell";
import { useNetwork } from "@/context/NetworkContext";
import { OBSERVATORY_TABS, legacyObsRedirect, obsRouteTab, useObsState, type ObservatoryTab } from "@/hooks/useObsState";
import { useLocationHash } from "@/components/chrome/useLocationHash";
import { serializeObsHash } from "@/lib/observatory/obs-hash";
import { ObservatoryPageHeader } from "@/components/observatory/ObservatoryPageHeader";
import { WabiSabiTab } from "@/components/observatory/wabisabi/WabiSabiTab";
import { P2pTab } from "@/components/observatory/p2p/P2pTab";
import { WhirlpoolTab } from "@/components/observatory/whirlpool/WhirlpoolTab";

/**
 * The Observatory. /observatory/ is the hub (WabiSabi shown); /observatory/<tab>/ preselects a tab
 * and carries its own heading. Old hub deep links (#p2p&cur=EUR) move to the tab's route.
 */
export function ObservatoryPage() {
  const { t } = useTranslation();
  const { network } = useNetwork();
  const route = obsRouteTab(usePathname());
  const [obs] = useObsState();
  const tab = obs.tab as ObservatoryTab;
  const hash = useLocationHash();
  const redirect = route ? null : legacyObsRedirect(hash);
  useEffect(() => {
    if (redirect) window.location.replace(redirect);
  }, [redirect]);

  const p2pTitle = t("observatory.p2p.pageTitle", { defaultValue: "P2P markets" });
  const heading = {
    wabisabi: {
      title: t("observatory.route.wabisabi.title", { defaultValue: "Live CoinJoin map: WabiSabi coordinators" }),
      description: t("observatory.route.wabisabi.intro", { defaultValue: "Live WabiSabi CoinJoin rounds, volume, fees and coordinator history across the public coordinators that Wasabi Wallet and compatible clients use, sourced from Wabisator." }),
    },
    whirlpool: {
      title: t("observatory.route.whirlpool.title", { defaultValue: "Whirlpool CoinJoin pools (Ashigaru)" }),
      description: t("observatory.route.whirlpool.intro", { defaultValue: "Live Whirlpool pool sizes, unspent capacity and recent mixing cycles for Ashigaru and compatible clients, sourced from whirlpoolstats.xyz." }),
    },
    p2p: {
      title: t("observatory.route.p2p.title", { defaultValue: "KYC-free bitcoin P2P offers: RoboSats, Mostro, HodlHodl" }),
      description: t("observatory.p2p.pageDescription", { defaultValue: "Live KYC-free bitcoin offers from RoboSats, Mostro and HodlHodl, fetched through a relay or Tor, never from your browser." }),
    },
  } as const;
  const header = route ? heading[route] : { title: undefined, description: undefined };

  if (network !== "mainnet") {
    return (
      <PageShell>
        <ObservatoryPageHeader showMainnetBadge={false} {...header} />
        <div className="rounded-xl border border-card-border bg-surface-elevated/50 p-6 text-muted">
          {t("observatory.mainnetOnly", {
            defaultValue:
              "Live CoinJoin data is mainnet-only. Switch to mainnet in the network selector to view it.",
          })}
        </div>
      </PageShell>
    );
  }

  // Display order is OBSERVATORY_TABS (WabiSabi first, the default); a new protocol is one entry.
  const tabs: { id: ObservatoryTab; label: string }[] = OBSERVATORY_TABS.map((id) => ({
    id,
    label: {
      wabisabi: t("observatory.tabs.wabisabi", { defaultValue: "WabiSabi (Wasabi)" }),
      whirlpool: t("observatory.tabs.whirlpool", { defaultValue: "Whirlpool (Ashigaru)" }),
      p2p: t("observatory.tabs.p2p", { defaultValue: "P2P markets" }),
    }[id],
  }));
  const p2p = tab === "p2p";
  // Period and Map/Table view mean the same on every tab, so a tab link carries them; the rest is per tab.
  const shared = serializeObsHash({ tab: "", period: obs.period, view: obs.view, coordinator: null, tx: null }).replace(/^#&?/, "");
  const tabHref = (id: ObservatoryTab) => `/observatory/${id}/${shared ? `#${shared}` : ""}`;

  // Tabs are links to the tab routes (crawlable, one history entry each); arrows move focus, Enter follows.
  const onTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const focused = tabs.findIndex((x) => document.activeElement?.id === `observatory-tab-${x.id}`);
    const i = focused >= 0 ? focused : tabs.findIndex((x) => x.id === tab);
    const n = tabs.length;
    const next =
      e.key === "ArrowRight" ? tabs[(i + 1) % n]
      : e.key === "ArrowLeft" ? tabs[(i - 1 + n) % n]
      : e.key === "Home" ? tabs[0]
      : e.key === "End" ? tabs[n - 1]
      : undefined;
    if (!next) return;
    e.preventDefault();
    document.getElementById(`observatory-tab-${next.id}`)?.focus();
  };

  return (
    <PageShell spacing="space-y-4 sm:space-y-5" compact eyebrow={p2p ? p2pTitle : undefined}>
      <ObservatoryPageHeader
        showMainnetBadge
        {...header}
        aside={
          <div
            role="tablist"
            aria-label={t("observatory.tabs.label", { defaultValue: "Observatory section" })}
            onKeyDown={onTabKeyDown}
            className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-surface-inset border border-card-border sm:inline-grid"
          >
            {tabs.map(({ id, label }) => (
              <Link
                key={id}
                href={tabHref(id)}
                id={`observatory-tab-${id}`}
                role="tab"
                aria-selected={tab === id}
                aria-controls="observatory-panel"
                tabIndex={tab === id ? 0 : -1}
                className={`inline-flex items-center justify-center text-center rounded-md px-3 sm:px-5 py-2 min-h-10 text-sm font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bitcoin ${
                  tab === id
                    ? "bg-surface-elevated text-foreground shadow-sm ring-1 ring-hairline-strong"
                    : "text-muted hover:text-foreground"
                }`}
              >
                {label}
              </Link>
            ))}
          </div>
        }
      />

      <div
        id="observatory-panel"
        role="tabpanel"
        aria-labelledby={`observatory-tab-${tab}`}
        className="space-y-8"
      >
        {redirect ? null : tab === "whirlpool" ? <WhirlpoolTab /> : tab === "p2p" ? <P2pTab /> : <WabiSabiTab />}
      </div>
    </PageShell>
  );
}
