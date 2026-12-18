# Development Reference

Architecture, data flow and conventions for the am-i-exposed web app. For the heuristic catalog and scoring rationale see [privacy-engine.md](./privacy-engine.md); for tests see [testing.md](./testing.md).

## Layering

- `src/lib/` is framework-free TypeScript (no React, no hooks, no components), except `src/lib/i18n/`. The CLI (`cli/`) compiles `src/lib/**` directly, so anything browser-only must be typed structurally or guarded (see `src/lib/browser.ts`, `src/lib/analysis/settings.ts`).
- `src/hooks/` wraps `src/lib` for React (state, effects, `useSyncExternalStore` stores).
- `src/components/` and `src/app/` render. Every interactive page/component is `"use client"` (static export, no RSC).

## Architecture

```
src/
├── app/                          # Next.js 16 routes (static export)
│   ├── page.tsx                  # Scanner: hash routing (#tx= / #addr= / #check= / #xpub=), one view per phase
│                                 # (Home, ScanScreen, Results, DestinationResult, ErrorScreen, Wallet*)
│   ├── layout.tsx                # Root layout: metadata, CSP <meta>, theme pre-paint, providers,
│                                 # SiteHeader / PrivacyNotice / SiteFooter
│   ├── globals.css               # Theme tokens (dark default, html[data-theme="light"] overrides)
│   ├── graph/                    # Standalone graph explorer
│   ├── observatory/              # Observatory (WabiSabi, Whirlpool, P2P markets)
│   ├── guide/ (+ labeling/ spending/) faq/ glossary/ about/ agents/ setup-guide/ welcome/   # Route + metadata layout; body in components/pages; split-out routes share src/app/seo-routes.ts
│   └── */opengraph-image.tsx     # Static OG / Twitter images per route
├── components/
│   ├── chrome/                   # SiteHeader (nav, settings, mobile menu), SiteFooter, PrivacyNotice, nav.ts
│   ├── home/                     # Home: hero scan field over a live "glass mempool" (GlassField),
│   │                             # LensExplainer/LensStage, HowItWorks, SelfHostRow, recent scans + bookmarks
│   ├── scan/                     # ScanScreen: progress while a scan runs (ScanStage, ScanTxLive, ChecksStrip),
│   │                             # the reveal timeline (useRevealTimeline, RevealSkip)
│   ├── results/                  # Results: one progressive layout for tx and address results
│   │   ├── Results.tsx           # Verdict -> evidence -> findings -> explain rail -> context -> analyst tools
│   │   ├── VerdictBand.tsx, GradeDial.tsx, SectionNav.tsx, ResultActions.tsx
│   │   ├── EvidencePanel.tsx     # Transaction stage (tx) or address summary
│   │   ├── FindingsList.tsx, FindingItem.tsx   # Grouped findings, adversary/temporality filters
│   │   ├── ExplainRail.tsx, ScoreBreakdown.tsx, ExposureMatrix.tsx
│   │   ├── ContextSection.tsx    # CEX risk, exchange warning, common mistakes, analyst view, remediation, recovery
│   │   ├── AnalystWorkspace.tsx  # Graph explorer + DeepAnalysisTxid (Boltzmann heat map, taint) / DeepAnalysisAddress (cluster, timelines)
│   │   └── DeepAnalysisTxid.tsx, DeepAnalysisAddress.tsx, ResultsFooter.tsx, TipRow.tsx
│   ├── stage/                    # TxStage: inputs -> outputs value flow with engine tags (StageRow, StageDiagram,
│   │                             # VerticalFlowBand, analyst readings in analyst.ts)
│   ├── flows/                    # Non-tx results: DestinationResult (pre-send check), ErrorScreen, PsbtBanner,
│   │                             # WalletLoading / WalletResults / WalletWorkspace, FindingGroups, FlowUi
│   ├── pages/                    # Subpage bodies (About, Agents, Faq, Glossary, Graph, SetupGuide, Welcome),
│   │                             # PageFrame (subpage frame), ShareCardButton
│   ├── GraphExplorerPanel.tsx    # Graph explorer wrapper (API client, expansion hooks)
│   ├── FindingCard.tsx           # Finding body/tables, reused by findings, CoinSelector, TxBreakdownPanel
│   ├── ClusterPanel.tsx          # Opt-in address cluster analysis
│   ├── CexRiskPanel.tsx, cex/    # OFAC + Chainalysis screening
│   ├── ApiSettings.tsx, settings/  # Settings popover: network, analysis, cache, workspace, locale, theme, entity filter
│   ├── wallet/                   # Wallet building blocks (address table, tx list, coin selector, Create transaction dialog, graph, xpub warning)
│   ├── guide/                    # Guide page sections (data in src/data/guide/)
│   ├── observatory/              # Observatory cards, charts, tables
│   ├── history/                  # Recent scans and bookmarks
│   ├── ui/                       # Small shared primitives (Tooltip, CopyButton, Spinner, Collapse, ...)
│   └── viz/                      # visx/SVG charts
│       ├── LinkabilityHeatmap.tsx                # Boltzmann link probability matrix
│       ├── TaintPathDiagram.tsx, taint/          # Taint flow diagram
│       ├── UtxoBubbleChart.tsx, PrivacyTimeline.tsx, FingerprintTimeline.tsx, EntityGraph.tsx
│       ├── GraphExplorer.tsx, graph/             # OXT-style graph (see docs/adr-oxt-graph.md)
│       └── shared/svgConstants.ts                # SVG colors, derived from src/lib/palette.ts
├── context/NetworkContext.tsx    # Active network (selected, or the self-hosted backend's) and its NETWORK_CONFIG
├── hooks/                        # React wrappers: useScanner (the scanner state machine behind page.tsx),
│                                 # useAnalysis, useWalletAnalysis, useHashRouting, useBoltzmann,
│                                 # useGraphExpansion, useAnalysisSettings, useTheme, usePalette, ...
├── data/                         # entities.json, ofac-addresses.json, guide/*, glossary, agents
└── lib/
    ├── types.ts                  # Finding (id: FindingId), ScoringResult, Grade, TxType, ...
    ├── view/                     # View model: buildResultViewModel (tx-view-model.ts), findings grouping and
    │                             # filters, exposure matrix, score waterfall, tx I/O rows, verdict taglines
    ├── palette.ts                # Hex colors for JS (SVG, canvas); mirrors globals.css tokens
    ├── severity.ts               # Severity -> Tailwind class maps
    ├── browser.ts                # isBraveBrowser (structurally typed for the CLI)
    ├── format.ts                 # formatSats, formatBtc, fmtN (locale-safe analysis text)
    ├── finding-utils.ts          # i18n keys/params for findings
    ├── analysis/
    │   ├── heuristic-registry.ts # TX_HEURISTICS (28), ADDRESS_HEURISTICS (6), tick()
    │   ├── tx-pipeline.ts        # runTxHeuristics + finalizeTxResult (the only tx loop and finalize)
    │   ├── orchestrator.ts       # Step lists, analyzeTransaction, analyzeAddress
    │   ├── run-txid-analysis.ts  # Full txid pipeline (fetch, trace, heuristics, chain, Boltzmann)
    │   ├── run-address-analysis.ts # Full address pipeline (+ per-tx breakdown, OFAC pre-send)
    │   ├── address-orchestrator.ts # Per-address tx breakdown, destination pre-send check
    │   ├── analysis-state.ts     # AnalysisState type, initial state, shared finding builders
    │   ├── settings.ts           # AnalysisSettings, defaults, localStorage-backed store
    │   ├── chain-trace.ts        # runChainTrace (recursive fetch) + runChainAnalysis (chain steps)
    │   ├── analyze-sync.ts       # Synchronous quick score for graph views
    │   ├── enrichment.ts         # BIP47 / ricochet finding enrichment (extra API lookups)
    │   ├── finding-metadata.ts   # FINDING_METADATA registry, FindingId union, tier enrichment
    │   ├── cross-heuristic/      # Suppressions, compound scoring, rollup, deterministic cap
    │   ├── heuristics/           # One module per heuristic + tx-utils, entropy math, detectors
    │   ├── chain/                # Chain modules (below)
    │   ├── entity-filter/        # EIDX index loader, matcher, search, data updater
    │   ├── cex-risk/             # OFAC list check, Chainalysis proxy check
    │   ├── cluster/              # Opt-in address cluster builder
    │   ├── boltzmann-*.ts        # WASM worker pool, eligibility, compute, entropy enhancement
    │   ├── wallet-audit.ts       # Wallet-level aggregate audit
    │   ├── coin-selection.ts     # Coin selection advisor (privacy-cost ranking over linkage clusters)
    │   ├── wallet-clusters.ts    # Linkage clusters: coins the wallet's history already links (W2, advisor)
    │   └── detect-input.ts       # Input type detection (txid, address, xpub, descriptor, PSBT)
    ├── api/                      # mempool client, retry, rate limit, IndexedDB cache, cache policy,
    │                             # prevout enrichment, network auto-detect, error messages
    ├── bitcoin/                  # networks, PSBT parser, descriptor/xpub derivation, address types
    ├── scoring/score.ts          # calculateScore, sumImpact, grades
    ├── recommendations/          # Primary recommendation cascade, remediation actions
    ├── graph/                    # Graph reducer, expansion ops, auto-trace, URL codec, saved graphs
    │                             # connection-search, path-scoring, path-to-graph, graph-labels-bip329, isolate
    ├── wallet/                   # scan.ts: gap-limit address scan with hosted-API throttling;
    │                             # saved-wallets.ts: hashed-key snapshots (IndexedDB); refresh.ts: quick refresh
    ├── observatory/              # whirlpool + Wabisator clients, cache, sky/board/coordinator models, URL state
    └── i18n/                     # i18next config and React provider
```

