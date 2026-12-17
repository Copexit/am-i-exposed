"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useTranslation } from "react-i18next";
import { ArrowRight } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import { usePolled, type Polled } from "@/hooks/usePolled";
import { usePayjoinLatest } from "@/hooks/usePayjoinMetrics";
import { getCoordinatorsStatus } from "@/lib/observatory/wabisator-client";
import { getWhirlpoolSummary } from "@/lib/observatory/whirlpool-client";
import { getObservatoryEndpoints } from "@/lib/observatory/endpoints";
import { whirlpoolTotalUnspent } from "@/lib/observatory/selectors";
import { sessionCeiling } from "@/lib/observatory/payjoin-client";
import { fmtBtc, fmtCount } from "@/lib/observatory/obs-format";
import type { ObservatoryTab } from "@/hooks/useObsState";

interface Live { value: string; label: string; extra?: string }

/** One card: what the tab covers, its source, one live number (or none), and the link into it. */
function Card({ id, title, body, source, live, polled }: { id: ObservatoryTab; title: string; body: string; source: string; live?: Live | null; polled?: Polled<unknown> }) {
  const { t } = useTranslation();
  let number: ReactNode = null;
  if (polled) {
    number = live ? (
      <div className="space-y-0.5">
        <p data-testid="overview-number" className="num text-3xl leading-none tracking-tight text-foreground">{live.value}</p>
        <p className="text-xs text-muted">{live.label}{live.extra ? ` · ${live.extra}` : ""}</p>
      </div>
    ) : (polled.error || polled.data !== null) && !polled.loading ? (
      <p className="flex flex-wrap items-center gap-x-3 text-xs text-faint">
        {t("observatory.overview.unavailable", { defaultValue: "Live number unavailable right now." })}
        {polled.error && (
          <button type="button" onClick={polled.refresh} className="min-h-10 cursor-pointer text-bitcoin hover:underline underline-offset-4">
            {t("observatory.errors.retry", { defaultValue: "Try again" })}
          </button>
        )}
      </p>
    ) : (
      <div aria-hidden="true" className="h-10 w-32 rounded bg-surface-2 motion-safe:animate-pulse" />
    );
  }
  return (
    <article data-testid={`overview-${id}`} aria-labelledby={`overview-${id}-title`} className="flex flex-col gap-4 rounded-xl border border-hairline bg-surface-1 p-5 shadow-(--shadow-card)">
      <div className="space-y-1.5">
        <h2 id={`overview-${id}-title`} className="text-lg font-semibold tracking-tight text-foreground">{title}</h2>
        <p className="text-sm text-muted leading-relaxed text-pretty">{body}</p>
      </div>
      {number}
      <p className="text-xs text-faint">{source}</p>
      <Link href={`/observatory/${id}/`} className="mt-auto inline-flex items-center gap-1.5 self-start min-h-10 text-sm font-medium text-bitcoin hover:underline underline-offset-4">
        {t("observatory.overview.open", { defaultValue: "Open {{tab}}", tab: title })}
        <ArrowRight size={14} aria-hidden="true" />
      </Link>
    </article>
  );
}

/**
 * The hub: one card per tab. Each live number is fetched once on mount through the tab's own client
 * and cache (no polling). P2P shows no number: its data opens Nostr sockets and three venues.
 */
export function OverviewTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language || "en";
  const { isUmbrel, routeReady } = useNetwork();
  const key = (name: string) => (routeReady ? `overview:${name}:${isUmbrel}` : null);
  const status = usePolled(key("wabisabi"), (signal) => getCoordinatorsStatus({ isUmbrel, signal }), 0);
  const summary = usePolled(key("whirlpool"), (signal) => getWhirlpoolSummary(getObservatoryEndpoints({ isUmbrel }).whirlpoolBase, signal), 0);
  const payjoin = usePayjoinLatest();

  const coords = status.data?.Coordinators;
  const wabisabi: Live | null = coords ? {
    value: fmtCount(coords.filter((c) => c.Status === "Online").length, locale),
    label: t("observatory.overview.wabisabi.online", { defaultValue: "coordinators online" }),
    extra: t("observatory.overview.wabisabi.volume", { defaultValue: "{{btc}} BTC in the last 24 h", btc: fmtBtc(coords.reduce((a, c) => a + c.Volume24h, 0), locale) }),
  } : null;
  const whirlpool: Live | null = summary.data ? {
    value: `${fmtBtc(whirlpoolTotalUnspent(summary.data), locale)} BTC`,
    label: t("observatory.overview.whirlpool.liquidity", { defaultValue: "in the pools, unspent" }),
  } : null;
  // An empty report (no operator answered) is not "0 sessions".
  const pj: Live | null = payjoin.data?.length ? {
    value: fmtCount(sessionCeiling(payjoin.data).ceiling, locale),
    label: t("observatory.overview.payjoin.ceiling", { defaultValue: "Payjoin v2 sessions at most, last week" }),
  } : null;

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      <Card
        id="wabisabi"
        title={t("observatory.tabs.wabisabi", { defaultValue: "WabiSabi (Wasabi)" })}
        body={t("observatory.overview.wabisabi.body", { defaultValue: "A live map of WabiSabi CoinJoin rounds, coordinators, fees and remix flows." })}
        source={t("observatory.overview.wabisabi.source", { defaultValue: "Source: Wabisator" })}
        live={wabisabi}
        polled={status}
      />
      <Card
        id="whirlpool"
        title={t("observatory.tabs.whirlpool", { defaultValue: "Whirlpool (Ashigaru)" })}
        body={t("observatory.overview.whirlpool.body", { defaultValue: "Whirlpool pool sizes, recent mixing cycles and 30-day trends." })}
        source={t("observatory.overview.whirlpool.source", { defaultValue: "Source: whirlpoolstats.xyz" })}
        live={whirlpool}
        polled={summary}
      />
      <Card
        id="payjoin"
        title={t("observatory.tabs.payjoin", { defaultValue: "Payjoin" })}
        body={t("observatory.overview.payjoin.body", { defaultValue: "Weekly Payjoin v2 relay counts reported by mailroom operators, with what they can and cannot tell." })}
        source={t("observatory.overview.payjoin.source", { defaultValue: "Source: Payjoin Dev Kit public dashboard" })}
        live={pj}
        polled={payjoin}
      />
      <Card
        id="p2p"
        title={t("observatory.tabs.p2p", { defaultValue: "P2P markets" })}
        body={t("observatory.overview.p2p.body", { defaultValue: "KYC-free bitcoin offers and premiums from RoboSats, Mostro and HodlHodl, by currency and payment method." })}
        source={t("observatory.overview.p2p.source", { defaultValue: "Sources: RoboSats coordinators, Mostro relays, HodlHodl" })}
      />
    </div>
  );
}
