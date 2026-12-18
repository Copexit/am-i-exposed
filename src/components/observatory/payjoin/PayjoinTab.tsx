"use client";

import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink } from "lucide-react";
import { usePayjoinMetrics } from "@/hooks/usePayjoinMetrics";
import { headlineWeekEnd, sessionCeiling, WEEK_MS, type PayjoinOperatorWeek } from "@/lib/observatory/payjoin-client";
import { KNOWN_COORDINATORS, coordinatorFgVar } from "@/lib/observatory/coordinator-palette";
import { fmtCount } from "@/lib/observatory/obs-format";
import { Section } from "@/components/observatory/ObsSections";
import { ObservatoryErrorState } from "@/components/observatory/ObservatoryErrorState";
import { WeeklyBars, type WeeklyBarsSeries } from "@/components/observatory/WeeklyBars";
import { mark, rich } from "@/components/observatory/p2p/p2p-ui";

const MAILROOM_URL = "https://payjoin.org/mailroom";
const BONE = "rounded-xl bg-surface-2 motion-safe:animate-pulse";
const TH = "px-3 py-2.5 font-normal eyebrow whitespace-nowrap text-right";
const TD = "px-3 py-2.5 num text-right whitespace-nowrap";
const CARD = "rounded-xl border border-hairline bg-surface-1 shadow-(--shadow-card)";

/**
 * The Payjoin tab: weekly Payjoin v2 relay counts from the Payjoin Dev Kit public dashboard.
 * Relay traffic, never on-chain detection. Fetched once (weekly data).
 */