## Data flow (txid scan)

1. `useAnalysis` (hook) detects the input type, creates the API client, checks the IndexedDB result cache and calls `runTxidAnalysis`.
2. `runTxidAnalysis` fetches the tx and raw hex, enriches missing prevouts (self-hosted backends), starts Boltzmann in the worker pool, fetches fiat prices / outspends / parent and child txs, and output address tx counts for 2-output txs. Optional fetches that fail mark the result `partial` (never cached).
3. `runChainTrace` recursively traces backward and forward (depth, minSats, skip CoinJoins, timeout from `AnalysisSettings`).
4. `runTxHeuristicSteps` runs the 28 tx heuristics via `runTxHeuristics`, reporting each step to the loader. Findings are **raw**: not yet scored.
5. BIP47 and ricochet findings are enriched; `runChainAnalysis` appends chain findings (backward, forward, cluster, spending, entity proximity, taint, linkability); warnings (partial trace, missing prevouts) are appended; the entropy finding is upgraded with the WASM Boltzmann result.
6. `finalizeTxResult` runs **once**, after every finding is collected: cross-heuristic rules, metadata enrichment, `calculateScore`, tx type classification. Chain findings therefore count toward the grade.

`analyzeTransaction` (golden tests, CLI, per-tx address breakdown) and `analyzeTransactionSync` (graph views) use the same `runTxHeuristics` + `finalizeTxResult` pair with less context. Address scans go through `runAddressAnalysis` -> `analyzeAddress` (6 address heuristics + temporal and fingerprint-evolution chain modules, scored with the address base).

## From result to screen

`src/app/page.tsx` renders one view per scanner phase from `useScanner`. A finished tx or address scan goes to `Results`, which builds a `ResultViewModel` with `buildResultViewModel` (`src/lib/view/`). Every number, tag and label on the result reads from that view model or from the engine result; components never re-run heuristics. Heavy tools (graph explorer, Boltzmann heat map, taint, cluster) are lazy-loaded in the analyst workspace. Design rules: [ui/design.md](./ui/design.md).

## Heuristics

Registered in `src/lib/analysis/heuristic-registry.ts`: **28 transaction-level + 6 address-level = 34**. Impacts and references per heuristic are in [privacy-engine.md](./privacy-engine.md).

| Kind | IDs |
|------|-----|
| Transaction | coinbase, h1 (round amounts), h2 (change), h3 (CIOH), h4 (CoinJoin), h5 (entropy), h6 (fees), h7 (OP_RETURN), h11 (wallet fingerprint), anon, timing, script, dust, dust-spend, h17 (multisig/escrow), peel, consolidation, unnecessary, tx0, bip69, bip47, exchange, coinsel, witness, postmix, entity, ricochet, utxo-age |
| Address | h8 (reuse), h9 (UTXOs), h10 (address type), spending, recurring, highactivity |

Finding ids are typed: `Finding.id` is `FindingId`, the key union of `FINDING_METADATA` (plus `h7-op-return-${number}`), so a typo or an unregistered id is a compile error. Adding a finding means adding its metadata entry and its English locale keys (enforced by `locale-parity.test.ts`).

### Chain modules (`src/lib/analysis/chain/`)

| Module | Used by | Purpose |
|--------|---------|---------|
| recursive-trace.ts | chain-trace, wallet scan, graph | Multi-hop backward/forward tracing |
| backward.ts | step `chain-backward` | Input provenance, CoinJoin inputs |
| forward.ts | step `chain-forward` | Output destinations, toxic merges |
| clustering.ts | step `chain-cluster` | CIOH cluster over the traced graph |
| spending-patterns.ts (+ post-mix-consolidation.ts, ricochet-detection.ts) | step `chain-spending` | Downstream spending behavior |
| entity-proximity.ts | step `chain-entity` | Known entities within N hops |
| taint.ts | step `chain-taint` | Proportional (haircut) backward taint |
| linkability.ts | chain analysis | Input-output link matrix |
| temporal.ts, prospective.ts | analyzeAddress | Burst timing, fingerprint evolution |
| trace-maps.ts | chain-trace | Parent/child/address lookup maps from trace layers |

## Scoring model

- Base 70 (transactions) or 93 (addresses), sum of `scoreImpact`, clamped 0-100.
- Grades: A+ >= 90, B >= 75, C >= 50, D >= 25, F < 25.
- Cross-heuristic rules (`cross-heuristic/index.ts`, in order): CoinJoin/Stonewall suppressions, multisig suppressions, CIOH/consolidation/entropy dedup, compound scoring (RBF x change, corroborated change, post-mix to entity, post-mix vs backward CoinJoin), wallet contradiction rules, behavioral fingerprint rollup, deterministic score cap (last).

