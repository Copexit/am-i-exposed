# Native Apps Roadmap: native feel, native capabilities

> Companion to [plan-desktop-app.md](./plan-desktop-app.md) (v1: Tauri wrapper, first-run backend window, release CI, shipped on `feat/native-apps`). This document covers everything after the wrapper: making the desktop and Android apps look, behave and perform like native apps, and moving to Rust what benefits from it. Status: roadmap, decisions marked **(decide)** need the owner.

## Why

v1 is the website in a window. It works, but it reads as a web page: a marketing landing (Analyst Lens, How it works), a site header with page links, a site footer with credits and GitHub, text that selects on every drag, a pointer cursor on every button, page-level rubber-band scrolling, a browser context menu, copy that says "this browser". A native user expects an app: a sidebar or tab bar, a menu bar, a status bar, native dialogs and menus, keyboard shortcuts, windows that remember their size, and no marketing.

## Principles

1. **The web stays the primary product.** Every native change is behind a build-time switch. The website, Umbrel and StartOS builds stay byte-identical when the switch is off (constant folding, as with `NEXT_PUBLIC_VIDEOS`).
2. **One codebase, one analysis engine.** Heuristics, scoring, findings and recommendations stay TypeScript, shared with the web and the CLI, guarded by the golden corpus. Rust takes over transport, storage, heavy compute and OS integration, never analysis logic.
3. **Feature code never imports Tauri.** It calls capability functions in `src/lib/platform.ts` (`openExternal`, `saveFile`, `confirm`, `scanQr`, ...), each with a web implementation. Tauri imports live only there, behind `IS_NATIVE`, loaded dynamically.
4. **Platform conventions, not a fake OS.** Native window decorations and native menus; the app's own visual identity (colors, severity palette, typography for data) stays. No imitation of macOS widgets on Windows or the reverse.
5. **The app knows it is installed.** Everything on the website that exists to convince a visitor (the "Am I exposed?" hero and its tagline, the Analyst Lens demo, How it works, CTAs, install prompts, footer credits, SEO) is pointless once someone installed the app: they already decided. The native build opens straight into the tool, like any installed app opens into its main view.
6. **Privacy rules get stricter in native, never looser.** No telemetry, no logs, no update pings unless opted in, and new OS surfaces (window titles, notifications, recents, screenshots) must not leak addresses or txids.

## Switches

| Switch | Kind | Values | Purpose |
|---|---|---|---|
| `IS_NATIVE` | build time (`NEXT_PUBLIC_DESKTOP`, exists) | `true` / `false` | Any Tauri build. Drops web-only code and marketing. |
| `NATIVE_TARGET` | build time (new `NEXT_PUBLIC_NATIVE_TARGET`) | `desktop` / `mobile` | Shell layout (sidebar vs tab bar), mobile-only capabilities, core vs full entity data. |
| `data-native`, `data-os` | runtime attributes on `<html>`, set pre-paint | `macos` / `windows` / `linux` / `android` | CSS conventions per OS (scrollbars, shortcut glyphs, title bar insets). OS from `@tauri-apps/plugin-os`, or `navigator.userAgent` in the pre-paint script, corrected after load. |
| i18n context `native` | runtime (`t(key, { context: "native" })`) | `key_native` variant | Copy that differs in the app ("this device" instead of "this browser"). Only keys that need it get a `_native` variant. |

`scripts/desktop.mjs` gains a `--target mobile` flag that sets `NEXT_PUBLIC_NATIVE_TARGET`, and a prune step that deletes pages the app never routes to (see "Web-only inventory").

---

## 1. Web-only inventory: what native builds drop or replace

Found in the current code. "Drop" means not rendered and, where possible, pruned from `out/`.

### Chrome

| Web element | File | Native replacement |
|---|---|---|
| Site header with page links (Graph, Observatory, Guide, Self-Host, About), logo link, settings popover | `src/components/chrome/SiteHeader.tsx`, `nav.ts`, `ApiSettings.tsx` | **Desktop:** sidebar + content toolbar (section 2). **Mobile:** bottom tab bar + top app bar. Settings becomes a full pane (desktop: also `Cmd/Ctrl+,`). |
| Site footer (tagline, credits, CoinJoin map, P2P markets, Labeling, Spending checklist, Setup Guide, Agents & CLI, GitHub, version) | `src/components/chrome/SiteFooter.tsx` | **Drop.** Credits and version move to the About dialog; links to the sidebar or the Help menu. |
| Privacy notice strip ("which API sees your queries") | `src/components/chrome/PrivacyNotice.tsx` | Status bar backend indicator (desktop), settings row (mobile). Public mempool.space stays visibly flagged in medium severity. |
| Skip link | `SkipLink.tsx` | Keep (accessibility), it is invisible until focused. |
| PWA install prompt, service worker, manifest | `InstallPrompt.tsx`, `public/sw.js`, `useScanner.ts` registration, `public/manifest.json` | **Drop.** No service worker in native (entity data updates move to Rust, section 6). |
| JSON-LD, Open Graph, Twitter cards, canonical, sitemap, breadcrumbs | `layout.tsx` metadata, `BreadcrumbJsonLd.tsx`, `opengraph-image.tsx`, `generate-sitemap.mjs` | **Drop** (harmless but dead weight; prune OG images). |
| 404 page | `src/app/not-found.tsx` | Unreachable in the app shell; navigation errors return to Scan. |

### Home (landing)

| Web element | File | Native replacement |
|---|---|---|
| Hero ("The chain is public. Someone is always looking." / "Am I exposed?" / tagline) with glass UTXO field, counter, trust list, scroll cue | `home/Home.tsx`, `GlassField.tsx`, `field-*.ts` | **Native Scan screen:** focused input (address, txid, xpub, PSBT, file drop, QR), recent scans, saved wallets, backend status. No animation field. |
| Analyst Lens (wallet view vs analyst view demo, example txs) | `home/LensStage.tsx`, `LensExplainer.tsx`, `lens-model.ts` | **Drop.** Optional: one "Try an example" link in the empty state. |
| How it works | `home/HowItWorks.tsx` | **Drop** (moves to Help > Guide). |
| Promo card, self-host row | `home/PromoCard.tsx`, `SelfHostRow.tsx` | **Drop** (backend is configured in the app). |
| Page CTAs, tip jar, social share buttons | `PageCta.tsx`, `TipJar.tsx`, `ShareButtons.tsx` | CTAs dropped. Tip jar in About. Social share replaced by native share (mobile) or "Copy web link" (desktop), see 4.9. |

### Pages

| Route | Native fate |
|---|---|
| `/` scanner | Kept, as the Scan screen. |
| `/graph/` | Kept, a sidebar section. |
| `/observatory/` (CoinJoin, P2P) | Kept, a sidebar section. Data fetched directly, no Cloudflare worker (section 6). |
| `/guide/`, `/guide/*`, `/faq/`, `/glossary/` | Kept as **Learn** (sidebar section on desktop, under "More" on mobile, plus Help menu items). Marketing blocks inside (CTAs) dropped. |
| `/setup-guide/` | Replaced by the backend window plus a "How to connect a node" help page; Tor and CORS instructions irrelevant in native are hidden. |
| `/about/` | Replaced by the About dialog (macOS: the standard About panel from the app menu). |
| `/welcome/`, `/agents/`, `/tutorial/` | **Dropped and pruned.** Agents/CLI becomes a Help menu link to the website. |

### Copy

- 29 English strings say "this browser" or "your browser" (55 mention "browser" at all). Each gets a reviewed `_native` variant ("this device", "this app"), in all 6 locales. A lint test fails when a key containing "browser" has no `_native` variant, unless allowlisted (e.g. "Tor Browser").
- Strings that address web visitors ("bookmark this page", "share this link", "install the app") are hidden in native.

### App icon

Native apps use the same icon as the Umbrel app (`copexit-umbrel-app-store/copexit-am-i-exposed/icon.svg`, the red eye), copied to `src-tauri/icons/app-icon.svg`; every platform size is generated from it with `pnpm tauri icon src-tauri/icons/app-icon.svg` (done on `feat/native-apps`). Follow-ups:

- Android adaptive icon: separate foreground (eye) and background (dark gradient) layers so launchers can mask it, plus a monochrome layer for Android 13+ themed icons.
- macOS: the icon is full-bleed; check it against the macOS icon grid (rounded rectangle with margin) and add a padded variant if it looks oversized in the Dock.
- The SVG uses two text glyphs (₿ and ?); convert them to paths in the source so regeneration never depends on installed fonts.
- Keep one source of truth: if the Umbrel icon changes, regenerate the app icons in the same release.