export function PayjoinTab({ onUpdated }: { onUpdated?: (at: number | null) => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language || "en";
  const { data, error, loading, updatedAt, refresh } = usePayjoinMetrics();
  useEffect(() => { onUpdated?.(updatedAt); }, [onUpdated, updatedAt]);

  const date = useMemo(() => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }), [locale]);
  const shortDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" }), [locale]);
  const fmt = (n: number) => fmtCount(n, locale);

  // Stable colors: operators sorted by domain, each on a palette token.
  const series: WeeklyBarsSeries[] = useMemo(() => {
    const ops = new Set<string>([...(data?.weeks ?? []).flatMap((w) => Object.keys(w.byOperator)), ...(data?.latest ?? []).map((r) => r.operator)]);
    return [...ops].sort().map((op, i) => ({ id: op, label: op, color: coordinatorFgVar(KNOWN_COORDINATORS[i % KNOWN_COORDINATORS.length]!) }));
  }, [data]);
  const colorOf = (op: string) => series.find((s) => s.id === op)?.color;
  const weekLabel = (d: string) => t("observatory.payjoin.weekTo", { defaultValue: "Week to {{date}}", date: d });

  const caveats = (
    <aside data-testid="payjoin-caveats" aria-labelledby="payjoin-caveats-title" className={`${CARD} p-5 space-y-3`}>
      <h2 id="payjoin-caveats-title" className="text-base font-semibold text-foreground">
        {t("observatory.payjoin.caveats.title", { defaultValue: "What these numbers mean" })}
      </h2>
      <ul className="list-disc pl-5 space-y-1.5 text-sm text-muted leading-relaxed max-w-3xl">
        <li>{t("observatory.payjoin.caveats.voluntary", { defaultValue: "Mailroom operators report these counts voluntarily, once a week. Only the mailrooms that report are counted; others exist." })}</li>
        <li>{t("observatory.payjoin.caveats.twoEntries", { defaultValue: "A negotiation normally stores two mailbox entries (the sender's original and the receiver's proposal), so half of the entries is an upper bound on sessions that got a reply." })}</li>
        <li>{t("observatory.payjoin.caveats.noise", { defaultValue: "Retries, tests, abandoned sessions and data that is not a Payjoin also create entries." })}</li>
        <li>{t("observatory.payjoin.caveats.relay", { defaultValue: "These are relay counts, not transactions seen on chain." })}</li>
        <li>{t("observatory.payjoin.caveats.v1", { defaultValue: "Payjoin v1 is not counted at all: it does not use a mailroom." })}</li>
      </ul>
    </aside>
  );

  const unavailableText = t("observatory.payjoin.unavailable", { defaultValue: "Payjoin data is unavailable right now." });
  const unavailable = <ObservatoryErrorState source="payjoin" message={unavailableText} onRetry={refresh} />;

  if (!data) {
    return (
      <div className="space-y-8">
        {error && !loading ? (
          unavailable
        ) : (
          <div aria-hidden="true" className="space-y-4"><div className={`h-28 ${BONE}`} /><div className={`h-60 ${BONE}`} /></div>
        )}
        {caveats}
      </div>
    );
  }

  // Each panel degrades on its own: the headline and table need panel 9, the bars panel 7, the requests chart panel 5.
  const { entries, ceiling } = sessionCeiling(data.latest ?? []);
  const end = headlineWeekEnd(data.weeks, data.latest);
  const headline = t("observatory.payjoin.headline", { defaultValue: "At most about {{n}} Payjoin v2 sessions got a reply last week, across all networks", n: mark("n") });

  return (
    <div className="space-y-8">
      {!data.latest ? unavailable : data.latest.length === 0 ? (
        <p data-testid="payjoin-no-report" className="text-sm text-muted">{t("observatory.payjoin.noReport", { defaultValue: "No mailroom has a weekly report right now." })}</p>
      ) : (
      <section data-testid="payjoin-headline" aria-labelledby="payjoin-headline-title" className="space-y-2">
        <p className="eyebrow">
          {end !== null
            ? t("observatory.payjoin.weekRange", { defaultValue: "{{from}} to {{to}}", from: date.format(end - WEEK_MS), to: date.format(end) })
            : t("observatory.payjoin.latestReport", { defaultValue: "Latest weekly report" })}
        </p>
        <h2 id="payjoin-headline-title" className="text-2xl sm:text-3xl font-semibold tracking-tight text-foreground text-balance max-w-3xl">
          {rich(headline, { n: <strong className="num font-semibold text-bitcoin">{fmt(ceiling)}</strong> })}
        </h2>
        <p className="text-sm text-muted">
          <span className="num text-foreground">{t("observatory.payjoin.entries", { defaultValue: "{{n}} mailbox entries", n: fmt(entries) })}</span>
          {" · "}
          {t("observatory.payjoin.subline", { defaultValue: "Counted from reporting relay traffic, not on-chain Payjoins." })}
        </p>
      </section>
      )}

      {caveats}

      <Section
        id="payjoin-weekly"
        title={t("observatory.payjoin.weekly.title", { defaultValue: "Mailbox entries per week, by operator" })}
        lead={t("observatory.payjoin.weekly.lead", { defaultValue: "Each bar is the week ending on its date. Raw counts: no smoothing, no outliers removed." })}
      >
        {!data.weeks ? unavailable : (
        <div className={`${CARD} p-4 space-y-3`}>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label={t("observatory.payjoin.operators", { defaultValue: "Operators" })}>
            {series.map((s) => (
              <li key={s.id} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="size-2 rounded-full" style={{ background: s.color }} />
                {s.label}
              </li>
            ))}
          </ul>
          <WeeklyBars
            weeks={data.weeks}
            series={series}
            ariaLabel={t("observatory.payjoin.weekly.title", { defaultValue: "Mailbox entries per week, by operator" })}
            formatDate={(ms) => shortDate.format(ms)}
            locale={locale}
            weekLabel={weekLabel}
            totalLabel={t("observatory.payjoin.total", { defaultValue: "All operators" })}
          />
        </div>
        )}
      </Section>

      {data.latest && (
      <Section
        id="payjoin-operators"
        title={t("observatory.payjoin.table.title", { defaultValue: "Operators" })}
        lead={t("observatory.payjoin.table.lead", { defaultValue: "The latest weekly report of each mailroom operator." })}
      >
        <div className={`${CARD} overflow-x-auto`}>
          <table className="w-full text-sm">
            <caption className="px-4 pt-4 pb-2 text-left text-sm font-medium text-foreground">
              {t("observatory.payjoin.table.caption", { defaultValue: "Latest week by operator" })}
            </caption>
            <thead>
              <tr className="border-b border-hairline">
                <th scope="col" className={`${TH} text-left`}>{t("observatory.payjoin.table.operator", { defaultValue: "Operator" })}</th>
                <th scope="col" className={TH}>{t("observatory.payjoin.table.mailbox", { defaultValue: "Mailbox entries" })}</th>
                <th scope="col" className={TH}>{t("observatory.payjoin.table.completed", { defaultValue: "Requests completed" })}</th>
                <th scope="col" className={TH}>{t("observatory.payjoin.table.started", { defaultValue: "Requests started" })}</th>
                <th scope="col" className={TH}>{t("observatory.payjoin.table.sheds", { defaultValue: "Tunnels shed" })}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {data.latest.map((r: PayjoinOperatorWeek) => (
                <tr key={r.operator}>
                  <th scope="row" className="px-3 py-2.5 text-left font-medium whitespace-nowrap">
                    <span className="inline-flex items-center gap-2">
                      <span aria-hidden="true" className="size-2 rounded-full" style={{ background: colorOf(r.operator) }} />
                      {r.operator}
                    </span>
                  </th>
                  <td className={TD}>{fmt(r.mailbox)}</td>
                  <td className={TD}>{fmt(r.completed)}</td>
                  <td className={TD}>{fmt(r.started)}</td>
                  <td className={TD}>{fmt(r.sheds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-sm text-muted">
          {t("observatory.payjoin.table.listedOn", { defaultValue: "Operators are listed on" })}{" "}
          <a href={MAILROOM_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-bitcoin hover:underline underline-offset-4">
            payjoin.org/mailroom
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        </p>
      </Section>
      )}

      {data.completed && data.completed.length > 0 && (
        <Section
          id="payjoin-requests"
          title={t("observatory.payjoin.requests.title", { defaultValue: "Requests completed per week" })}
          lead={t("observatory.payjoin.requests.lead", { defaultValue: "HTTP requests the reporting mailrooms completed, all operators together." })}
        >
          <div className={`${CARD} p-4`}>
            <WeeklyBars
              weeks={data.completed.map((w) => ({ end: w.end, byOperator: { total: w.total } }))}
              series={[{ id: "total", label: t("observatory.payjoin.table.completed", { defaultValue: "Requests completed" }), color: "var(--bitcoin)" }]}
              ariaLabel={t("observatory.payjoin.requests.title", { defaultValue: "Requests completed per week" })}
              formatDate={(ms) => shortDate.format(ms)}
              locale={locale}
              weekLabel={weekLabel}
              height={160}
            />
          </div>
        </Section>
      )}

      <p className="text-sm text-muted max-w-3xl leading-relaxed">
        {t("observatory.payjoin.stance", { defaultValue: "Payjoin transactions are made to look like ordinary payments; am-i.exposed never tries to detect them on chain." })}
      </p>
    </div>
  );
}