## Settings and state

- `src/lib/analysis/settings.ts` owns `AnalysisSettings` (maxDepth, minSats, skipLargeClusters, skipCoinJoins, timeout, walletGapLimit, enableCache, boltzmannTimeout), defaults and a plain localStorage store. `useAnalysisSettings` is a thin `useSyncExternalStore` wrapper; the CLI builds settings from flags with the same defaults.
- `src/lib/analysis/analysis-state.ts` owns the `AnalysisState` shape used by `useAnalysis` (phases: idle, fetching, analyzing, complete, error).

## Colors

`src/app/globals.css` defines the tokens; Tailwind semantic classes (`text-severity-high`, `bg-surface-inset`) are the default in className code. JS contexts (SVG, canvas, inline styles) use `src/lib/palette.ts` (`DARK_COLORS` / `LIGHT_COLORS`, resolved per theme by `usePalette()`; `COLORS` for brand/severity hues and rasterized images), which `palette.test.ts` keeps in sync with the CSS.

- Severity: critical `#ef4444`, high `#f97316`, medium `#eab308`, low `#60a5fa`, good `#28d065`
- Bitcoin `#f7931a`, danger `#ef4444`, success `#28d065`
- Dark (`:root`) and light (`html[data-theme="light"]`) themes. The theme follows the OS unless System / Light / Dark is picked in settings (`useTheme`, stored in `localStorage["ami-theme"]`); a pre-paint script in `layout.tsx` avoids a flash. Token table: [ui/design.md](./ui/design.md).

## API endpoints

All requests go to one mempool.space-compatible backend (public, Tor onion, Umbrel or a custom URL). No secondary or fallback APIs.

- `GET /tx/{txid}`, `/tx/{txid}/hex`, `/tx/{txid}/outspends`
- `GET /address/{addr}`, `/address/{addr}/utxo`, `/address/{addr}/txs` (+ `/txs/chain/{lastTxid}` pagination)
- `GET /address-prefix/{prefix}` (autocomplete)
- `GET /v1/historical-price?currency=USD|EUR&timestamp={ts}`
- `GET /v1/fees/recommended`, `GET /tx/{txid}/status`
- `GET /block-height/0` (genesis hash, plain text): which chain a self-hosted backend serves, see below

### Backend network detection

A self-hosted backend (Umbrel / StartOS `/api`, or a custom URL) has no network in its path, so the app asks it: `src/lib/api/backend-network.ts` maps the genesis hash from `/block-height/0` to mainnet, testnet4 or signet (supported), or testnet3, regtest, `unknown` (unsupported). Every signet, default or custom, shares one genesis block, so a custom signet reads as signet.