---

## 2. Shell and layout

### Desktop

```
┌──────────────────────────────────────────────────────────────┐
│ (native title bar / macOS unified toolbar)                   │
├────────────┬─────────────────────────────────────────────────┤
│ Scan       │ ‹ ›  [ search: address, txid, xpub, PSBT ]  ⋯   │  content toolbar
│ Wallets    ├─────────────────────────────────────────────────┤
│ Graph      │                                                 │
│ Observatory│              content pane (scrolls)             │
│ Learn      │                                                 │
│            │                                                 │
│ ─────────  │                                                 │
│ Settings   │                                                 │
├────────────┴─────────────────────────────────────────────────┤
│ ● own node  mainnet  block 927,000   Tor ●   entity data: full│  status bar
└──────────────────────────────────────────────────────────────┘
```

- **Sidebar:** Scan, Wallets (saved wallets and bookmarks, today inside Home's history), Graph, Observatory, Learn; Settings at the bottom. Collapsible (`Cmd/Ctrl+\`), remembers state. Uses the existing `isNavActive` logic.
- **Content toolbar:** back/forward (in-app history), the scan field always available (reuse `InlineSearchBar`), view actions (export, copy, open in graph) as icon buttons with tooltips.
- **Status bar:** backend (own node / Tor / public, color-coded), network, tip height (`useChainTip`), proxy state, entity data level. Clicking an item opens the matching settings.
- **Settings pane:** full-height pane with sections (General, Backend, Analysis, Cache and data, Appearance, Privacy), replacing the header popover. Reuses `AdvancedSettings` panels.
- **Window chrome (decide):** native decorations on all OS (recommended, zero risk). Optional on macOS only: `titleBarStyle: "Overlay"` with hidden title so the toolbar merges with the title bar (needs traffic-light padding via `data-os="macos"`). Custom-drawn title bars on Windows/Linux are not planned (they break snapping, accessibility and theming).
- **Density:** denser than the web (base 13-14 px, tighter spacing); a result's information hierarchy stays the same.
- **Typography (decide):** `system-ui` for interface chrome (SF Pro, Segoe UI, Cantarell, Roboto), Geist Mono kept for data (txids, amounts, addresses). Recommended: native fonts are the single biggest "not a web page" signal.
- **Multiple windows (later):** open a transaction or the graph in a new window (`Cmd/Ctrl+click`, File > New Window). Each window has its own in-app history.

### Mobile (Android, later iPad-style tablets)

- **Bottom tab bar:** Scan, Wallets, Observatory, More (Learn, Graph, Settings, About). Graph is reachable but not a tab (heavy on a phone).
- **Top app bar:** title of the current view, back arrow on sub-views, overflow menu for view actions.
- **Scan screen:** large input, a prominent QR button (native scanner, 4.10), paste button (explicit clipboard read on tap only), recent scans.
- **Edge-to-edge** with `env(safe-area-inset-*)` paddings; status bar color follows the theme.
- **Android back:** closes the open sheet or dialog first, then goes back in in-app history, then exits at the root (never leaves a half-closed state).
- **Sheets instead of popovers and dropdowns;** dialogs full-screen below 600 px width.
- **Tablets and landscape ≥ 900 px:** use the desktop layout (sidebar).
- **Keyboard:** `enterkeyhint="search"`, `inputmode` per field, no autocorrect/autocapitalize/spellcheck on data fields (also a web fix), content scrolls above the keyboard.

---

## 3. Behavior conventions (the "every scroll, every highlight" list)

All under `html[data-native]` in `globals.css` (or `data-os` where it differs), so the website is untouched.

### 3.1 Text selection

- `user-select: none` on the app shell (sidebar, toolbars, status bar, buttons, tabs, labels, headings, cards).
- Selectable on data and reading text, via a `.selectable` class (and `select-text` on existing data components): txids, addresses, amounts, xpubs, PSBT text, finding descriptions and evidence, Learn articles, code blocks, error details. Inputs and textareas always selectable.
- Double-click on a txid or address selects the whole value (`select-all` on monospace data chips). The existing 15 `select-none` uses stay.
- No selection highlight flash when clicking buttons or dragging over the shell.

### 3.2 Cursor and hover

- Default arrow cursor on buttons, tabs, list rows and toggles (desktop OS convention); pointer only on real links to external content. Override the ~300 `cursor-pointer` uses globally under `data-native` instead of editing them.
- Hover states subtle (background tint), no underline animations, no lift/scale effects.
- Focus rings only for keyboard focus (`:focus-visible`), in the accent color.

### 3.3 Scrolling

- **No page scroll.** The window never scrolls as a whole: `html, body { overflow: hidden; overscroll-behavior: none }`. Only content panes, the sidebar list and long tables scroll.
- **No rubber band / overscroll glow** on the shell; allowed inside content panes on macOS and Android, where it is the platform norm.
- **Scroll restoration per view:** going back to a result returns to the same scroll position (native expectation; today a view change starts at the top). Keyed by in-app history entry.
- **No smooth-scroll anchor jumps** for in-page sections (`SectionNav`): jump instantly, or scroll the pane only, never the window.
- **Scrollbars by OS:** macOS overlay (system), Windows thin with stable gutter (`scrollbar-gutter: stable`) so layouts do not shift, Linux thin.
- **Momentum and wheel:** native defaults; no JS scroll hijacking (check `WhenVisible`/reveal animations on the result page do not rely on window scroll).

### 3.4 Context menu

- The webview's default menu (Back, Reload, Inspect Element, Open link in new window) is suppressed everywhere except inside text inputs, where the platform Cut/Copy/Paste menu is kept.
- **Native context menus** (Tauri menu API) on:
  - txid / address / xpub chips: Copy, Copy as URI (`bitcoin:` for addresses), Scan, Open in graph, Open in explorer (own backend's explorer URL when set, see 4.2), Add label (BIP329).
  - selected text: Copy.
  - graph nodes: the existing graph actions (expand, hide, label) as a native menu.
  - saved wallets and recent scans: Open, Rename, Remove, Export.
- On mobile, long-press opens the same actions as a bottom sheet; the WebView long-press callout is disabled (`-webkit-touch-callout: none`).

### 3.5 Links and navigation

- Internal links navigate inside the pane; `Cmd/Ctrl+click` and middle-click on internal links do nothing (or open a new app window, once multi-window exists), never a browser window.
- External links (35 `target="_blank"` and `window.open` uses) go through `platform.openExternal()`, which uses `@tauri-apps/plugin-opener` (system browser).
- **Privacy prompt before leaving the app** for links that carry an address or txid to a third party (e.g. a mempool.space explorer link): "Opening this in the browser sends the transaction id to mempool.space from your IP address." Explorer links prefer the configured backend's explorer.
- No visible URLs, hash fragments or "copy link" of internal routes in native (see 4.9 for sharing).
- In-app history with back/forward buttons, `Cmd+[` / `Cmd+]` (macOS), `Alt+Left/Right` (Windows/Linux), mouse back/forward buttons, Android back.

### 3.6 Drag and drop

- Images, links and icons are not draggable (`-webkit-user-drag: none`).
- **File drop** (PSBT, raw tx, BIP329 labels, wallet backup) through Tauri's window drag-drop event, with a native-styled drop overlay. Gotcha: with Tauri's `dragDropEnabled` (default on), HTML5 `onDrop` never receives files on Windows, so the existing drop handlers in `AddressInput`, `InputExtras`, `QrScanner` and `InlineSearchBar` must receive files from the Tauri event instead (one adapter in `platform.ts`).
- Dragging a txid chip out of the app produces plain text (useful for notes), nothing else.

### 3.7 Zoom and text size

- Pinch-zoom and `Ctrl+wheel` page zoom off; View > Zoom In/Out/Actual Size (`Cmd/Ctrl +/-/0`) through the webview zoom API, remembered.
- Mobile: page zoom disabled in the viewport meta; text follows the OS font scale (Android font size setting) instead.

### 3.8 Startup and loading

- No white flash: the window starts hidden with `backgroundColor` matching the theme, and is shown after the first paint (`getCurrentWindow().show()` from the app shell).
- No full-screen spinners for chrome; skeletons only inside panes.
- Splash screen on Android uses the theme background and the logo.

### 3.9 Animation

- Marketing and page-transition animations off.
- The scan reveal timeline stays (it is product, not decoration) but runs at native pace (shorter durations) and respects the OS reduced-motion setting, as it does today.

### 3.10 Keyboard

| Action | macOS | Windows / Linux |
|---|---|---|
| Focus the scan field | `Cmd+L` or `Cmd+K` | `Ctrl+L` or `Ctrl+K` |
| New scan (clear) | `Cmd+N` | `Ctrl+N` |
| Open file (PSBT, tx, labels) | `Cmd+O` | `Ctrl+O` |
| Export report | `Cmd+E` | `Ctrl+E` |
| Print / save as PDF | `Cmd+P` | `Ctrl+P` |
| Settings | `Cmd+,` | `Ctrl+,` |
| Back / forward | `Cmd+[` / `Cmd+]` | `Alt+Left` / `Alt+Right` |
| Toggle sidebar | `Cmd+\` | `Ctrl+\` |
| Sections 1-5 | `Cmd+1..5` | `Ctrl+1..5` |
| Find in results | `Cmd+F` | `Ctrl+F` |
| Zoom | `Cmd +/-/0` | `Ctrl +/-/0` |

- Reload (`F5`, `Cmd/Ctrl+R`) disabled in release builds: native apps do not reload, and a reload drops in-memory analysis.
- Shortcuts are shown in menus (native rendering) and in tooltips with the right glyphs per `data-os`.
- `Cmd/Ctrl+F`: the webview has no find bar; an in-app find over the current result (findings, evidence) replaces it.
- Existing keyboard handling (45 files with key handlers, `useKeyboardNav`) is checked for conflicts with menu accelerators.

### 3.11 Dialogs and feedback

- Destructive confirmations (clear history, remove wallet, wipe data) use native message dialogs (`@tauri-apps/plugin-dialog` `ask`/`confirm`).
- In-app toasts stay for in-app events; OS notifications only for background events (wallet watch, section 6).
- Window title: "am-i.exposed" plus the section name ("Scan", "Graph"). **Never** an address, txid or wallet name: titles show up in task switchers, screen sharing and window managers' logs.

---

## 4. Native capabilities (Tauri plugins and core APIs)

Each line becomes a function in `src/lib/platform.ts` with a web fallback.

| # | Capability | Tauri piece | Replaces on web | Notes |
|---|---|---|---|---|
| 4.1 | App menu bar | core `Menu` API | header links | Must include the predefined Edit items (Undo, Cut, Copy, Paste, Select All): without them `Cmd+C/V` stop working in the macOS webview. Menus: App (About, Settings, Check for updates if opted in, Quit), File, Edit, View (sidebar, zoom, theme, network), Window, Help (Guide, Glossary, FAQ, Connect a node, Website, Report an issue). Windows/Linux: same menus in the window's menu bar. |
| 4.2 | External links | `plugin-opener` | `target="_blank"` | With the privacy prompt (3.5). |
| 4.3 | Open / save files | `plugin-dialog` + `plugin-fs` (scoped to the chosen path) | `src/lib/download.ts`, `bip329-io.ts`, `share-card.ts`, backup import/export, `<input type=file>` | Native save dialog with a sensible default name; webviews can silently drop `<a download>`. |
| 4.4 | Message dialogs | `plugin-dialog` | `window.confirm` / custom confirm dialogs | 3.11. |
| 4.5 | Clipboard | `plugin-clipboard-manager` | `src/lib/clipboard.ts` | Write freely; **read only on an explicit Paste action**, never on focus or startup. Optional setting: clear the clipboard 60 s after copying an address or xpub. |
| 4.6 | Window state | `plugin-window-state` | n/a | Size, position, maximized, per window. |
| 4.7 | Single instance | `plugin-single-instance` | n/a | A second launch focuses the running app and hands it any deep link. |
| 4.8 | Deep links and URI handler | `plugin-deep-link` | URL hash routing | `am-i-exposed://tx/<txid>`, `am-i-exposed://address/<addr>`. Optional, off by default **(decide)**: register as a `bitcoin:` handler so clicking a payment link offers "check this address before paying" (Destination check, which exists). Must never steal `bitcoin:` from the user's wallet silently. |
| 4.9 | Share | Android share sheet (small custom plugin or community `sharesheet`), desktop: copy | `ShareButtons.tsx` (social links), `navigator.share` | Shares the **report text** (export) or the share card image. "Copy web link" (am-i.exposed URL) is labeled as such, since whoever opens it queries the public mempool.space. |
| 4.10 | QR scanning | `plugin-barcode-scanner` (Android) | `QrScanner.tsx` (getUserMedia + zxing WASM) | Native camera UI, faster, no camera permission prompts inside the webview. Animated QR (BC-UR, BBQr) needs continuous scan mode; keep zxing on desktop webcams. |
| 4.11 | Haptics | `plugin-haptics` (Android) | n/a | Light tick when a scan completes, warning pattern on critical findings. Off with the OS setting. |
| 4.12 | Biometric unlock | `plugin-biometric` (Android) | wallet lock passphrase (`UnlockWalletsPrompt`) | Gates the encrypted store key (section 6.4). Desktop: passphrase; Touch ID / Windows Hello need small custom plugins, later. |
| 4.13 | Notifications | `plugin-notification` | n/a | Wallet watch alerts only (6.7). Content is generic ("A saved wallet received a payment that reuses an address"), never amounts or addresses, since notifications show on lock screens. |
| 4.14 | Tray / menu bar icon | core tray API | n/a | Only when wallet watch is on: status and "Open". |
| 4.15 | Print / PDF | core webview print | browser print | Print stylesheet for a result report; "Save as PDF" through the OS print dialog. |
| 4.16 | Privacy screen | core `setContentProtected` (desktop), `FLAG_SECURE` (Android) | n/a | Setting "Hide app content from screenshots and screen sharing" (and from Android recents). Default on for mobile **(decide)**. |
| 4.17 | Updates | `plugin-updater` (desktop), package installer intent (Android) | n/a | "Update available" notice and one-click self-update on desktop and Android; see section 6.10. **Opt-in only**; off means the app never contacts GitHub. |
| 4.18 | OS info | `plugin-os` | user agent | `data-os` and per-OS shortcuts. |
| 4.19 | Autostart | `plugin-autostart` | n/a | Only with wallet watch, opt-in. |

---

## 5. Settings unique to native

- **Backend** (exists): own node / Tor / public, change backend.
- **Tor:** external SOCKS5 proxy (exists) or built-in Tor (6.5).
- **Privacy:** privacy screen (4.16), clear clipboard after copy (4.5), confirm before opening explorer links (3.5), keep scan history (6.4), lock the app after N minutes idle (with 6.4).
- **Data:** entity data level (core / full) and update check (6.2), cache size, wipe all data (deletes the app data folder and keychain entries, then restarts).
- **Updates:** opt-in check, "update available" notice, one-click update (4.17, 6.10).
- **Integrations:** `bitcoin:` handler (4.8), wallet watch with notifications and tray (6.7), start at login.
- **Appearance:** theme (exists), zoom, compact density, sidebar on/off.

---

## 6. What moves to Rust

Ranked by value for effort. Each item keeps a TypeScript implementation for the web.

### 6.1 HTTP and proxy (done in v1)

All external requests through the `http_fetch` command (pooled reqwest client); SOCKS5 proxy; blocked until a backend is chosen.

### 6.2 Entity data in Rust

- **Today:** the full entity data (`entity-index-full.bin` 58 MB + `entity-filter-full.bin` 36 MB) is fetched into JavaScript memory (`filter-loader.ts`), and updates go through the service worker (`data-updater.ts`). On a phone that is ~100 MB of heap and a slow first lookup.
- **Native:** the files ship as Tauri resources (or download to the app data folder on update) and are memory-mapped in Rust. A command `entity_lookup(addresses: string[]) -> Match[]` answers batches. Resident memory near zero until pages are touched; startup instant.
- **Parity:** port the EIDX and Bloom readers to Rust with shared test vectors (the same addresses must match in both); a CI job runs both on the vectors.
- **Updates:** Rust downloads new data (through the proxy), verifies it against a published hash, swaps atomically. Replaces the service worker path.
- Android ships core data only, with an optional "download full data" in settings.

**Done (branch `n3/entity-rust`):**
- `src-tauri/src/entity.rs`: EIDX and Bloom readers over `memmap2` maps, the same checks and the same binary search step for step as `entity-index.ts` (duplicate 32-bit hashes resolve to the same record). Commands: `entity_core` (core index bytes), `entity_lookup` (batch, full data when open, else core), `entity_full_open`, `entity_full_check`, `entity_full_download`.
- No entity file is embedded in the binary any more (`scripts/desktop.mjs` drops `out/data`). The core index (6 MB) is a bundle resource on desktop and `include_bytes!` in the Android library (APK resources are compressed assets that cannot be mapped; `tauri.android.conf.json` drops the resource there). The full data (95 MB) is a download on every platform, from Settings: `https://am-i.exposed/data/` through the native HTTP client and the configured proxy, checked against `entity-data.json` (size and SHA-256, written by `scripts/entity-manifest.mjs` in `pnpm build`), into `<app data>/entity/<tag>/`, made current by renaming `entity/current`; old sets are removed after the swap or on the next launch. Downloaded data opens automatically on every launch.
- TypeScript: the core index is still parsed in JS (from `entity_core`), so every synchronous matcher works as before. The full data never enters the heap: API responses (`createApiClient`, the local-tx lookup client), local PSBT/raw txs and cached results are batch-looked up in Rust before the matchers run (`native-entity.ts`), and `filter.has` / `lookupEntityName` read that cache; an address never prefetched falls back to the core index.
- Parity: `src/lib/analysis/entity-filter/__tests__/entity-vectors.json` (core and full: named matches, upper-case bech32, non-matches, Bloom-only matches) is checked by `entity-vectors.test.ts` and by `cargo test` in `src-tauri`. Regenerate after a data update: `UPDATE_ENTITY_VECTORS=1 pnpm vitest run entity-vectors`.
- Why full is not a desktop resource: the data is high-entropy (hashes, Bloom bits) and does not compress, so it would add about 95 MB to every installer for a feature the web also loads on request.

| Linux x86_64 release | Before (all of `out/` embedded) | After |
|---|---|---|
| Binary | 122.5 MB | 18.1 MB |
| `.deb` | 92.5 MB | 11.9 MB (core index 6 MB as a resource) |

| Full data, first use | JS today (`loadFullEntityFilter`) | Rust (`entity.rs`) |
|---|---|---|
| Load / open | 320-400 ms, +137 MB RSS (heap and array buffers) | 0.1-0.3 ms, +0.15 MB RSS |
| First lookup | 0.5-0.9 ms after the load | 0.07-0.45 ms, no load |
| 1000 addresses (cold) | 9 ms | 15-47 ms (page faults), then 2.5 ms warm |
| Memory after the batch | 137 MB heap | +81 MB RSS of clean, file-backed pages the OS can drop; no heap |

Measured on a loaded 16-core machine (Node 22 for the JS path, release `cargo test` for Rust, files in the page cache). IPC adds one round trip per batch.

### 6.3 Boltzmann native

`boltzmann-rs` called directly as a Tauri command (no WASM, no workers), with the DFS enumeration parallelized. Same output shape (`[nOut][nIn]`). The auto-compute limit (today ≤ 8x8) is raised only after benchmarks against the current multi-worker WASM. Parity tests on `boltzmann-rs/tests/` vectors.

**Done (branch `n3/boltzmann-native`):**
- `boltzmann-rs` feature `parallel` (rayon, off for WASM): the top two levels of the DFS tree run as rayon tasks, above 16 txos. All accumulators are u64 sums, so results are identical. The sequential DFS of `analyze()` also reuses its per-task buffers (~2x on one thread). The chunked `DfsState` the web worker runs does the same since `n3/boltzmann-followup` (rebuilt WASM, results identical): 8x8 59 to 37 ms and 9x9 857 to 537 ms on one worker, 9x9 825 to 471 ms on the 8-worker pool (best of 4 runs, loaded machine). The website's worker pool now strides the root branches (worker k takes k, k+N, ...) instead of contiguous slices, which left the biggest subtrees to the last worker: with 8 workers 9x9 846 to 176 ms and 10x10 17.9 to 2.4 s. Each worker still repeats phases 1-2 (2 ms at 9x9, 10 ms at 10x10). They run in parallel, so sharing them would save only memory, not wall time.
- `src-tauri/src/boltzmann.rs`: `boltzmann_compute` (exact, JoinMarket, WabiSabi; `spawn_blocking`; same overall deadline; progress through a `Channel`) and `boltzmann_cancel`. One job at a time: a new job or a cancel stops the running DFS at its next poll, as a new compute terminates the worker pool on the web.
- Frontend: `computeBoltzmann` (the funnel for `useBoltzmann`, the analysis pipeline and the graph) calls `src/lib/analysis/boltzmann-native.ts` when `IS_NATIVE`. The worker is never loaded in the apps. The hook API is unchanged.
- Parity: `cargo test --features parallel --test parallel` checks parallel against the sequential chunked path the WASM worker runs (nb_cmbn, matrix, probabilities, entropy, efficiency, deterministic links, intrafees).

Benchmarks: perfect CoinJoins on 16 cores, measured while other builds ran (load average 15-35), so treat them as upper bounds. On an idle machine the baseline was 9x9 470 ms native vs 514-560 ms WASM.

| Case | WASM, 1 thread (V8) | WASM, 8 workers (website) | Native, 1 thread, before | Native, 1 thread, now | Native, parallel (apps) |
|---|---|---|---|---|---|
| 8x8 | 58-106 ms | 86 ms | 49-141 ms | 19 ms | 19 ms (runs on one thread) |
| 9x9 | 750-965 ms | 1.31 s | 0.53-1.38 s | 0.29 s | 0.15-0.21 s |
| 10x10 | - | 21.7 s | 15.4 s | 5.3 s | 1.75-2.1 s |
| 11x11 | - | - | - | - | 24 s, 1 GB RSS |

Auto-compute limit (`AUTO_COMPUTE_MAX_TOTAL` in `boltzmann-detection.ts`, txos must be below it): desktop apps 21, which takes the worst case to a 10x10 perfect CoinJoin (about 2 s here). The web and Android keep 20: phones are 3-5x slower with fewer big cores, so 9x10 lands around 1-3 s, already far below the WASM it runs today.

### 6.4 Encrypted storage

- SQLite with SQLCipher (`rusqlite`, `bundled-sqlcipher`); key = 32 random bytes in the OS keychain (`keyring`: macOS Keychain, Windows Credential Manager, Linux Secret Service; Android Keystore through a small plugin). Linux without Secret Service: passphrase.
- Holds what is sensitive today in IndexedDB/localStorage: response cache, saved wallets (xpubs), bookmarks, labels, scan history (opt-in), graph sessions.
- `platform.storage` exposes the interface the IndexedDB layer uses (`idb-cache.ts`, `analysis-cache.ts`, `saved-wallets.ts`), so features do not change.
- App lock: unlock with passphrase (desktop) or biometric (Android), auto-lock after idle.
- One-time migration from IndexedDB, then IndexedDB is cleared.

### 6.5 Built-in Tor (Arti)

- `arti-client` embedded in the Rust shell: a "Use Tor" switch with no Tor daemon, Tor Browser or Orbot needed. Bootstrap progress in the status bar; state in the app data folder.
- All external requests (backend, Observatory providers, entity data updates, update checks) go through it when on.
- **Spike first:** onion-service client maturity in the pinned Arti version, binary size (+10-15 MB expected), Android support, bootstrap time. The external SOCKS5 option stays as a fallback.
- **Built (wip, branch `n4/arti`):** `src-tauri/src/tor.rs` runs `arti-client` 0.49 (default features off; `tokio`, `rustls`, `compression`, `onion-service-client`) and serves SOCKS5 on 127.0.0.1, random port, with a random username and password per app run (RFC 1929), so other local apps cannot use it. The webview stores the proxy value `builtin-tor`; `http.rs` swaps it for `socks5h://user:pass@127.0.0.1:port`, and fails while Tor is off or connecting (never a direct fallback). The desktop updater and the Android APK download get the same URL from `tor_proxy` (Kotlin answers the SOCKS auth through `java.net.Authenticator`, limited to that host and port). State in `<app data>/tor`, deleted by Wipe all data. Backend window: Built-in Tor (default) or External Tor (Orbot on Android).
- **Backend window redesign (branch `n6/setup-redesign`):** one window for first run and Settings > Change backend, two independent questions. **Server:** My own mempool (any mempool API URL: LAN, Tailscale, clearnet or `.onion`), My own Electrum server (`ssl://` / `tcp://`), or mempool.space. **Connection:** Built-in Tor (default), External Tor (Orbot on Android, a SOCKS port on desktop; SOCKS details only there) or Direct. An `.onion` host disables Direct (Tor only); a home network or Tailscale host (`.local`, private and CGNAT IPs, `*.ts.net`) disables Tor, which cannot reach it; each says why. A route line at the top (this device, the Tor hop, the server) shows the answer and what the server learns. mempool.space through Tor uses its onion address (`nativeOnionDefault`). Stored in the same three keys, read by `src/lib/native-backend.ts` (`readSetup`; the old "tor" + custom onion URL reads as own mempool through Tor), so existing installs need no migration. The built-in Tor keeps running for any server routed through it: the Tor screen and status bar follow it; "Use without Tor" is offered only for mempool.space. `electrum.rs` resolves `builtin-tor` through `tor.rs` (fails while Tor is off or connecting, never connects directly) and speaks SOCKS5 username/password auth (RFC 1929). Save always follows a passing Test connection.
- **Spike results (2026-12-06, desktop Linux x86_64, release build):**
  - Bootstrap: cold (empty state dir) 18.9 s; warm (cached consensus) 0.4-1.0 s.
  - Onion client works out of the box in 0.49: the first fetch from the mempool.space onion took about 11 s (descriptor and rendezvous), and the onion tip height came back each time.
  - Clearnet through exits works (check.torproject.org reports `IsTor: true`, 3 s). **mempool.space clearnet timed out at the exit (`ExitTimeout`) on every run**, so with built-in Tor the default backend should be the mempool.space onion, not the clearnet host.
  - Binary size (desktop release, LTO, `opt-level = "s"`, stripped): 14.1 MB before, 18.8 MB with Arti, **+4.7 MB** (well under the +10-15 MB expected).
  - No OpenSSL added (rustls); Arti's directory cache uses the app's `rusqlite` 0.40 (bundled SQLCipher), so there is no second SQLite. The one new C build is `zstd-sys` (`compression`). +219 crates; cold `cargo check` about 5.5 min.
  - Android: `cargo check --target aarch64-linux-android` passes with NDK 28 (zstd-sys, OpenSSL and SQLCipher cross-compile); the APK size change and a device run are still to measure. Arti's ownership checks of the app data folder's parents are turned off on Android only (`dangerously_trust_everyone`); the app sandbox protects that folder. Needs a device check, as does Java's SOCKS username auth on Android (verified on OpenJDK 21, which shares the `SocksSocketImpl` code).

### 6.5b Tor on Android before built-in Tor: Orbot onboarding

Until built-in Tor ships (6.5), the Android Tor option relies on Orbot, and the first-run window must teach it instead of asking for a SOCKS address cold:

- When "Through Tor" is selected on Android, the window shows a short guide:
  1. Install Orbot (links below).
  2. Open Orbot and start it (no need for its VPN mode for this app; the SOCKS proxy is enough).
  3. Come back and press Test connection: the proxy field is prefilled with Orbot's SOCKS port (`socks5h://127.0.0.1:9050`).
- **Safe install links**, opened through `openExternal` with no tracking parameters: the official Orbot site (orbot.app), the Guardian Project F-Droid repository, Google Play (Guardian Project as publisher), and the GitHub releases of the Guardian Project's Orbot repository. Verify each URL and publisher at implementation time and list them in one constant with a comment of when they were checked; never link mirrors or APK download sites.
- Detection: if Orbot's proxy does not answer, the error says so in plain words ("Orbot is not running or not installed") with the install links again, instead of a raw connection error.
- Desktop gets the equivalent guide for the Tor service and Tor Browser (port 9050 vs 9150), linking only torproject.org.
- Once built-in Tor exists, this becomes the "Use an external Tor (Orbot)" alternative.

### 6.6 Observatory without the Cloudflare worker

- Web: CORS-less providers (whirlpoolstats, liquisabi, RoboSats coordinators, HodlHodl, Mostro relays) go through `coinjoin-stats.copexit.workers.dev`; Umbrel through the tor-proxy sidecar (`src/lib/services/route.ts`).
- Native: `serviceUrl()` gets a native branch that targets providers directly (Rust has no CORS); onion coordinators through built-in Tor or the proxy. Removes the worker as a third party for app users. The provider list stays in `registry.json`.

### 6.7 Wallet watch (background)

- Optional Rust task that polls saved wallets through the chosen backend (or Electrum, 6.8) and raises privacy alerts: address reuse, a dust attack pattern, a payment merging coins from different clusters, a toxic change spend.
- Desktop: runs while the app is open, or in the tray if enabled; OS notifications with generic text (4.13).
- Android: background execution is restricted (WorkManager); start with "check on open" and add periodic work later.

**Status: built (branch `n5/wallet-watch`), in TypeScript, no Rust task.** "Watch this wallet" sits in the wallet view of a saved scan (apps only). An entry (`src/lib/wallet/watch-store.ts`, encrypted store namespace `wallet-watch`) keeps the key, the address type, the network, every txid seen at the last check and the alerts; forgetting or clearing the saved scan removes it. A check (`src/lib/wallet/watch.ts`) is phase 1 of the saved scan's quick refresh, then the existing wallet analysis on the new txs only: `merge` (wallet-clusters `linking`), `toxic` (a non-CoinJoin spend of coin class `coinjoin-change`), `reuse` (an output to a wallet address another tx also paid), `dust` (a receipt of at most 1000 sats). The refreshed scan is saved back. `useWalletWatcher` (mounted in `NativeShell`, inside the app lock gate, so nothing runs before the store is open) checks at start, on focus and every 10 min +/- 2 min. Notifications (`tauri-plugin-notification`) carry one of five fixed strings with no interpolation, and only when the app is not in front; permission is asked when the first watch is turned on. On return, the wallet of the last notification opens. Desktop settings, shown once a wallet is watched: "Keep watching in the tray" (tray icon with status, Open, Quit; closing the window hides it) and, with it, "Start at login" (`tauri-plugin-autostart` with `--hidden`; the window stays in the tray unless the store needs a passphrase).

Limits: phase 1 does not see a sweep of an old address with no change output (the wallet view's phase 2 does). Android checks only while the app is open: a WorkManager job would need the analysis without the webview (the TypeScript engine and the store key behind the app lock), so periodic background checks are not built. Desktop notifications have no click action (notify-rust), so the alerted wallet opens when the window comes back to the front.

### 6.8 Electrum and Bitcoin Core backends

- Many node runners have an Electrum server (electrs, Fulcrum) but no mempool instance. A Rust Electrum client (TCP/TLS, through Tor when on) can serve what the TypeScript API client needs: transactions, address history (scripthash), UTXOs, prevouts (by fetching parent transactions), outspends (by scanning histories, slower), tip height.
- Implemented as an adapter behind the same interface `src/lib/api/client.ts` exposes, so analysis code does not change. Known gaps (outspends cost, no fee estimates from Electrum, no mempool.space extensions) become per-backend capability flags, like the existing `mempool-self-hosted-differences.md` notes.
- Bitcoin Core RPC (with `txindex`) as a second adapter, later.
- The backend window gains "Electrum server" (`ssl://host:50002`, `tcp://host:50001`, `.onion`).

**Status: Electrum built (branch `n4/electrum`).** `src-tauri/src/electrum.rs` moves raw JSON-RPC (pipelined, pooled connection, SOCKS5 with remote DNS, TLS with web roots or a trust-on-first-use pin; `TLS_UNTRUSTED:<fp>` / `TLS_CHANGED:<fp>` errors drive the prompt). `src/lib/api/electrum.ts` answers the mempool REST paths from Electrum calls; the native fetch hook routes `ssl://` / `tcp://` URLs there, so the API client, chain detection (genesis header), broadcast, tip polling and the analysis are unchanged. The backend is stored as a "custom" choice with the Electrum URL; pins live in `ami-electrum-pins`. Tor: the built-in Tor or an external SOCKS proxy, optional for a clearnet server and required for `.onion` (see 6.5).

| mempool path | Electrum source | Gap |
|---|---|---|
| `/tx/:txid` | `transaction.get` + parents (prevouts) + a script history (height) + `block.header` | Exact match with mempool.space on every mainnet fixture (ASM, inner scripts, fee, weight) |
| `/tx/:txid/hex`, `/status` | `transaction.get`, script history (else verbose `transaction.get`), header | none |
| `/tx/:txid/outspends` | `listunspent` per output (spent flag exact), spender from that script's history | Slower; spender searched in 50 candidates (mempool, then from the funding block on), else `{spent: true}` without txid |
| `/address/:a` | history + raw txs | Funded/spent counts and sums from the newest 500 txs; `tx_count` exact |
| `/address/:a/txs`, `/txs/chain/:last` | history + full txs; first page 50 mempool + 50 confirmed, then 25 per page, as mempool.space | Order inside one block can differ from esplora's; each page fetches its parents (slower) |
| `/address/:a/utxo` | `listunspent` + headers | none |
| `/blocks/tip/height`, `/block-height/0` | `headers.subscribe`, `block.header(0)` | none |
| `/v1/fees/recommended` | `estimatefee` 1/3/6/144 blocks, `relayfee` | Node estimates, coarser than mempool.space's projected blocks |
| `POST /tx` | `transaction.broadcast` | none (node RPC code kept for the rejection reason) |
| `POST /txs/test` | computed locally: parents, `listunspent`, `relayfee` | Partial: version, size, dust, missing or spent inputs and a fee below the relay fee are rejected; scripts and signatures are not verified, so a pass answers 404 (no "your node would accept it") |
| `/v1/historical-price` | none | 404: no fiat values (asking mempool.space would leak the tx times the user keeps on their own server) |
| `/address-prefix` | none | 404: no address autocomplete (Electrum indexes script hashes, not address strings) |
| explorer links | none | Fall back to mempool.space behind the leave-app prompt |

**Real-server parity (2026-12-06, `pnpm parity:electrum`).** `scripts/electrum-parity.parity.ts` (network, never in `pnpm test` or CI) runs `electrum.ts` over a Node TLS transport against `electrum.blockstream.info:50002` (electrs-esplora) and `mempool.space:60602` / `:40002` (signet, testnet4; mempool-electrs), diffs every REST path above field by field with the live mempool.space API for the examples in `docs/testing-reference.md`, then runs the app's own `runTxidAnalysis`, `runAddressAnalysis` and the wallet scan + `auditWallet` on both backends (fiat prices blocked on both sides). Fixed after the first run: the first address page (25 txs made the client page to 100, so address findings differed), outspend spenders of reused scripts, tx height when a script's history is refused, off-curve taproot addresses (answered 400). Results with the fixes:

| path / field | status |
|---|---|
| `/block-height/0`, `/blocks/tip/height` | match (mainnet, signet, testnet4) |
| `/tx/:txid` (18 mainnet examples + recent signet/testnet4 txs): every field incl. ASM, inner scripts, witness, fee, weight, size, status | match; `sigops` is not produced (not in `MempoolTransaction`, read by nothing) |
| `/tx/:txid/hex`, `/status` | match |
| `/tx/:txid/outspends` `spent` | match |
| `/tx/:txid/outspends` `txid`, `vin`, `status` | match except outputs to heavily reused scripts: bare multisig `60a20bd9` output 2 (spender beyond 50 candidates) and `aefda8a7` output 8 (the server refuses that script's history) |
| `/address/:a` `tx_count` | match |
| `/address/:a` funded/spent counts and sums | match up to 500 txs (STATS_TX_CAP), lower above |
| `/address/:a/txs`, `/txs/chain/:last` members and every tx field | match |
| `/address/:a/txs/chain/:last` order | can differ inside one block (esplora orders by its index key, Electrum by block position) |
| `/address/:a/utxo` | match (order-free) |
| any path touching a script with more history than the server allows | 400 with the server's message. Public servers cap it (mempool-electrs 500, electrs-esplora "Too many history entries"; Fulcrum `max_history` default 125k); a user's own electrs/Fulcrum has no or a high limit. A tx whose scripts are all refused takes its height from a verbose `transaction.get` (Fulcrum, electrs with bitcoind) |

Analysis on both backends (grade, score, finding ids and impacts), default settings:

- **Same grade, score and findings on all 18 txs, 5 addresses (incl. the fresh one) and the zpub wallet audit** (83 addresses scanned on each side, C 57).
- Before the fixes: `8bae12b5` D 47 vs C 52 and the Bisq address (`temporal-burst-*`, `recurring-payment-pattern`) differed from the address page size; `655c533b` F 15 vs F 24 (`peel-chain`, `chain-forward-peel`) from the missed outspend spender; the fresh taproot address failed.
- Left: on 5 txs (`60a20bd9`, `8cbe3322`, `40b88e16`, `19a79be3`, `8c047658`) Electrum adds `chain-trace-partial` (0 points, but the result is flagged partial and not cached): an Electrum tx costs about three round trips (tx, then parents and output-script history together, then the header), so the 30 s chain trace budget runs out on a slow public server. With a longer budget (Analysis settings, `PARITY_TRACE_TIMEOUT=120`) those match too; at 30 s the missing layers once cost `60a20bd9` its `chain-coinjoin-ancestry` (+5). The same budget also makes mempool.space runs vary (`40b88e16` `chain-forward-peel` appears on some runs on either side).
- Unavoidable: fiat prices (blocked on both sides here) and the outspend spender of heavily reused scripts (above).

Run it: `pnpm parity:electrum` (about 30 min; `PARITY_ONLY=paths|analysis|wallet`, `PARITY_FILTER=<txid or address prefixes>`, `ELECTRUM_MAINNET=ssl://host:port` for another server, `PARITY_HEAVY=1` adds the WikiLeaks and Satoshi addresses). The report is printed and written to `$TMPDIR/electrum-parity-report.txt`. The Rust transport has its own real-server check: `cd src-tauri && cargo test --lib -- --ignored smoke_real_server --nocapture` (`ELECTRUM_SMOKE=ssl://host:port`).

**Bitcoin Core RPC (not built):** needs `getrawtransaction` with `txindex` (verbosity 2 adds prevouts from undo data, plus block hash and time), no address index in Core, so addresses and wallets require `scantxoutset` (UTXOs only, slow, no history) or an imported watch-only descriptor wallet (`importdescriptors` + `listtransactions`, rescan cost); RPC auth (cookie or user/password) over HTTP via `http_fetch`, never exposed beyond LAN/Tor; `estimatesmartfee`, `sendrawtransaction`, `testmempoolaccept` (fills the `/txs/test` gap). A tx-only adapter is cheap; address scans are the hard part.

**Electrum on Umbrel and StartOS (planned, future PR; decided 2026-12-06, not built):**

Decision: **one listing** that works with any of mempool, electrs or Fulcrum. mempool is presented as the most capable backend; electrs or Fulcrum alone is enough to run.

- **Ranking shown to the user:**
  - mempool: everything (fiat prices, address autocomplete, pre-broadcast check, explorer links), with the heavy scans (wallet audits, chain tracing) going straight to its Electrum server.
  - electrs or Fulcrum alone: full analysis with the same grades (parity table above), without those four extras.

Research (getumbrel/umbrel-apps, read 2026-12-06):

- Umbrel dependencies are a plain all-required list (`dependencies:`), with no "one of".
- `fulcrum/umbrel-app.yml` declares `implements: [electrs]`, so a dependency on `electrs` is met by electrs **or** Fulcrum.
- `mempool/umbrel-app.yml` depends on `bitcoin` and `electrs`, so every Umbrel with mempool already runs electrs or Fulcrum.
- The listing therefore declares **`dependencies: [electrs]`**, which covers all three cases, and finds mempool at run time instead of requiring it.
- Exports:
  - electrs: `APP_ELECTRS_NODE_IP` / `APP_ELECTRS_NODE_PORT` (50001)
  - Fulcrum: `APP_FULCRUM_NODE_IP` / `APP_FULCRUM_NODE_PORT` (50002)
  - mempool: `APP_MEMPOOL_IP` / `APP_MEMPOOL_PORT`
- mempool's own compose uses `ELECTRUM_HOST: $APP_ELECTRS_NODE_IP` with `ELECTRUM_TLS: "false"` and still works when Fulcrum is installed. umbrelOS presumably points `APP_ELECTRS_*` at the implementing app.

To verify on a real Umbrel before building:

1. **`APP_ELECTRS_*` with Fulcrum:** do these variables resolve to Fulcrum when Fulcrum is the implementation, and on which port, with or without TLS?
2. **Variables of apps not listed as dependencies:** does an app see `APP_MEMPOOL_*` when mempool is installed but not a declared dependency? If not: probe `mempool_web_1`/`APP_MEMPOOL_IP` over the shared app network, or let the user enter the URL.
3. **Moving the existing listing from `mempool` to `electrs`:** check that this upgrade keeps working installs (the official Umbrel PR #6136 is on 0.37.2 with `mempool`).

StartOS: optional dependencies exist, so the same listing declares mempool optional and electrs/Fulcrum as alternatives. Check the exact manifest form in the StartOS packaging at build time.

Design:

- **Relay:** a POST endpoint (e.g. `/electrum/`) in the Node sidecar (`umbrel/tor-proxy/`). It takes a JSON-RPC batch, sends it over one kept-open TCP connection to the node's Electrum server, and returns the replies.
  - The page reuses `createElectrumBackend` (`src/lib/api/electrum.ts`) with an HTTP transport in place of the Tauri command. The REST mapping is the same parity-tested one as in the apps.
  - Allowlist: only the Electrum methods the app uses; broadcast only when the user sends.
  - nginx keeps `/api/` to mempool when present.
- **Routing:**
  - mempool present: Electrum for wallet scans and chain tracing, mempool for the rest. A hybrid router; the apps keep one backend.
  - Electrum only: everything through the relay.
  - `/api/local-info` reports which backends were found, and the UI ranks them as above.
- **Effort:** relay plus allowlist and tests (small); HTTP transport for the adapter (small); hybrid routing (medium); manifest and app store work, including the official listing update (medium, gated on the checks above).

### 6.9 Hardware wallets for PSBT signing (with the v3 watch-only coin selection)

- USB communication with hardware signers from Rust (e.g. the `async-hwi` crate: Ledger, Trezor, Coldcard, Jade, BitBox) so the v3 PSBT can be signed without exporting files. Android: USB OTG later; QR (BC-UR) stays the universal path.

### 6.10 Updates: "update available" and one-click self-update (desktop and Android)

Two parts, both opt-in (asked once after the first successful scan; Settings, Updates can change it at any time). With the check off the app never contacts GitHub or any update host.

**1. Update available.** The app checks for a newer release at startup and every 24 h while open. The request goes through the configured SOCKS proxy when one is set (Tor users check over Tor), sends no identifiers beyond the HTTP request itself, and fetches a static file (`latest.json`, attached to each GitHub release by `apps.yml`). A newer version shows:
- a quiet badge on the status bar version (desktop) or the Settings tab (Android), never a modal over a scan;
- an entry "Update to X.Y.Z" in the app menu (desktop) and Settings, with the release notes;
- nothing at all while a scan or wallet audit is running.

**2. One click to update.**
- **Desktop (Windows NSIS/MSI, macOS .app, Linux AppImage):** `tauri-plugin-updater` downloads the bundle, verifies its minisign signature against the public key compiled into the app (`plugins.updater.pubkey`), installs and relaunches with `plugin-process`. The signing key is a dedicated key held as a GitHub Actions secret (`TAURI_SIGNING_PRIVATE_KEY`), not tied to any personal identity; `apps.yml` sets `createUpdaterArtifacts` and uploads `latest.json` with the `.sig` files. A failed signature check aborts and keeps the current version.
- **Linux .deb:** packages installed through apt cannot replace themselves; the notice offers "Download .deb" (opens the release page) instead of the one-click button. Same for a future Flatpak (updates through Flathub).
- **Android (APK outside Play):** the app downloads the new APK (through the proxy when set) to its cache, checks its SHA-256 against `SHA256SUMS` from the release, then hands it to the system package installer (`ACTION_VIEW` with a `FileProvider` URI, `REQUEST_INSTALL_PACKAGES` permission). Android itself refuses an APK signed with a different key, so a hijacked download cannot replace the app. The first time, Android asks the user to allow installs from this app; the notice explains that step. A small Kotlin plugin (download, verify, launch installer) is all that is needed; it lives in `src-tauri/gen/android` plugins.
- **Android through a store** (F-Droid, Obtainium, Play if ever): the store updates the app; the in-app check is hidden when the installer package is a store.

**Release side:** every `v*` tag already builds and checksums the bundles; this adds the updater signatures, `latest.json` and the APK signed with the release keystore (secret `ANDROID_KEYSTORE`), so a version is never offered before every file exists (`latest.json` is uploaded last, by the publish job).

**Tests:** version comparison and `latest.json` parsing unit tests; a CI job that verifies every `.sig` against the public key before publishing; manual check on each OS that an update from the previous release installs and relaunches.

### Stays TypeScript

- The analysis engine (heuristics, scoring, findings, recommendations, entity matching logic above the lookup), xpub derivation (`@scure`), PSBT parsing, all UI. Moving any of them would fork results between web, CLI and app.

---

## 7. Security and privacy hardening

- **Capabilities:** minimal per window; HTTP scope stays open (the user picks the backend) but every other plugin is scoped (fs only to dialog-chosen paths, opener only http(s) URLs).
- **CSP:** move from the meta tag to `tauri.conf.json` `app.security.csp` in native, letting Tauri hash its injected scripts, and drop `'unsafe-inline'` for scripts if the Next.js inline scripts can be hashed at build time (spike).
- **No devtools in release** (Tauri default), no remote URLs loaded in the webview, `withGlobalTauri: false`.
- **No logs:** no `tauri-plugin-log`, no Rust `println!` of request URLs; panics without URLs.
- **OS surfaces:** window titles (3.11), notifications (4.13), recents and screenshots (4.16), clipboard (4.5) reviewed for address/txid leaks.
**Done (branch `n3/tests-hardening`):** CSP in `tauri.conf.json` with `script-src 'self'` (no `'unsafe-inline'`: Tauri hashes the exported pages' inline scripts) and `connect-src 'self' ipc: http://ipc.localhost`; the meta tag is web-only. Capabilities split into `default`, `desktop`, `android`, no plugin default sets, every app command in the manifest and granted (before, the manifest listed only `http_fetch`, so the store, entity, Boltzmann and integration commands were refused by the ACL in the real app, and the opener had no URL scope); a unit test keeps `generate_handler!`, manifest and capabilities in step. `withGlobalTauri: false` explicit; no Rust logging found (the only `println!` is in an entity benchmark test). Details in `docs/desktop.md` (Development).

- **Reproducible-ish builds** and provenance attestations (v1 has attestations); F-Droid later needs fully reproducible builds.
- **Wipe:** one action deletes the app data folder, keychain entries and Arti state.

---

## 8. Architecture

```
src/lib/platform.ts            IS_NATIVE, NATIVE_TARGET, os(); capability functions
                               (openExternal, saveFile, openFile, confirm, copy, share,
                               scanQr, notify, setTitle, onFileDrop, storage, entityLookup,
                               boltzmann) with web fallbacks; Tauri imports only here
src/components/native/
  NativeShell.tsx              sidebar + toolbar + status bar (desktop), tab bar + app bar (mobile)
  NativeHome.tsx               Scan screen
  NativeSettings.tsx           settings pane (reuses settings/* panels)
  AboutDialog.tsx              credits, version, licenses, tip jar
  BackendSetup.tsx             (exists)
  useNativeMenu.ts             builds the menu, maps items to app actions
  useInAppHistory.ts           back/forward stack + scroll restoration
src/app/layout.tsx             IS_NATIVE ? <NativeShell> : <SiteHeader/>...<SiteFooter/>
src/app/globals.css            html[data-native] conventions (section 3)
src-tauri/src/
  lib.rs                       plugins, menu, window setup
  entity.rs, boltzmann.rs      commands (6.2, 6.3)
  store.rs                     SQLCipher + keychain (6.4)
  tor.rs                       Arti (6.5)
  electrum.rs                  Electrum adapter (6.8)
  watch.rs                     wallet watch (6.7)
```

- The Next.js static export stays; in native, routes render inside the shell's content pane.
- `scripts/desktop.mjs` prunes dropped routes (`welcome`, `agents`, `tutorial`, OG images, sitemap) from `out/` after the build.

---

## 9. Testing

- **Unit:** every `platform.ts` capability with its web fallback and with Tauri mocked (`@tauri-apps/api/mocks` `mockIPC`).
- **Native UI e2e in Playwright:** build with `NEXT_PUBLIC_DESKTOP=1`, inject `mockIPC` before load, route plugin-http calls to the existing offline fixtures. Covers the shell, menus' actions, backend window, Scan, results. Runs in CI with the existing Playwright setup.
- **Real-binary smoke:** `tauri-driver` (WebDriver) on Linux in CI under Xvfb: launch, backend window visible, choose a fixture backend served locally, run one scan. Windows can use WebView2's driver later; macOS has no WebDriver for WKWebView, so it relies on the mocked e2e plus manual checks.
**Done (branch `n3/tests-hardening`):** `e2e/native` (CI job `e2e-native`) runs the desktop build with a `__TAURI_INTERNALS__` shim: `http_fetch` answered from the web e2e fixtures in Node (so the strict `connect-src` holds), `store_*` in memory, entity and Boltzmann commands; the CSP of `tauri.conf.json` is served on every page and any violation fails the test. Covers first-run backend window, Scan to a grade, sidebar Recent and sections, Settings pane, app lock, phone width (tab bar). `cargo test` of `src-tauri` runs in CI (`rust-tauri`). The tauri-driver smoke is `e2e/smoke` in `.github/workflows/native-smoke.yml` (weekly, manual, PRs touching the native side; `continue-on-error` until it passes once).

- **Parity:** Rust vs TypeScript entity lookup vectors; Rust Boltzmann vs WASM vectors.
- **Manual QA checklist per OS** in `docs/desktop.md`: menus, shortcuts, file dialogs, drag-drop, context menus, zoom, window state, light/dark, HiDPI, Tor.

---

## 10. Distribution (after the native shell)

- Linux: Flathub, AUR. Windows: winget. macOS: Homebrew cask (check the current policy on unsigned apps first).
- Android: Obtainium (GitHub releases), Zapstore (Nostr-based, no developer identity, used by Bitcoin users), F-Droid (reproducible builds required).
- No stores that require a developer identity unless the signing decision changes.

---

## 11. Phases

**Status (2026-12-05):** N1 built on `feat/native-apps`: shell, menus, Scan screen, behavior conventions, context menus on txids/addresses, save dialogs, find, scroll restore, explorer-link prompt, window state, single instance, `_native` copy, route pruning. Not yet: settings regrouped into sections, multiple windows, a `NATIVE_TARGET` switch (comes with N2). File drop works through HTML5 because the window sets `dragDropEnabled: false` (no adapter needed).

**Status N2 (2026-12-05), in progress:** Android project committed; APK builds (debug and release, arm64 checked locally) and is in `apps.yml` (signed with the release keystore secrets); phone shell (tab bar, app bar with Up, safe areas, long-press selection); Orbot guide with verified official links; adaptive icon; backups off; core entity data only. Toolbar uses breadcrumbs (place, not history) on every platform. Bottom sheets (drag to dismiss) for the backend window and the Support (tip jar) dialog; Android Back closes the top dialog or menu, then goes up, then to Scan, then exits. Share sheet, opt-in privacy screen (`FLAG_SECURE`, off by default since it also blocks the user's own screenshots) and a haptic tick (copy, sheet dismissed) come from the local plugin `src-tauri/android-extras` (Kotlin, no new permissions; shared files go through the cache and a FileProvider read grant). Not yet: native barcode scanner (the webview camera scanner works: permission prompt, stream, released on close).

**On-device QA (Pixel 7a, release APK, 2026-12-05):** passed: first run, Orbot guide, public and Change backend (preselected, cancellable by X, Back, Escape, backdrop and drag), scan end to end, result screen, Share menu, Share card save dialog (and cancel), QR scanner (camera permission prompt, stream, released on close), file picker (and cancel), share sheet with the card image, privacy screen (screenshots black when on), Graph, Observatory live data, Learn, Settings, Support sheet, tab switching, hardware Back. Fixed during QA: native CSS not applied, Back closing two dialogs at once, menus opening off-screen, flow band overflow, unlabeled share items, wording that pointed to findings "above". Desktop checked at 1440x900 (sidebar with Support, Settings, About, Find tooltip with shortcut); reading pages keep a narrow measure on purpose, results use the wide layout.

**Status N5 updates (6.10), built on `n5/updates`:** opt-in question after the first scan, Settings switch, 24 h check through the proxy, status bar / Settings tab badge, menu entry; desktop one-click via `plugin-updater` + `plugin-process` (`.deb` opens the release page, picked by the Tauri bundle type); Android download in the `android-extras` Kotlin plugin (through the SOCKS proxy, SHA-256 against `SHA256SUMS`, package installer, hidden for store installs); `apps.yml` signs, verifies every `.sig` and uploads `latest.json` last for final releases. Inert until the real updater public key replaces the placeholder in `tauri.conf.json` (docs/desktop.md, Updates).

| Phase | Scope | Exit criteria |
|---|---|---|
| **N1 Native shell (desktop)** | Switches and `data-os`; behavior conventions (section 3); NativeShell (sidebar, toolbar, status bar); NativeHome; settings pane; About dialog; app menu with Edit items; footer, header, landing, PWA, SEO dropped; route pruning; `_native` copy variants; opener with privacy prompt; native file dialogs; Tauri drag-drop adapter; native context menus; keyboard shortcuts; window state; single instance; no white flash; generic window titles | A user cannot tell from behavior that it is a web page: no page scroll, no stray selection, no browser menu, no marketing; all shortcuts and menus work on Linux, Windows, macOS |
| **N2 Android shell** | Tab bar and app bar; safe areas; back handling; sheets; native barcode scanner; haptics; share sheet; keyboard handling; privacy screen; Orbot onboarding in the backend window (6.5b); adaptive and themed icon; APK in `apps.yml` (core entity data) | Installable APK in releases; scan by QR and by paste; back button never strands the user |
| **N3 Native core** | Entity data in Rust with updates; Boltzmann native; encrypted SQLite store and app lock (biometric on Android); Observatory direct; mocked-IPC e2e and tauri-driver smoke in CI | Full entity data on desktop without the 100 MB heap; storage encrypted at rest; no Cloudflare worker for app users |
| **N4 Network independence** | Built-in Tor (Arti); Electrum backend (then Core RPC) | Tor without any external software; a node with only electrs works as a backend |
| **N5 Integrations** | `bitcoin:` handler (opt-in); deep links; wallet watch with notifications and tray; "update available" notice and one-click self-update on desktop and Android (6.10); autostart | Watch alerts on desktop; an update from the previous release installs in one click on Windows, macOS, AppImage and Android, only when opted in |
| **N6 Coin selection** | v3 watch-only coin selection to PSBT (plan-desktop-app.md); hardware signing over USB | PSBT built, signed on a device, analyzed and broadcast without leaving the app. **PSBT part built 2026-12-09** (shared with the website, QR/file/copy); USB signing open |
| **N7 Install page (website)** | New `/install/` page replacing the Self-Host tab (section 12) | Visitors find the right download or self-host guide for their system in one click; `/setup-guide/` redirects there |

## 12. Install page on the website (N7)

A new website page, `/install/`, that **supersedes the Self-Host tab** in the site header (nav entry "Install" in place of "Self-Host"); `/setup-guide/` content is folded into it and the old URL redirects (static export: a small client redirect page plus the sitemap and IndexNow lists updated).

- **System picker, preselected:** the visitor's OS is detected from the user agent (Linux on a Linux machine) and its card is opened first, but every system stays one click away: tabs or segmented control for **Linux, Windows, macOS, Android, Umbrel, StartOS**.
- **Per system:** the download button for the latest release asset (resolved at build time from the release being deployed, never a live GitHub API call from the visitor's browser), file size, the short install steps (including the unsigned first-launch steps from `docs/desktop.md`: macOS right-click > Open, Windows "Run anyway", AppImage `chmod +x`, Android "install unknown apps" or Obtainium/Zapstore), and how to verify (`SHA256SUMS`, `gh attestation verify`).
- **Umbrel and StartOS:** app store install steps and links to the official listings (the content of today's setup guide for these platforms, cleaned up).
- **Own node connection:** one compact section explaining backends (own node, Tor, public) and what the apps do on first launch; the deep CORS/SSH-tunnel material from the setup guide survives only for people using the website with their own node, collapsed under "Use the website with your node".
- **Clean and clear:** one screen per system, no walls of text, large primary download button, secondary links (other formats, checksums, source) below. Light and dark, 6 languages, accessible, works on a phone (an Android visitor gets the APK card first).
- **Privacy:** no third-party requests, no download counters; downloads go straight to GitHub release assets (stated next to the button, since GitHub sees the download).
- Native builds do not ship this page (the app is already installed); the About dialog links to it for "Get the app on another device".

**Status N7 (2026-12-06):** built (`src/components/pages/InstallPage.tsx`, `src/lib/install.ts`). Download URLs are derived at build time from the deployed `package.json` version and the asset names `apps.yml` produces (`releases/download/vX.Y.Z/am-i-exposed_X.Y.Z_amd64.AppImage`, ...): no network at build, no API call in the browser. Known limits: (1) the website deploys from the bump commit while the tag's release is still a draft, so the links 404 for the ~30 minutes until `apps.yml` publishes; (2) no file sizes (unknown without the API). Proposal, not applied: stable unversioned names (tauri-action `assetNamePattern: "[name]_[arch][setup][ext]"`, the APK as `am-i-exposed_android.apk`) would let the page link `releases/latest/download/<name>`, which always points at the last published release and removes the 404 window; the switch is one function in `src/lib/install.ts`.

## 13. Decisions for the owner

1. **Window chrome:** native decorations everywhere (recommended), or the macOS unified toolbar style.
2. **Typography:** system fonts for interface chrome with Geist Mono for data (recommended), or Geist everywhere.
3. **Learn content:** keep Guide, FAQ, Glossary inside the app (recommended, works offline and without leaking page views), or link to the website.
4. **`bitcoin:` handler:** offer it as an opt-in setting (recommended), or skip.
5. **Privacy screen default:** on for Android, off for desktop (recommended), or on everywhere.
6. **Priority between built-in Tor (N4) and the Electrum backend (N4):** both are large; Tor first is recommended (benefits every backend choice).
