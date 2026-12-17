# Privacy Observatory: Payjoin tab and page reorganization - design

Status: approach B picked by the owner, 2026-12-16 ("do it correctly and fully").

## Intent

Show how much Payjoin v2 is used, week by week, from the Payjoin Dev Kit's public mailroom metrics, and reorganize the Observatory so it is tidy: one overview hub and one tab per source of privacy activity. Payjoin breaks the common-input-ownership assumption, so even a rough count of it helps anyone reading the chain; the owner and a tester want to follow its adoption.

## Goals

1. Rename "CoinJoin Observatory" to "Privacy Observatory" everywhere it is shown (titles, h1, metadata, nav label where it says CoinJoin, footer, native breadcrumbs). URLs unchanged.
2. Tabs, in order: Overview (`/observatory/`), WabiSabi (`/observatory/wabisabi/`), Whirlpool (`/observatory/whirlpool/`), Payjoin (`/observatory/payjoin/`, new), P2P markets (`/observatory/p2p/`). On phones the tab strip scrolls horizontally (no fixed grid columns).
3. Overview hub: one card per tab with what it covers, its source, one live headline number where it is cheap (WabiSabi: coordinators online and 24 h volume from coordinators-status/volume-history; Whirlpool: total pool liquidity from summary; Payjoin: last week's negotiation ceiling), and a link into the tab. The P2P card shows no live number (its data opens nostr sockets and three venues; the hub must not), only venues and sources. The hub gets its own SEO_ROUTES entry and canonical, no longer duplicating the WabiSabi tab.
4. Payjoin tab, top to bottom:
   - Headline (wording from the Payjoin dev): "At most about N Payjoin v2 sessions got a reply last week, across all networks", with the subline "Counted from reporting relay traffic, not on-chain Payjoins." N = floor(mailbox entries / 2), the raw mailbox entries count beside it (no week-over-week percentage: see decision 2). Week = the 7 days ending on the sample date (Thursday 00:00 UTC), shown as a date range.
   - "What these numbers mean" box, always visible: operators report voluntarily; only these mailrooms are counted, others exist; a negotiation normally stores two entries (the sender's original and the receiver's proposal), so half the entries is an upper bound; retries, tests, abandoned sessions and non-Payjoin data also create entries; these are relay counts, not transactions seen on chain. Payjoin v1 is not counted at all.
   - Weekly stacked bars of mailbox entries by operator (all weeks available; history starts 2026-10-08), with a tooltip per week and operator. No smoothing or outlier removal: the raw numbers are shown.
   - Operators table for the latest week: domain, mailbox entries, requests completed, requests started, tunnels shed. Domains are plain text with a link to payjoin.org/mailroom.
   - Small secondary chart: requests completed per week, total.
   - Attribution: "Data: Payjoin Dev Kit public dashboard (payjoin.grafana.net), aggregate weekly reports from mailroom operators", with links to the dashboard and to payjoin.org.
   - A one-line pointer to the scanner's stance: Payjoin transactions are made to look ordinary; am-i.exposed never tries to detect them on chain.
5. Data path:
   - Registry: a new service `payjoin-metrics` (base `https://payjoin.grafana.net`) with three POST routes for panels 5 (requests completed by operator), 7 (mailbox entries by operator) and 9 (latest week table), each `class: "aggregate"`, `ttl: 3600`, and a `fixedBody` (`{"intervalMs":604800000,"maxDataPoints":200,"timeRange":{"from":"now-1y","to":"now"}}`; the table uses the same body). The dashboard token is part of the route path in the registry, so a rotated token is one registry edit.
   - Worker (`workers/coinjoin-stats/svc.js`) and Umbrel sidecar (`umbrel/tor-proxy/svc.js`): a POST route with `fixedBody` forwards exactly that body, ignoring the client's, and the worker edge-caches it like any aggregate. Fail closed: a route with `fixedBody` that is not aggregate is misconfigured.
   - Native apps call payjoin.grafana.net directly with the same fixed body (no CORS in the app), as other aggregate services do.
   - Client `src/lib/observatory/payjoin-client.ts` normalizes Grafana frames into `{ weeks: { start: number; byOperator: Record<string, number> }[]; latest: { operator: string; mailbox: number; completed: number; started: number; sheds: number }[] }`, tolerant of ragged frames, missing operators and an empty response; IndexedDB cache like the other clients (1 h TTL). Hook `usePayjoinMetrics` fetches once on mount (no polling; weekly data).
   - Errors: an upstream failure or an unparsable response shows "Payjoin data is unavailable right now" with the link to the dashboard; the rest of the page works.
6. Tidy-ups in the same PR:
   - Whirlpool gets its own folder `src/components/observatory/whirlpool/` (WhirlpoolTab out of ObservatoryPage.tsx, plus its components: WhirlpoolPoolCard, RecentCyclesTable, ObservatoryHero, SyncPill); `useObservatory` renamed `useWhirlpool`.
   - Shared chart and section pieces stay in `observatory/` (TrendChart, TrendCard, Sparkline, ObsSections, and the new WeeklyBars).
   - The page shell renders the attribution for the active tab instead of each tab.
   - Footer links: Overview plus every tab (Whirlpool was missing).
   - Legacy worker routes `/whirlpool/*` and `POST /liquisabi/api` removed (kept "for one release" several releases ago).
   - Fix the garbled comments noted in recon (wabisator-client.ts:9, transport.ts header).
7. Six locales, flat keys `observatory.payjoin.*`, `observatory.overview.*`, renamed page title keys.
8. Tests: payjoin-client normalizer from committed fixtures (the public aggregate responses); worker and sidecar fixedBody routes (forwards the fixed body, ignores the client body, caches); WeeklyBars renders stacked bars; e2e Payjoin tab with mocked worker route (headline, caveats, operators table, error state); e2e overview hub cards link to tabs; seo-routes for `/observatory/` and `/observatory/payjoin/`; existing observatory e2e and unit tests updated for the move and rename.

## Non-goals

- Payjoin detection or any on-chain Payjoin estimate (never; docs/privacy-engine.md Non-Heuristics).
- Payjoin v1 or other directories' numbers (no public source).
- Charts for requests started and tunnels shed over time (table only).
- Testnet or signet data (the Observatory stays mainnet only).

## Anti-goals

- Presenting relay counts as transactions or as an exact count.
- The hub opening nostr sockets or polling every source.
- Any user data in requests (the fixed body carries none).

## Constraints

- No em dashes, no we/us/our, never "proprietary"; passive or technical voice.
- Design system per docs/ui/design.md; charts with visx like the existing ones; colors from palette tokens.
- Deploy order: the worker (with the new route and without the legacy ones) must be deployed before the site uses it; deploys and pushes need the owner's OK.
- RAM budget for local checks (targeted vitest, tsc with 2304 MB, Playwright only for the observatory specs under the memory cap).

## Approaches

- A. Add a Payjoin tab only. Smallest, leaves the duplicate hub and the name.
- B. Overview hub, rename, Payjoin tab and the tidy-ups. Picked by the owner.

## Left to the builder

- Exact card and chart styling, the overview layout (grid of cards), colors per operator (stable order by domain).
- How the shell knows each tab's attribution (a map from tab to component is enough).

## Decisions from the builder check (my calls, 2026-12-16)

1. The dashboard token is public (it is in the shared dashboard URL) and goes in the registry route path: `/api/public/dashboards/0738d02a41454f91bbd4132cf48036d3/panels/<id>/query`. If the leak gate flags it, it gets an allowlist entry, not a secret.
2. Headline and operators table come from panel 9 (the latest weekly report). The chart comes from panel 7. They agree: the dashboard dev confirmed each bar is labelled with its sample date, i.e. the week ENDING on that date (19,739 was the week to Dec 10, 6,402 the week to Dec 17; the new bar had just arrived). So chart tooltips and axis say "week to <date>", and the headline's week is the one ending on the latest sample date. No week-over-week change is shown (the chart shows the trend).
3. Ragged series: weeks are the union of all timestamps; an operator with no point in a week counts 0 there and is drawn without a segment; an operator absent from every series (achow101 today) appears only in the table. The table panel was checked live with the weekly fixed body: 20 frames, same shape.
4. Overview cards fetch once on mount through the existing clients and caches (no polling, no new endpoints): WabiSabi coordinators-status (count online) and volume-history (the last day's volume, shown in BTC like the tab); Whirlpool summary (pool liquidity); Payjoin panel 9. A failing source shows its card without the number and a muted "unavailable" line; the card still links into its tab.
5. Native apps call payjoin.grafana.net directly with the registry's fixed body (over Tor when the app's Tor is on; there is no onion). The Umbrel sidecar reaches it through Tor like its other services.
6. Legacy worker routes: no current client calls them (only a sidecar test lists `/observatory/whirlpool/summary` as a 400 case). Removed.
7. The hub keeps the legacy `#p2p...` redirect and adds the same for old WabiSabi hash states (`#period=...`, `#view=...`) to `/observatory/wabisabi/`. On testnet and signet the hub shows the existing mainnet-only notice.
8. Locales: the six in `public/locales` (de, en, es, fr, pl, pt); renamed title keys get new wording in each (es Castilian tuteo, pt Brazilian).
9. Footer: "CoinJoin map" becomes "Privacy Observatory" (to the hub), plus links to each tab. The native menu keeps Observatory on its existing shortcut.
10. (Builder ruling, accepted 2026-12-17) The Overview's WabiSabi 24 h volume is the sum of `Volume24h` from coordinators-status, not the last volume-history day: a rolling 24 h, one request fewer, and the last history day is partial.
11. (Fix round, 2026-12-17) Panel 9 carries no week, only the query time. The headline's week is dated from panel 7's last bar only when that bar's total equals panel 9's; otherwise it reads "Latest weekly report" without dates.
