"use client";

import { useEffect, useState, type KeyboardEvent } from "react";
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
import { PayjoinTab } from "@/components/observatory/payjoin/PayjoinTab";
import { P2pFooter } from "@/components/observatory/p2p/P2pFooter";
import { OverviewTab } from "@/components/observatory/OverviewTab";
import { ObservatoryAttribution, type AttributionSource } from "@/components/observatory/ObservatoryAttribution";

/** The hub is the Overview tab; the others are /observatory/<tab>/ routes. */
type ShellTab = "overview" | ObservatoryTab;

/**
 * The Privacy Observatory. /observatory/ is the hub (Overview); /observatory/<tab>/ shows a tab under
 * its own heading. Old hub deep links (#p2p&cur=EUR, #period=7) move to the tab's route.
 * The shell renders the active tab's attribution.
 */
export function ObservatoryPage() {
  const { t, i18n } = useTranslation();
  const { network, isUmbrel } = useNetwork();
  const route = obsRouteTab(usePathname());
  const [obs] = useObsState();
  const tab: ShellTab = route ?? "overview";
  const hash = useLocationHash();
  const redirect = route ? null : legacyObsRedirect(hash);
  useEffect(() => {
    if (redirect) window.location.replace(redirect);
  }, [redirect]);
  // The active tab reports when its data was fetched, for the attribution line.
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  const p2pTitle = t("observatory.p2p.pageTitle", { defaultValue: "P2P markets" });
  const heading: Record<ShellTab, { title: string; description: string }> = {
    overview: {
      title: t("observatory.pageTitle", { defaultValue: "Privacy Observatory" }),
      description: t("observatory.pageDescription", { defaultValue: "Live activity of bitcoin privacy tools: WabiSabi and Whirlpool CoinJoins, Payjoin v2 relay counts and KYC-free P2P markets, sourced from independent projects." }),
    },
    wabisabi: {
      title: t("observatory.route.wabisabi.title", { defaultValue: "Live CoinJoin map: WabiSabi coordinators" }),
      description: t("observatory.route.wabisabi.intro", { defaultValue: "Live WabiSabi CoinJoin rounds, volume, fees and coordinator history across the public coordinators that Wasabi Wallet and compatible clients use, sourced from Wabisator." }),
    },
    whirlpool: {
      title: t("observatory.route.whirlpool.title", { defaultValue: "Whirlpool CoinJoin pools (Ashigaru)" }),
      description: t("observatory.route.whirlpool.intro", { defaultValue: "Live Whirlpool pool sizes, unspent capacity and recent mixing cycles for Ashigaru and compatible clients, sourced from whirlpoolstats.xyz." }),
    },
    payjoin: {
      title: t("observatory.route.payjoin.title", { defaultValue: "Payjoin v2 usage: weekly mailroom reports" }),
      description: t("observatory.route.payjoin.intro", { defaultValue: "How many Payjoin v2 sessions the reporting mailrooms relayed each week, from the Payjoin Dev Kit public dashboard. Relay counts, not on-chain detection." }),
    },
    p2p: {
      title: t("observatory.route.p2p.title", { defaultValue: "KYC-free bitcoin P2P offers: RoboSats, Mostro, HodlHodl" }),
      description: t("observatory.p2p.pageDescription", { defaultValue: "Live KYC-free bitcoin offers from RoboSats, Mostro and HodlHodl, fetched through a relay or Tor, never from your browser." }),
    },
  };
  const header = heading[tab];

  if (network !== "mainnet") {
    return (
      <PageShell>
        <ObservatoryPageHeader showMainnetBadge={false} {...header} />
        <div className="rounded-xl border border-card-border bg-surface-elevated/50 p-6 text-muted">
          {t("observatory.mainnetOnly", {
            defaultValue:
              "Observatory data is mainnet only. Switch to mainnet in the network selector to view it.",
          })}
        </div>
      </PageShell>
    );
  }

  const tabs: { id: ShellTab; label: string }[] = (["overview", ...OBSERVATORY_TABS] as const).map((id) => ({
    id,
    label: {
      overview: t("observatory.tabs.overview", { defaultValue: "Overview" }),
      wabisabi: t("observatory.tabs.wabisabi", { defaultValue: "WabiSabi (Wasabi)" }),
      whirlpool: t("observatory.tabs.whirlpool", { defaultValue: "Whirlpool (Ashigaru)" }),
      payjoin: t("observatory.tabs.payjoin", { defaultValue: "Payjoin" }),
      p2p: t("observatory.tabs.p2p", { defaultValue: "P2P markets" }),
    }[id],
  }));
  const p2p = tab === "p2p";
  // Period and Map/Table view mean the same on every tab, so a tab link carries them; the rest is per tab.
  // The hub link carries no hash: a WabiSabi hash there would redirect to the WabiSabi tab.
  const shared = serializeObsHash({ tab: "", period: obs.period, view: obs.view, coordinator: null, tx: null }).replace(/^#&?/, "");
  const tabHref = (id: ShellTab) => (id === "overview" ? "/observatory/" : `/observatory/${id}/${shared ? `#${shared}` : ""}`);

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

  const panel: Record<ShellTab, React.ReactNode> = {
    overview: <OverviewTab />,
    wabisabi: <WabiSabiTab onUpdated={setUpdatedAt} />,
    whirlpool: <WhirlpoolTab onUpdated={setUpdatedAt} />,
    payjoin: <PayjoinTab onUpdated={setUpdatedAt} />,
    p2p: <P2pTab />,
  };
  const attribution: Partial<Record<ShellTab, AttributionSource>> = { wabisabi: "wabisabi", whirlpool: "whirlpool", payjoin: "payjoin" };
  const source = attribution[tab];

  return (
    // The hub's h1 is the section name, so its eyebrow names the tab instead of repeating it.
    <PageShell spacing="space-y-4 sm:space-y-5" compact eyebrow={p2p ? p2pTitle : tab === "overview" ? tabs[0]!.label : undefined}>
      <ObservatoryPageHeader
        showMainnetBadge
        {...header}
        aside={
          <div
            role="tablist"
            aria-label={t("observatory.tabs.label", { defaultValue: "Observatory section" })}
            onKeyDown={onTabKeyDown}
            className="flex max-w-full gap-1 overflow-x-auto p-1 rounded-lg bg-surface-inset border border-card-border [scrollbar-width:none] sm:inline-flex"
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
                className={`inline-flex shrink-0 items-center justify-center whitespace-nowrap text-center rounded-md px-3 sm:px-4 py-2 min-h-10 text-sm font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bitcoin ${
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
        {redirect ? null : (
          <>
            {panel[tab]}
            {source && <ObservatoryAttribution source={source} lastUpdatedAt={updatedAt} locale={i18n.language || "en"} />}
            {p2p && <P2pFooter isUmbrel={isUmbrel} />}
          </>
        )}
      </div>
    </PageShell>
  );
}
