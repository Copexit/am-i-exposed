"use client";

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import { formatTimeAgo } from "@/lib/format";
import { PAYJOIN_DASHBOARD_URL } from "@/lib/observatory/payjoin-client";

export type AttributionSource = "wabisabi" | "whirlpool" | "payjoin";

interface ObservatoryAttributionProps {
  source: AttributionSource;
  lastUpdatedAt: number | null;
  locale: string;
}

const LINK = "inline-flex items-center gap-1.5 text-sm px-3 py-2 rounded-lg bg-surface-inset border border-card-border text-foreground hover:border-bitcoin/30 transition-all";

/** Where the active tab's data comes from, when it was fetched, and how it travels. Rendered by the page shell. */
export function ObservatoryAttribution({
  source,
  lastUpdatedAt,
  locale,
}: ObservatoryAttributionProps) {
  const { t } = useTranslation();
  const { isUmbrel } = useNetwork();

  // The setter is only used to trigger a re-render every 15s so the
  // formatTimeAgo() output stays current.
  const [, bumpTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => bumpTick((t) => t + 1), 15_000);
    return () => window.clearInterval(id);
  }, []);

  const relative =
    lastUpdatedAt != null
      ? formatTimeAgo(Math.floor(lastUpdatedAt / 1000), locale)
      : null;

  const links: Record<AttributionSource, { href: string; label: string }[]> = {
    wabisabi: [{ href: "https://wabisator.com", label: t("observatory.attribution.openWabisator", { defaultValue: "Open wabisator.com" }) }],
    whirlpool: [{ href: "https://whirlpoolstats.xyz", label: t("observatory.attribution.openWhirlpool", { defaultValue: "Open whirlpoolstats.xyz" }) }],
    payjoin: [
      { href: PAYJOIN_DASHBOARD_URL, label: t("observatory.attribution.openPayjoinDashboard", { defaultValue: "Open the Payjoin dashboard" }) },
      { href: "https://payjoin.org", label: t("observatory.attribution.openPayjoinOrg", { defaultValue: "Open payjoin.org" }) },
    ],
  };

  return (
    <div className="rounded-xl border border-card-border bg-surface-elevated/50 p-5 space-y-4">
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">
          {source === "payjoin"
            ? t("observatory.attribution.payjoin", { defaultValue: "Data: Payjoin Dev Kit public dashboard (payjoin.grafana.net), aggregate weekly reports from mailroom operators." })
            : t("observatory.attribution.poweredBy", { defaultValue: "Live data sourced from independent projects:" })}
        </p>
        <div className="flex flex-wrap gap-3">
          {links[source].map((l) => (
            <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer" className={LINK}>
              {l.label}
              <ExternalLink size={12} className="text-muted" />
            </a>
          ))}
        </div>
      </div>

      <div className="text-xs text-muted space-y-1">
        {relative && lastUpdatedAt != null && (
          <p>
            {t("observatory.attribution.lastUpdated", {
              defaultValue: "Last updated {{when}}.",
              when: relative,
            })}
          </p>
        )}
        {isUmbrel && (
          <p>
            {t("observatory.attribution.privacyUmbrel", {
              defaultValue:
                "Self-hosted: requests routed through the local Tor proxy. No data is sent to am-i.exposed.",
            })}
          </p>
        )}
      </div>
    </div>
  );
}
