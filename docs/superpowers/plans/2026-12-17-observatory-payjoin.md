# Privacy Observatory + Payjoin tab - plan

Spec: `docs/superpowers/specs/2026-12-16-observatory-payjoin-design.md`. One commit per task, tests first.

## 1. Registry service with fixed-body POST routes
- `src/lib/services/registry.json` (+ byte copy `umbrel/tor-proxy/services.json`): service `payjoin-metrics`, base `https://payjoin.grafana.net`, three POST routes `/api/public/dashboards/<token>/panels/{5,7,9}/query`, `class: "aggregate"`, `ttl: 3600`, `fixedBody`.
- `src/lib/services/registry.ts`: `fixedBody?: unknown` on `ServiceRoute`.
- `workers/coinjoin-stats/svc.js`, `umbrel/tor-proxy/svc.js`: a route with `fixedBody` is POST + aggregate or MISCONFIGURED (500); it forwards exactly `fixedBody`, never reads the client body; the worker caches it under one key per route.
- Tests: `workers/coinjoin-stats/__tests__/svc.test.js`, `umbrel/tor-proxy/__tests__/handler.test.js` (forwards fixed body, ignores client body, caches, fail closed).

## 2. Drop legacy worker routes
- `workers/coinjoin-stats/worker.js`: remove `/whirlpool/*` and `POST /liquisabi/api`; README.
- Tests: `worker.test.js` keeps CORS/404/405 cases, legacy cases go; `svc.test.js` "legacy routes still answer" becomes "legacy routes are gone".

## 3. Payjoin client and hook
- `src/lib/observatory/transport.ts`: `postJson(url, body, opts)`.
- `src/lib/services/client.ts`: `serviceFixedPost(serviceId, path, opts)` posts the route's `fixedBody` (worker, sidecar or, in the apps, the provider directly).
- `src/lib/observatory/payjoin-client.ts`: `parseWeeklySeries(raw)`, `parseLatestWeek(raw)`, `sessionCeiling(rows)`, `getPayjoinMetrics(opts)`, `getPayjoinLatest(opts)`; IndexedDB cache 1 h per panel.
- `src/hooks/usePolled.ts`: `intervalMs <= 0` fetches once (no timer, no refetch on visibility).
- `src/hooks/usePayjoinMetrics.ts`.
- Fixtures `src/lib/observatory/__tests__/fixtures/payjoin/panel-{5,7,9}.json` (live 2026-12-17, stats meta trimmed).
- Tests: `payjoin-client.test.ts`, `usePolled` once case.

## 4. Whirlpool folder and hook rename (refactor)
- Move `WhirlpoolTab` out of `ObservatoryPage.tsx` to `src/components/observatory/whirlpool/WhirlpoolTab.tsx`, with `WhirlpoolPoolCard`, `RecentCyclesTable`, `ObservatoryHero`, `SyncPill`.
- `useObservatory` -> `useWhirlpool` (file and test).
- Fix comments: `wabisator-client.ts` REFRESH_MS, `transport.ts` header, `endpoints.ts` (apps go direct).

## 5. Shell: rename, tabs, overview hub, attribution
- `OBSERVATORY_TABS = ["wabisabi", "whirlpool", "payjoin", "p2p"]`; strip shows Overview first (`/observatory/`, no hash), scrolls on phones.
- `legacyObsRedirect`: old WabiSabi hub hashes (`period`, `view`, `coordinator`, `tx`) go to `/observatory/wabisabi/`.
- `ObservatoryPage`: "Privacy Observatory" title; hub renders `OverviewTab`; the shell renders the active tab's attribution (map tab -> component); tabs report `onUpdated`.
- `ObservatoryAttribution` takes `source`.
- `src/components/observatory/OverviewTab.tsx`: four cards, numbers fetched once (`usePolled(..., 0)`): WabiSabi online count + 24 h volume (coordinators-status), Whirlpool liquidity (summary), Payjoin ceiling (panel 9); P2P no number.
- Tests: `ObservatoryShell.test.tsx`, `observatory-page.test.tsx`, `useObsState.test.ts`, new `OverviewTab.test.tsx`.

## 6. Payjoin tab
- `src/components/observatory/WeeklyBars.tsx` (visx stacked bars, tooltip per week and operator).
- `src/components/observatory/payjoin/PayjoinTab.tsx`: headline, caveats box, weekly bars, operators table, completed-requests chart, scanner-stance line, error state.
- Tests: `WeeklyBars.test.tsx`, `PayjoinTab.test.tsx`.

## 7. Routes, SEO, footer, crumbs
- `src/app/observatory/payjoin/{page,layout,opengraph-image,twitter-image}.tsx`; `SEO_ROUTES.observatory` (hub) and `.payjoin`; hub layout uses `routeMetadata`; OG images renamed.
- `scripts/lastmod.mjs`, `scripts/generate-sitemap.mjs`, `public/sitemap.xml`.
- `SiteFooter.tsx` (hub + every tab), `breadcrumbs.ts` (payjoin crumb), `PageFrame.tsx` eyebrow.
- Tests: `seo-routes.test.ts`, `breadcrumbs.test.ts`.

## 8. Locales
- Six locales (de en es fr pl pt): `observatory.payjoin.*`, `observatory.overview.*`, renamed titles. `locale-parity` test.

## 9. e2e specs (written, not run)
- `e2e/helpers/mock-api.ts`: payjoin panel routes + `failPayjoin`.
- `e2e/observatory-payjoin.spec.ts`, `e2e/observatory-overview.spec.ts`; `seo-routes.spec.ts` and `observatory-wabisabi.spec.ts` updated for the hub.

## 10. Docs
- `CHANGELOG.md` [Unreleased], `docs/development-guide.md` Observatory section, worker README.