- **Umbrel:** `useLocalApi` asks on every load, alongside the health probe (no persistent cache: `/api` stays the same URL when the node switches networks). If the node cannot be asked, the `bitcoinNetwork` hint in `/api/local-info` (Umbrel's `APP_BITCOIN_NETWORK`) applies, then mainnet with a "Network could not be verified" notice.
- **Custom URL:** re-asked on every load (a node can switch chains behind the same URL). Last load's answer (IndexedDB `genesis@{baseUrl}`) is shown at once, but `apiReady` waits for the new answer, and while a backend is being re-asked (`isBackendChainPending`) nothing is read from or written to the response, analysis or saved-wallet caches, so no entry lands under a wrong `network@url` prefix. Settings "Apply" re-asks and shows "Connected: Signet" (plain "Connected." when the backend cannot report it). A URL that cannot be asked keeps the selected network, with the same notice.
- **Mismatches:** on a self-hosted backend an address or key of another network is refused with a message naming the backend's network (or saying it could not be verified and is assumed).
- `NetworkContext` (`resolveBackendNetwork`): a supported chain pins the network (selector shows it, the others disabled; `?network=` and saved graphs of another network are refused); an unsupported chain opens the "Unsupported Network" dialog naming it. `cacheKeyPrefix` takes the detected network for the backend's URL.
- The CLI does the same for `--api`, asked on every run (no cache): the reported chain replaces the default `--network`; an explicit `--network` that does not match is an error.
- `POST /tx` (opt-in broadcast, `Content-Type: text/plain`, body = signed hex; never retried or automatic), `POST /txs/test` (dry-run before broadcast)

Base URLs: `https://mempool.space/api`, `/testnet4/api`, `/signet/api`; Tor: `http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api`. Wallet scans against hosted APIs use a short burst (300ms gaps) followed by a 9s sustained delay per address; local backends are not throttled.

## Saved wallets

**Create transaction (PSBT).** `src/lib/wallet/psbt-builder.ts` turns a coin-selection plan into an unsigned PSBT for a single-sig watch-only wallet (derivations with the master fingerprint, previous transactions for non-taproot inputs, RBF, anti-fee-sniping) and `matchSigned` checks that a signed copy is the same transaction. `CreateTxDialog.tsx` runs review, export (UR/BBQr via `src/lib/input/qr-export.ts`, file, copy) and the return trip, then hands the signed PSBT to the normal scan (Before you send, Broadcast). Tests sign with a software key: `src/lib/wallet/__tests__/psbt-builder.test.ts`, `e2e/wallet-create-tx.spec.ts`.

**Migrate (Experimental).** The wallet bar's Migrate (single-sig wallets) opens `src/components/wallet/migrate/MigrateDialog.tsx`, which moves every coin to another single-sig wallet: one self-send per coin (coins on one address together), no change, to the destination's change chain. The pure planner lives in `src/lib/wallet/migration/` (`plan.ts`: grouping, dust and unconfirmed skips, random heights over a 7/30/60/90-day window, sibling spacing, distinct non-integer fee rates; `wave.ts`: waves of 2016 blocks, destination indexes and fees assigned per wave, due and missed rows with a 6-block grace, BIP329 labels; `destination.ts`: destination key and next unused change index). Each row's nLockTime is its broadcast height. `WaveSigning.tsx` builds the wave's PSBTs with `buildPsbt` (after `freshCoins`), signs per row with `SignStep` or as a batch of files matched by `matchSigned`. `src/hooks/useMigrationBroadcaster.ts` runs in `WalletResults` while the wallet is open: at most one broadcast per tick, never past the grace; in Broadcast Pool mode (desktop, Electrum backend) signed rows are sent at once and held by the pool. The plan is stored under `ami-migration` (`SECURE_LOCAL_KEYS`). Design: `docs/superpowers/specs/2026-12-13-wallet-migration-design.md`.

A complete wallet scan is saved as a snapshot so the next open renders at once (`src/lib/wallet/saved-wallets.ts`, `refresh.ts`, `useWalletAnalysis`).

- **Storage:** IndexedDB `aie-wallets` (stores `meta` and `data`), separate from the `aie-cache` response cache and governed by the same setting ("Persist cache across sessions"): with it off nothing is read or written. Settings "Clear" deletes both databases; the settings panel lists saved wallets (hash prefix, script type, network, last scan, size) with a forget button each.
- **Key:** hex SHA-256 of key string + script type + chain + `cacheKeyPrefix(backend)`. The raw xpub is never stored; a BIP329 `xpub` label for the wallet is kept with a placeholder ref, labels of other xpubs are dropped.
- **Snapshot (`SNAPSHOT_VERSION` 1):** derived addresses with chain/index, address stats, UTXOs, each tx once (addresses refer to txids), graph traces, highest used index per chain, gap limit, scan and full-scan times, tip height, BIP329 labels. Self-contained on purpose: the response cache evicts at 10k entries and expires address data, so it cannot rebuild results on its own.
- **Caps:** 25 MB per wallet (graph traces are dropped first, then the save is refused with a visible message), 100 MB in total (least recently scanned wallets are evicted). Partial scans (failed addresses) are never saved.
- **Quick refresh, phase 1** (blocking, renders "Up to date"/"Updated: N new transactions"): tip height; addresses with an unconfirmed tx or a tx under 6 confirmations at the saved tip are refetched; saved addresses with no history at or below the last used index (earlier invoices) get one address check each; per chain a window of min(20, saved gap limit) after the last used index, extended past each used address found; an address whose saved coin is spent by a fetched tx is refetched (stats stay exact).
- **Quick refresh, phase 2** (background, progressive, cancelled on navigation and on forget; the first failure stops all workers): every other address holding a saved coin gets one `/address/:addr/utxo` request, so both a spend and a new payment to that address are caught, and is refetched when its coins differ ("Verifying coins 40/150", then "(coins verified 150/150)"). On a chain where phase 1 found activity, the walk continues to the full saved gap limit past it, as the full scan does. Both phases use an uncached client (`createApiClient(cfg, signal, { fresh: true })`) and, on hosted APIs, one shared token bucket matching the full scan (burst 18, then one request per 3 s). New wallet txs are traced for the graph; saved traces are kept.
- **Not seen until the weekly full rescan:** a new payment to an address that already has history but holds no saved coin, and activity more than 20 unused addresses past the last used one when nothing nearer is used and the saved gap limit is larger. The 20-address window keeps phase 1 short on hosted APIs (a gap-300 window would be 600 requests, about 30 min); deeper walks happen once activity is found. `refresh.test.ts` checks that refresh + coin verification + frontier extension equal a full scan (infos and audit) over random histories with spends, an unconfirmed tx, a confirmation, a reorg and payments within the gap.
- **Forget and clear:** a module epoch per key (bumped by forget) and a global one (bumped by clear) are captured when a scan starts and checked inside the write transaction, so an in-flight refresh never resurrects a forgotten wallet. Forget/clear are broadcast to other tabs (`BroadcastChannel("aie-wallets")`), which drop their saved state; open connections close on `versionchange` so a clear is not blocked, and a clear still blocked after 5 s is reported in settings. Labels: last write wins between tabs editing the same wallet.
- **Full rescan:** the "Full rescan" button, or automatically when the last full walk is older than 7 days, the gap limit setting is above the snapshot's, or the schema version changed (labels survive). A full rescan never walks less deep than the saved gap limit.
- **Request counts** (`src/lib/wallet/__tests__/refresh.test.ts`, mocked 250 used addresses, 150 coins, gap 300): full scan 2,550 requests; quick refresh phase 1: 41 (45 with one new payment), phase 2: 150 in the background (430 after a new payment: the walk continues to the saved gap of 300). Set `AIE_HARNESS_XPUB` (and optionally `AIE_HARNESS_API`, `AIE_HARNESS_GAP`) to run the same comparison against a real signet wallet; never commit a key.
- **Wallet bookmarks (opt-in):** "Bookmark this wallet" stores the raw xpub/descriptor in the `bookmarks` localStorage entry (`type: "wallet"`, with script type, network, grade, name and the snapshot key) only after a privacy dialog is confirmed. Wallet entries are validated on load and import (the key must parse); a file with wallet entries shows the same privacy warning first and imports them only after "I understand" (or imports the rest without them); exports exclude them unless unticked; cache "Clear" keeps them.
- **Wallet lock (vault v2):** `src/lib/backup/wallet-vault.ts` seals the raw xpubs/descriptors of wallet bookmarks in the `ami-wallet-vault` localStorage entry; each bookmark keeps only a placeholder (`wallet-locked:` + 16 hex, `placeholderFor`). One random data key seals the body and is wrapped by the password (PBKDF2-SHA256) and by any passkeys; v1 (sealed directly with the password) migrates on its first unlock. The bookmark-side operations are in `src/hooks/walletVault.ts`.
- **Sealed records (web, lock on):** the snapshot json in `aie-wallets` is sealed with the data key, as are the script type and backend of its `meta`; the clear meta keeps neither. The record's key is part of the sealed text, so a record moved to another wallet's slot does not open, and a record that does not open means a rescan. While the lock is on, requests skip the response cache. Native apps keep clear records (their store is the app's own).
- **Connect sheet:** `src/components/connect/ConnectWalletSheet.tsx` (state machine in `src/lib/connect/state.ts`, devices in `src/lib/connect/devices.ts`) walks device, import, confirm, connection, storage and sync (steps 1-6). It is opened from the landing page, the Wallets tab (`src/components/pages/WalletsPage.tsx`, `/wallets/`) and `#connect[=<device>]`. "Only this session" writes nothing: the wallet is gone after a reload, and the URL hash holds a placeholder (plus `&session=1`), never the key. Cancel on the sync step returns to the storage step and forgets only a scan that sheet created. Once the scan completes the sheet closes over the results and `WalletBar.tsx` (balance, grade, connection chip, saved-scan status, bookmark) takes over; below `sm` the saved-scan and bookmark group renders under the sticky bar, not in it. `SpendingWarning.tsx` appears in Create transaction and the Payjoin dialog on the hosted website only (not in the apps or on Umbrel). E2E: `e2e/connect-wallet.spec.ts` (including 390 px cases).
- **CLI:** out of scope. Each CLI run is a one-shot scan; its SQLite response cache already serves repeated runs, and a snapshot/refresh path would need its own flags and storage.

## Payjoin sending (BIP77 v2)

A watch-only wallet pays a Payjoin request from Create transaction (`src/components/wallet/payjoin/`, `src/lib/payjoin/`). v2 only; a v1-only `pj` and P2PKH or multisig wallets pay normally.

- **Engine:** `payjoin-send-rs/` (rust-payjoin pinned at rev `4cb8471`), built by `pnpm build:wasm:payjoin` into `public/wasm/payjoin/` and run by `public/workers/payjoin.worker.js` (plain JS, `{ id, fn, args }`). The facade `loadPayjoinEngine` (`engine.ts`) is imported lazily: worker, WASM and module load only when a v2 `pj` URI is entered in a loaded wallet, or at start-up when an open session exists (`e2e/bundle-split.spec.ts` guards this). The apps use the same crate through Tauri commands (`src-tauri/src/payjoin.rs`: `payjoin_parse_uri`, `_check`, `_start`, `_next_request`, `_process_response`, `_resume`, `_version`), JSON in and out, with relay requests going through `http_fetch`.
- **Session records:** a lock (psbt-builder reservation of the coins, fallback data) plus a progress log (the engine's events), stored by `store.ts` whatever the "Persist cache" setting: web IndexedDB `aie-payjoin`, apps the `payjoin-sessions` namespace of the native store. Creation is atomic (lock, progress with the `start` events and the used-mailbox hash before the first POST); every later change is one compare-and-set `transition(id, expectedUpdatedAt, ...)`, serialized per session. The proposal is saved before Check shows, and `payjoinTxid` before the Payjoin is broadcast. A row that fails to parse is reported in `open().corrupt` without hiding other sessions; only `discardCorrupt` drops it. Records go after a terminal state is shown and the payment has 1 confirmation; the used-mailbox hash is kept forever. No record holds the xpub, derivations or labels.
- **Machine, runner, provider:** `machine.ts` is the pure state machine (screens, outcomes), `runner.ts` polls the relay and applies transitions (watching the chain for the fallback and the payment), `lease.ts` gives one tab at a time the right to poll (Web Locks or localStorage lease, BroadcastChannel to the others), `usePayjoinSessions.ts` (`PayjoinSessionsProvider`) owns the controllers and resumes open sessions at start-up. `signer.ts` holds the per-wallet signer answer (Trezor and BitBox02 blocked, Keystone, Passport, SeedSigner unverified).
- **Fee and size:** fee contribution is `min(recommended, change - dust)` with `clamp = false`, `recommended = feeRate * INPUT_VB[recipient script type]`. The signed Original is stripped (no xpub, keypath, or segwit `non_witness_utxo`) to at most `PJ_MAX_ORIGINAL_BYTES = 5200` bytes (message A is padded to 7168).
- **Relays:** `relays.ts`: https only, random per session from the payjoin.org/mailroom list (`https://pj.bobspacebkk.com`, `https://pj.pow.plan-b.foundation`, `https://payjoin.lab.vinteum.org`), never one run by the directory's operator (same last two DNS labels). The "Payjoin relay" setting (`ami-payjoin-relay`, Advanced settings) overrides the list. The BIP21 URI is never written to the URL hash, and no backend request about the recipient's inputs or outputs happens before broadcast.
- **Tests:** unit tests next to each module; `cd payjoin-send-rs && cargo test --locked` (needs `PAYJOIN_MAILROOM_BIN`); `cd src-tauri && cargo test --locked`. End to end: `scripts/payjoin-test-stack.sh` starts a local payjoin-mailroom (directory and relay) and a receiver bot; `NEXT_PUBLIC_PAYJOIN_TEST=1 pnpm build` writes `out-payjoin/` (relay `http://localhost:3502`), then `PAYJOIN_E2E=1 pnpm exec playwright test e2e/payjoin-send.spec.ts e2e/bundle-split.spec.ts` and, with the sender bot as shared state, `PAYJOIN_E2E=1 pnpm exec playwright test e2e/payjoin-receive.spec.ts --workers=1`. `e2e/native/payjoin.spec.ts` runs against `out-native` with the engine answered in Node.

## Payjoin receiving (BIP77 v2)

Design: `docs/superpowers/specs/2026-12-10-payjoin-receive-design.md`. A watch-only wallet asks to be paid with Payjoin from the Receive screen (`src/components/wallet/receive/ReceiveScreen.tsx`, Payjoin switch in `src/components/wallet/payjoin/receive/`, logic in `src/lib/payjoin/receive/`). Website, desktop and Android apps (Android only while the app is open: polling stops in the background and catches up on resume). The website runs the `recv_*` WASM exports (`payjoin-send-rs/src/wasm.rs`) in the sending worker (`public/workers/payjoin.worker.js`, one engine instance for both), takes keys from the repo copy then the bundled file (no relay bootstrap in a browser), keeps the session (with its HPKE key) in IndexedDB unencrypted until the request ends (the key works for at most 24 h), refuses a WASM build without the `recv_*` exports before any key fetch (`missing_exports` in the worker, copy `wallet.payjoin.receive.outdated`), and on mainnet shows the experimental warning with a confirm on every turn-on. Marked Experimental.

- **Engine:** `payjoin-send-rs/src/receive.rs` (same crate and `Engine` as sending, JSON in and out through `json_api::recv_*`), reached by the facade `loadReceiveEngine` (`receive/engine.ts`): Tauri commands in the apps (list below). The facade loads only when a receive session starts or exists (`e2e/bundle-split.spec.ts`).
- **OHTTP keys** (`receive/keys.ts`): apps try the relay CONNECT bootstrap (`payjoin_ohttp_keys`, two relays not run by the directory's operator), then the repo copy of the key file (`KEYS_URL` on raw.githubusercontent.com, fetched only when a session starts, cached 24 h under `ami-payjoin-ohttp-keys`), then the bundled `src/lib/payjoin/ohttp-keys.json`; the website tries the repo copy, then the bundled file. The repo file counts only with `version` 1, under 16 KiB, built-in directory URLs only and no older than the bundled one. `node scripts/update-ohttp-keys.mjs` refreshes the bundled file before each release. The directory is never contacted directly; the QR shows only after its gateway answered the first poll. A key rejection (HTTP 400 with the `#ohttp-key` problem type) counts once a second relay returns it, then the next key source is tried, else the session ends with the "key changed" copy.
- **Records:** receive records (`role: "receive"`) in the same store as sending (`store.ts`: web IndexedDB `aie-payjoin`, apps the `payjoin-sessions` namespace), written by compare-and-set only. The permanent seen set holds `sha256(outpoint)` of every sender coin answered, and the addresses handed out are kept per wallet (never shown again). At most `MAX_OPEN_RECEIVE` (5) open sessions per wallet; a warning at `GAP_WARN` (20) unpaid given-out addresses in a row.
- **Machine and runner:** `receive/machine.ts` (pure; states `open`, `checking`, `contribute`, `sign`, `posting`, `posted`, `fallback`, `confirming` and the terminal `received-payjoin`, `received-plain`, `ended`, `expired`) and `receive/runner.ts`, driven by `usePayjoinSessions.ts` like sending. Timers come from the record (session 24 h, signature window 15 min from the Original's arrival, proposal window 15 min after the post), so a restart resumes them after one address check. The runner gives up on a transient failure after a fixed number of tries: **3** before the first gateway answer (`CONNECT_TRIES`: the servers count as unreachable and the request ends), **5** failed proposal posts (`POST_TRIES`: the Original is broadcast), **3** relays for an error reply to a refused Original (`ERROR_POST_TRIES`: the sender falls back on its own). Between tries the backoff doubles from 2 s to 60 s.
- **Checks and the coin:** `receive/checks.ts` answers the BIP78 checklist from wallet data only (owned inputs by outpoint or script, the seen set, outputs paying the wallet, local signature check of the Original); `receive/coins.ts` picks the contributed coin from a fresh refresh of the wallet's own addresses (confirmed, not frozen, not reserved, the sender's script type, fee ceiling `min(50, max(1, fastest))` sat/vB on the receiver's share). The chosen coin is reserved (excluded from plans, "In Payjoin" chip) until an outcome.
- **Signing:** `receive/psbt.ts` checks the engine's proposal against the Original (`preSignCheck`), rebuilds it for the signer (`rebuildForReceive`), offers the compatibility copy after "My device refused this" (`compatibilityCopy`, remembered per wallet) and checks the signed copy (`checkReceiveSign`). Trezor and BitBox02 are blocked.
- **Privacy:** the backend is asked only for the session address's history, the wallet's own addresses, the fee estimate, the contributed coin's parent transaction (raw hex, non-taproot wallets only, for the signer) and, on fallback, the Original's broadcast; never the Original's or the Payjoin's txid or the sender's coins. The URI never enters the URL hash.
- **Tests:** unit tests next to each module; Rust round trip in `payjoin-send-rs/tests/receive_roundtrip.rs`. End to end: `scripts/payjoin-test-stack.sh` also starts the sender bot `pj-test-sender` (control API on 127.0.0.1:3511: `POST /mode` with `answer`, `patient:<s>`, `give-up:<s>`, `never`, `reuse`, `own-input`, `high-minfee` or `v1`; `POST /pay` with a URI; `GET /state` lists what it published for the chain mock; `GET /original`), and writes the stack's keys to `src/lib/payjoin/__tests__/ohttp-keys.local.json`, which `e2e/payjoin-receive.spec.ts` serves at `KEYS_URL` (web, real engine built from source in the CI Payjoin step). `e2e/native/payjoin-receive.spec.ts` runs against `out-native` with the receive engine and `payjoin_ohttp_keys` answered in Node and the signature from tauri-mock's `hw`.

### Phase 0 spike record

The receiver lives in `payjoin-send-rs/src/receive.rs` beside the sender (same `Engine`, same reply format); `json_api::recv_*` takes structs as JSON strings (`answers`, `candidates`, `events`) and the apps call it through `payjoin_recv_create`, `_next_request`, `_process_response`, `_original`, `_check`, `_contribute`, `_to_sign`, `_finalize`, `_cancel`, `_classify`, `_close`, `_resume` (`src-tauri/src/payjoin.rs`). Recorded 2026-12-10:

- **Proposal sizes** (`proposal_size`, message B limit 7,088 bytes after the ellswift key and tag): the unit fixture (two sender inputs, one P2WPKH and one P2TR with `non_witness_utxo`, two outputs) plus one P2WPKH receiver coin is 374 bytes unsigned and 485 bytes with the receiver's witness; with a P2SH-P2WPKH receiver coin, 400 bytes unsigned. `recv_contribute` refuses above 7,088 - 128 (own-witness margin), `recv_finalize` above 7,088 once signed. The mailroom round trip (`tests/receive_roundtrip.rs`) prints its own sizes (`spike:` line): pending, verified in CI.
- **Nested P2WPKH weight path:** a `p2sh-p2wpkh` candidate becomes `InputPair::new(txin, psbt::Input { witness_utxo, redeem_script }, None)`. The library's `expected_input_weight` sees a P2SH UTXO, reads the redeem script from the PSBT field (unsigned input), finds a P2WPKH witness program and uses `NESTED_P2WPKH_MAX` (23-byte script_sig, 72 + 33 byte witness): 364 wu, 91 vB, so 4,550 sats at the 50 sat/vB ceiling. Checked by `nested_p2wpkh_candidate_builds` (receiver fee 91 sats at 1 sat/vB). A redeem script not matching the UTXO is refused before the library sees it.
- **Round trip against two mailrooms:** `tests/receive_roundtrip.rs` (create, first poll answered by the gateway, Original from this crate's sender, `recv_original` on the library-produced session, checks, contribute, real P2WPKH signature, finalize, post, the sender's `process_response` yields the proposal; a key config from another mailroom gets `key-rejected`). Needs `PAYJOIN_MAILROOM_BIN`: skipped locally, run in CI.
- **CONNECT against an `http` local directory:** `payjoin_ohttp_keys` unit tests run against local CONNECT and SOCKS5 stubs (plain CONNECT, SOCKS, non-2xx CONNECT, redirect, oversize body, timeout, release refusal of `http://`): run in CI (`cd src-tauri && cargo test --locked payjoin::`). Against the local stack's mailroom relay: pending, verified in CI or by the user.
- **Public mailroom over Tor:** pending, verified by the user (needs live network and built-in Tor).
- **Network of the session address:** `recv_create` does not know the wallet's network (it parses the address unchecked). The TS caller (receive address choice, `src/lib/payjoin/receive/`) must check the address against the wallet's network before `recv_create`.

## USB hardware wallets (desktop app)

The desktop app signs on a USB hardware wallet (`src-tauri/src/hw.rs`, `src/lib/hw/index.ts`, `src/components/wallet/sign/UsbPanel.tsx`). The website and Android are unchanged.

- **Library:** [bhwi](https://github.com/wizardsardine/bhwi) 0.1.1: `bhwi-async` and `bhwi-async-transport` from crates.io (exact versions, desktop target only), and the core `bhwi` crate vendored in `src-tauri/vendor/bhwi` (`[patch.crates-io]`) with one change, its exact `=x.y.z` dependency pins relaxed to caret ranges (they clashed with arti's getrandom and held keyring's zeroize back); see its README. Sans-IO device interpreters plus native HID (async-hid, hidraw on Linux, no libudev), USB (nusb) and serial (tokio-serial without libudev) transports. Compiled devices: Ledger, Coldcard, Trezor, KeepKey, BitBox02, Specter-DIY. Jade is left out on purpose (its unlock calls the Blockstream PIN server with bhwi's own HTTP client, past the app's proxy and Tor). A BitBox02 pairs on every opening (no pairing data is persisted): `hw::set_pairing_prompt` emits the code as the `hw-pairing-code` event and UsbPanel shows it to compare with the device.
- **Commands:** `hw_list` (no device I/O), `hw_fingerprint(id, network)`, `hw_xpub(id, path, network)` (Read from device compares it with the wallet's key), `hw_sign_psbt(id, psbt_base64, network, fingerprint)` (bhwi's `signing::sign_psbt`: one `sign_tx` per wallet policy on a Ledger; refused with `mismatch` unless the device's fingerprint is the one the UI checked). `id` is bhwi's discovery path; emulators and TCP endpoints (`tcp:` or a socket address) are refused with `invalid`. Each call opens the device, runs the unlock handshake (a Ledger must run "Bitcoin" on mainnet, "Bitcoin Test" otherwise, else `wrong-network`) and one operation, capped at 5 minutes (`transport`); a tokio Mutex allows one at a time (a second call gets `busy`, and the UI keeps its device list). bhwi futures are not Send, so each runs in `spawn_blocking` with a current-thread runtime. Errors are stable codes: `not-found`, `locked`, `busy`, `rejected`, `unsupported`, `transport`, `wrong-network`, `account-path` (a Ledger cannot infer a wallet policy for the PSBT's account path), `mismatch`, `invalid` (argument validation, before any device I/O). `hw_display_address(id, path, script_type, network, fingerprint)` shows the receive address at `path` on the device (bhwi `DisplayAddress::ByPath`, `display: true`, the script type as the address format; a Ledger infers the single-sig policy from the path's purpose) and returns the address it derived; refused with `mismatch` unless the device's fingerprint is the wallet's. The Receive screen's Verify on device (desktop app, wallet fingerprint and account path known) compares it with the shown address. On Android the commands exist as stubs that answer `unsupported`; they are granted in `capabilities/desktop.json` only. Trezor Model T/Safe take the PIN on the device; a Trezor One or KeepKey that needs a PIN matrix or host passphrase answers `locked` (no host PIN entry yet).
- **UI:** SignStep lists "Device (USB)" (`psbt-tab-usb`) first when `IS_NATIVE && !IS_MOBILE_APP`; it is not the default (the last-used tab is remembered, else File). The device's fingerprint must be one of the PSBT inputs' (`psbtFingerprints`); the signed PSBT goes through the same check as a pasted one (`matchSigned`, or the Payjoin dialog's own check). With `payjoin`, Trezor and BitBox02 are refused (`signerSupport`). An empty list on Linux links the HWI udev rules. Key origin fields get "Read from device (USB)": disabled until the account path is valid (hint "Enter the account path first"), it uses the single connected device (several or none is an error), and the device's xpub at that path must match the wallet's key (`sameXpub`), else "This device holds a different wallet."; a device-filled fingerprint is cleared when the path changes afterwards. A BitBox02 is not read on mount (each read pairs): its fingerprint is read and checked on Sign.
- **Tests:** `cd src-tauri && cargo test hw::` (validation and error mapping, no device), `src/components/wallet/__tests__/SignStepUsb.test.tsx`, `e2e/native/usb-signing.spec.ts` (hw_* answered in Node by tauri-mock's `hw` option). A real device is needed for everything below the IPC.

## Services

Third-party services (Wabisator, Whirlpool stats, the Payjoin Dev Kit dashboard, P2P venues) are never called directly by the browser.

- **Registry:** `src/lib/services/registry.json` is the single source of truth (service, base URL, routes, RPC methods, param validators). The worker bundles it; the sidecar ships a committed copy (`umbrel/tor-proxy/services.json`).
- **`/svc` routes:** `/svc/<service>/<path>` on the coinjoin-stats worker (public site, `workers/coinjoin-stats/svc.js`) and `/tor-proxy/svc/...` on the Tor sidecar (self-hosted, `umbrel/tor-proxy/svc.js`). The worker serves nothing else (the legacy `/whirlpool/*` and `/liquisabi/api` routes are gone). A POST route with a `fixedBody` forwards exactly that body and never the client's (`serviceFixedPost` in `src/lib/services/client.ts`); it must be `aggregate`, else 500 MISCONFIGURED.
- **Classes:** `aggregate` routes carry no user data and may be cached. `lookup` routes carry a user txid: never cached, never retried automatically.
- **`LookupConsent`:** `src/lib/services/consent.ts`. A lookup request is refused unless the caller holds a consent minted by `grantLookupConsent` for exactly those txids (normalized). The consent is granted by the click on the card.
- **Where the card is mounted:** `ServiceCheck` (`src/components/services/`) in `Results.tsx` (tx and address results, not local PSBT/raw-tx results) and `WalletResults.tsx`. It is not rendered with 0 eligible txids, never starts on its own, and results never touch scores, caches, history, URL or exports. Caps: 10 txids per address, 50 per wallet (`selectTxids`).

## Observatory (WabiSabi tab)

Backed by Wabisator, not LiquiSabi. Only the four aggregate RPC methods are used; a visitor txid is never sent (search runs on the loaded data).

- **Data:** `src/lib/observatory/wabisator-client.ts` calls `serviceRpc("wabisator", "/api.php", ...)` for `flow-map` (`until` floored to 300 s, `since = until - days*86400`), `coordinators-status`, `volume-history`, `rounds-paginated`. Hooks in `src/hooks/useWabisator.ts` poll only while the page is visible and keep the last good data on failure (flow-map 20/60/120 s for 1/7/30 d, status 10 s, volume 600 s, rounds 60 s).
- **Models:** `sky-model.ts` (scene, star layout, replay clock, particle caps), `board.ts` (live round cards), `coordinator-page.ts`, `obs-search.ts` (txid/date), `coordinator-palette.ts`, `obs-format.ts`.
- **Components:** `src/components/observatory/wabisabi/`: `WabiSabiTab` (sections, sticky sub-nav with scroll-spy), `SkyMap` + `sky-renderer` (canvas), `Timeline`, `Ticker`, `StatsStrip`, `TableView`, `LiveBoard`/`RoundRow`, `CoordinatorPage` (`VolumeHistoryChart`, `RoundsTable`), `RemixFlows`, `ObsSearch`.
- **Routes:** each tab is a static route (`/observatory/wabisabi/`, `/observatory/whirlpool/`, `/observatory/payjoin/`, `/observatory/p2p/`) with its own metadata, OG images and JSON-LD (`src/app/seo-routes.ts`); `/observatory/` is the Privacy Observatory hub (Overview, its own `SEO_ROUTES.observatory` entry). Tabs are links between the routes. Old hub links (`/observatory/#p2p&cur=EUR`, and WabiSabi states such as `#period=7`) redirect to the tab route keeping the rest of the hash (`legacyObsRedirect`). The shell (`ObservatoryPage`) renders the active tab's attribution; tabs report their fetch time through `onUpdated`.
- **URL state:** `useObsState` / `obs-hash.ts`: the tab comes from the path (`obsRouteTab`), the rest from the hash: `/observatory/wabisabi/#period=1|7|30&coordinator=<key>&tx=<txid>&view=map|table`. Unknown coordinators and malformed txids are dropped.
- **e2e:** `mockObservatoryApi` serves the aggregate methods from `src/lib/observatory/__tests__/fixtures/wabisator/`.

## Observatory (Overview hub)

`src/components/observatory/OverviewTab.tsx`: one card per tab (what it covers, its source, a link). Live numbers are fetched once on mount (`usePolled(key, fn, 0)`) through the tabs' own clients and caches: WabiSabi coordinators online and 24 h volume (`coordinators-status`), Whirlpool unspent pool liquidity (`summary`), Payjoin session ceiling (panel 9). The P2P card shows no number (its data opens Nostr sockets). A failing source keeps its card with "Live number unavailable".

## Observatory (Whirlpool tab)

`src/components/observatory/whirlpool/` (`WhirlpoolTab`, `WhirlpoolPoolCard`, `RecentCyclesTable`, `ObservatoryHero`, `SyncPill`), data from `whirlpool-client.ts` through `src/hooks/useWhirlpool.ts` (fetch on mount and on window focus, no polling).

## Observatory (Payjoin tab)

Weekly Payjoin v2 relay counts from the Payjoin Dev Kit public Grafana dashboard (payjoin.grafana.net). Spec: `docs/superpowers/specs/2026-12-16-observatory-payjoin-design.md`. Never an on-chain estimate (see `docs/privacy-engine.md` Non-Heuristics).

- **Registry:** service `payjoin-metrics`, three POST `aggregate` routes (panels 5, 7, 9; ttl 3600) with a `fixedBody` (weekly interval, one year). The public dashboard token is in the route paths; a rotated token is one registry edit. The apps call payjoin.grafana.net directly with the same body.
- **Client:** `src/lib/observatory/payjoin-client.ts`: `parseWeeklySeries` (ragged per-operator Grafana frames to weeks; each timestamp is the sample date, the week ENDING that date), `parseLatestWeek` (panel 9: mailbox, completed, started, sheds per operator), `sessionCeiling` (floor(entries / 2)). Normalized results cached in IndexedDB for 1 h. Hooks `usePayjoinMetrics` / `usePayjoinLatest` fetch once.
- **UI:** `src/components/observatory/payjoin/PayjoinTab.tsx` (headline from panel 9, the week from panel 7's last date; caveats box; stacked bars `src/components/observatory/WeeklyBars.tsx`; operators table; requests completed per week). Operator colours: domains sorted, each on a `--coord-*-fg` token.
- **e2e:** `mockObservatoryApi` serves the panels from `src/lib/observatory/__tests__/fixtures/payjoin/`; `failP2pRoute(page, "/svc/payjoin-metrics/")` makes them 502.

## Observatory (P2P markets tab)

Live KYC-free offers from RoboSats (whole federation), Mostro and HodlHodl. Spec: `docs/spec-observatory-p2p.md`. Every route is `aggregate`; nothing about the visitor is sent.

- **Registry capabilities:** services may omit `base` (onion-only RoboSats coordinators: the worker answers `404 ONION_ONLY`, the client never asks it; `isReachable(service, isUmbrel)` decides), list `relays` / `onionRelays`, and routes may carry `fixedQuery` (appended, never overridable) and the `offset` validator (HodlHodl pagination). A route with a `nostr` block makes the proxy run that fixed filter against the relays and return one snapshot `{ events, relays, fetchedAt }` (`workers/coinjoin-stats/nostr.js`, `umbrel/tor-proxy/nostr.js`); it must be GET `aggregate`.
- **Mostro allowlist:** anyone can publish `y=mostro` events, so `mostro-nostr.p2p.instances` in the registry lists known instances (source in `instancesSource`: mainnet instances with live orders and completed trades on the three relays, recorded 2026-10-07). Unlisted instances' offers are shown with an "Unlisted instance" chip but never count toward the headline, medians, depth, board or volume. Add one by PR after checking it trades.
- **Robustness:** a snapshot is 502 unless at least one relay sent EOSE (CLOSED or a NOTICE first is an error), so timeouts never replace a good book; events over 16 KiB are dropped, collection stops before 4 MiB, the sidecar caps ws frames at 256 KiB and allows plain http/ws only for .onion. Fixed-price orders (sats for a fixed fiat amount) get their premium computed against the index; expiry is judged on the snapshot clock.
- **Pure modules:** `src/lib/observatory/p2p/`: `nostr-verify.ts` (NIP-01 id + BIP-340 Schnorr, verified in the browser), `normalize-robosats.ts` / `normalize-mostro.ts` / `normalize-hodlhodl.ts` (one `P2pOffer` schema; trader names, content, titles and descriptions are never read), `sanitize.ts` (payment methods and notices), `market.ts` (index, markets, depth, board, headline), `volume.ts`.
- **Data:** `p2p-client.ts` + `src/hooks/useP2p.ts` (`useP2p`, `useP2pHistory`), polled with `src/hooks/usePolled.ts`: orders 30 s, coordinator info 60 s, index and Mostro info 300 s, HodlHodl 60 s; history (1 h) and Mostro trades (600 s) load when the Volume section nears the viewport. Each source reports `ok`, `partial`, `stale`, `down` or `loading`.
- **Components:** `src/components/observatory/p2p/`: `P2pTab`, `P2pHeadline`, `SourceStrip`, `MarketSelector`, `DepthWall`, `OfferList` (+ `offer-facts`), `PremiumBoard`, `VenueSection`, `P2pVolume`, `P2pFooter`. Colours: `--p2p-*` tokens in `globals.css`, read through `venue-palette.ts`.
- **URL state:** `/observatory/p2p/#cur=EUR&side=sell&venue=robosats,mostro&view=table&coordinator=<key>`; `cur`, `side` and `venue` replace the history entry.
- **e2e:** `mockObservatoryApi` also serves the P2P routes from `src/lib/observatory/__tests__/fixtures/p2p/` (signed sample for both order snapshots, since redacted events fail verification); `failP2pRoute` makes one route 502.

## Key design decisions

1. Static export (`output: "export"`), GitHub Pages; CSP via `<meta>`.
2. `@scure/btc-signer` / `@scure/bip32` for PSBT and xpub derivation; no bitcoinjs-lib.
3. `useSyncExternalStore` for localStorage state; cache parsed JSON for referential stability.
4. Loader tick: 50ms between heuristic steps in the browser, 0 in Node and tests (`setTickDelay`).
5. Hash routing for shareable scans; `hashchange` listener for back/forward.
6. `motion/react` (not `framer-motion`); Tailwind CSS 4 with `@theme inline`.
7. AbortController per scan; stale scans cannot overwrite newer results.
8. Boltzmann runs in a WASM worker pool (`public/workers/boltzmann.worker.js`), auto-computed for small txs.
9. Entity filter: EIDX v2 binary index (core auto-loaded, full index optional) plus OFAC overlay.
10. i18n: 6 locales (en, es, pt, de, fr, pl) in `public/locales/`.

## Common gotchas

1. Finding ids must be unique; multiple OP_RETURN outputs get `h7-op-return-{n}`.
2. Whirlpool = 5 equal outputs at a known denomination; WabiSabi = 20+ inputs/outputs.
3. `fmtN()` (not bare `toLocaleString()`) in analysis text.
4. PSBTs and raw transactions are analyzed in memory: never put in the URL hash, history, bookmarks or cache.
5. The `pj` hash key (`#tx=<txid>&pj=1:<in>:<out>`) is a user-provided Payjoin ownership claim. `payjoinFromUrl` / `payjoinOptsFor` (`src/lib/analysis/detect-input.ts`) read it from a pasted explorer link (`.../tx/<txid>#pj=...`) and `useScanner` carries it into the result hash; `usePayjoinClaim` reads it from the hash only when the hash's `tx` is the result's txid, and its `hide` drops it with `replaceState` (no rescan). `PayjoinCard` (`src/components/results/`) shows the Clear view and Everyone else's view; `EvidencePanel` passes the same claim and view to `TxStage` as its `payjoin` prop, which colors the diagram by party in the Clear view and turns on the Analyst view in the other. Parsing, net amounts and readings are in `src/lib/view/payjoin-claim.ts`. The claim never reaches a request, storage, the share link or the copied report (`withoutPj`), and never changes a finding or the score (privacy-engine.md, Non-Heuristics).

## Workflow

```bash
pnpm dev          # Dev server on :3000
pnpm build        # Static export to out/
pnpm lint         # ESLint, --max-warnings 0
pnpm type-check   # tsc --noEmit
pnpm test         # Vitest (see docs/testing.md)
pnpm test:e2e     # Playwright against out/
```
