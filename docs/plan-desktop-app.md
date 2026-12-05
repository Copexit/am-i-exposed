# Native Apps (Desktop + Android) Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Phase 0 is a spike: its findings may change later tasks, so record them in the "Spike findings" section before starting Phase 1.

**Goal:** Ship am-i.exposed as installable apps for Linux, Windows, macOS and Android, built and attached to GitHub Releases automatically on every `v*` tag. On first launch, a backend window lets the user permanently configure their own mempool backend (or Tor), and explains the privacy cost of defaulting to mempool.space.

**Architecture:** Tauri v2 wraps the existing static export (`out/`) in the system webview. The web app stays the primary product; native builds are a progressive enhancement behind one small platform module (`src/lib/platform.ts`). In v1 only network access goes native: external `fetch` calls are routed through `tauri-plugin-http` (Rust `reqwest`), which removes CORS and mixed-content limits and enables an optional SOCKS5 proxy (Tor/Orbot). A build-time flag (`NEXT_PUBLIC_DESKTOP=1`) folds away web-only code paths (Umbrel probe, Tor detection, videos). Later phases add native compute (Boltzmann) and encrypted storage behind the same module, then watch-only PSBT coin selection.

**Tech Stack:** Tauri v2 (`@tauri-apps/cli`, `@tauri-apps/api`, `@tauri-apps/plugin-http`), Rust stable, Next.js 16 static export, React 19, TypeScript strict, `tauri-apps/tauri-action` in GitHub Actions, Android SDK/NDK + Java 17 for the APK.

## Roadmap at a glance

The native look, behavior and capabilities after v1 (app shell, menus, no marketing, Rust entity data, built-in Tor, Electrum, Android shell) are detailed in [roadmap-native-apps.md](./roadmap-native-apps.md).


| Version | Scope | Status |
|---|---|---|
| **v1** | Desktop wrapper, first-run backend window, native fetch, SOCKS5 proxy, CI release on tag | Build now |
| **v1.1** | Android APK (same codebase), core entity filter only | Right after v1 |
| **v2** | Native Boltzmann (Tauri command), encrypted SQLite store + OS keychain, opt-in persistent history, mobile biometric unlock | If v1 gets traction |
| **v3** | Watch-only privacy-aware coin selection producing a PSBT, signed externally (hardware wallet via file/QR), broadcast through the user's backend | After v2 |

## Implementation notes (v1, 2026-12-05)

Deviations from the task list below, decided while building:

- **Layout:** the Tauri crate lives at the repo root in `src-tauri/` (Tauri's default), not `desktop/src-tauri/`, so the CLI and its before-build hooks need no working-directory overrides. `scripts/desktop.mjs` sets the env flag cross-platform (Windows `cmd` cannot set env vars inline).
- **No-request-before-consent is enforced in the fetch shim, not by gating `apiReady`:** before a backend is chosen, every external origin is rejected except the one being tested in the first-run window; saving the choice reloads the app so no request built for the old backend survives. One choke point instead of auditing every caller.
- **Native settings:** the web custom-URL panel is replaced by a backend summary plus "Change backend" (its "Reset to default" would silently switch to mempool.space). The SOCKS5 proxy is set in the first-run window only.
- **Identifier:** `exposed.ami.app` (Android package names cannot contain `-`). Product name `am-i-exposed`, window title `am-i.exposed`.
- **Release CI:** a `create-release` job makes the draft before the matrix (parallel jobs cannot reliably find a draft by tag), and the matrix uses its `releaseId`.

## Decisions already made

- **Runtime: Tauri v2**, not Electron. System webview, ~10 MB shell instead of ~100 MB, Rust already in the repo (`boltzmann-rs/`), Android from the same project.
- **Web app stays primary.** Every feature must keep working in the browser. Native builds may do it faster, persist longer, or store more securely, never exclusively.
- **No auto-updater in v1.** An update check is a network request to GitHub that leaks the user's IP from a privacy tool. A later opt-in check is acceptable.
- **No iOS.** Requires a paid Apple Developer account in a real identity, a Mac build host, and App Store/TestFlight distribution.
- **Backend choice persists in webview localStorage** (`ami-custom-api-url`, existing key, plus new keys below). No `tauri-plugin-store` until there is a reason.

## Open decisions (owner, before Phase 3)

1. **Code signing.** macOS notarization and Windows Authenticode/Trusted Signing both require a verified real-world identity that ends up on the certificate. Recommendation for v1: ship unsigned, with `SHA256SUMS` and GitHub build provenance attestations (`actions/attest-build-provenance`, no personal identity), and document the first-launch workaround (macOS right-click > Open or `xattr -cr`, Windows SmartScreen "More info > Run anyway").
2. **Ship the full entity filter on desktop?** `public/data` is ~100 MB (full filter + index 94 MB, core 7.6 MB). Recommendation: full on desktop (offline entity matching is a feature), core only on Android. Confirm after the Phase 0 size measurement.
3. **Linux formats.** Recommendation: AppImage + `.deb`. Add `.rpm`/Flatpak only on request.
4. **Android developer verification.** Google announced mandatory developer verification for sideloaded apps on certified devices (rolling out by country from 2026). Check the current status before investing beyond v1.1; it may affect a pseudonymous APK.

## Global Constraints

- Worktree for all work: `/home/user/am-i-exposed/.claude/worktrees/<name>`, branch `feat/native-apps` (or per-phase branches). Never work in the shared main checkout. Never use `git stash`.
- pnpm only. TypeScript strict, no `any`. Tailwind semantic tokens, never hex. `motion/react` for animation. `"use client"` on interactive components.
- No em dashes anywhere (no U+2014, no backslash-u-2014 escape, no `&mdash;`). UI copy never says "we", "us", "our"; passive voice or "am-i.exposed". Never "proprietary".
- Every new i18n key goes into all 6 locales (`public/locales/{en,es,de,fr,pt,pl}/common.json`); Spanish is Castilian tuteo. Pass `defaultValue` with the English text. Run `/translate` at the end of a UI phase.
- Never log or send user addresses/txids anywhere except the configured backend. Native code must not add telemetry, crash reporting, or update pings.
- The web build (`pnpm build`) must be byte-for-byte unaffected by desktop-only code paths when `NEXT_PUBLIC_DESKTOP` is unset (constant-folded away). Existing e2e must pass unchanged.
- Commits use the repo's local git identity (Copexit). Never pass `-c user.email/-c user.name`. Never add `Co-Authored-By`, "Generated with", session URLs or any AI attribution.
- Never `git push`, open a PR, or push a tag without asking the owner first. Commit freely.
- Gates before any push: `pnpm type-check && pnpm lint && pnpm test && pnpm build`.

## Repo layout (target)

```
desktop/
  src-tauri/
    Cargo.toml             (tauri 2, tauri-plugin-http with "socks" feature)
    build.rs
    src/main.rs            (thin: builder + plugins; mobile entry via lib.rs)
    src/lib.rs             (#[cfg_attr(mobile, tauri::mobile_entry_point)])
    tauri.conf.json        (frontendDist ../../out, version ../../package.json)
    capabilities/default.json
    icons/                 (generated by `tauri icon` from public/ logo)
    gen/android/           (v1.1, generated by `tauri android init`, committed)
src/lib/platform.ts        (isNative + fetch shim; v2 adds compute/storage)
src/components/onboarding/BackendSetup.tsx   (first-run window)
.github/workflows/apps.yml
docs/desktop.md            (user + maintainer docs)
```

`boltzmann-rs/` stays a separate crate (no root Cargo workspace in v1). In v2 the Tauri crate depends on it by path.

---

## Phase 0 - Spike (half a day, all three desktop OSes + one Android device)

Goal: prove the static export runs unmodified in Tauri webviews and measure sizes. Throwaway branch; keep only notes and the minimal `src-tauri` scaffold if it is clean.

- [ ] `pnpm add -D @tauri-apps/cli@^2` and `pnpm tauri init` into `desktop/src-tauri` (frontendDist `../../out`, devUrl `http://localhost:3000`, beforeBuildCommand `pnpm build:desktop`).
- [ ] `pnpm build && pnpm tauri dev` (and `pnpm tauri build`) on Linux (WebKitGTK), macOS (WKWebView), Windows (WebView2). Check:
  - [ ] Trailing-slash routes: `/guide/`, `/observatory/`, `/graph/` resolve to `index.html`; deep links and hash routing (`#tx=...`) work; reload works.
  - [ ] Boltzmann worker loads WASM via fetch + blob URL (`public/workers/boltzmann.worker.js`), multi-worker path runs; matrix renders on a known tx from `docs/testing-reference.md`.
  - [ ] zxing QR worker and camera (`getUserMedia`) work; on macOS this needs `NSCameraUsageDescription` in `Info.plist` via `tauri.conf.json > bundle > macOS`.
  - [ ] Large graph view performance on WebKitGTK (the slowest engine).
  - [ ] Entity filter loads (`public/data/*.bin`).
  - [ ] Theme follows OS (`prefers-color-scheme`) in every webview.
  - [ ] File download/export flows (encrypted backup, saved graphs export) actually save a file; webviews may silently drop `<a download>`. If broken, note it: fix in Phase 1 via `tauri-plugin-dialog` + `tauri-plugin-fs` only for the affected flows.
- [ ] Network behavior without the HTTP plugin (to confirm the plugin is needed): fetch to `https://mempool.space/api` works; fetch to a self-hosted node (`http://umbrel.local:3006/api`) fails on CORS/mixed content. Record the exact errors.
- [ ] With `tauri-plugin-http`: the same self-hosted fetch succeeds; SOCKS5 via `127.0.0.1:9050` reaches a `.onion` mempool.
- [ ] Android: `pnpm tauri android init` + `pnpm tauri android dev` on a device. Check cleartext `http://` to a LAN node through the plugin (Rust sockets should bypass Android's cleartext policy; if not, add a network security config), camera permission, worker + WASM, layout of settings and the first-run window on a phone.
- [ ] Measure: installer sizes per format with full vs core entity filter, videos excluded.
- [ ] Write findings into "Spike findings" below, adjust Phases 1-4 if anything fails.

### Spike findings

_(fill in during Phase 0)_

---

## Phase 1 - Desktop build flag + native fetch

### Task 1.1: Build flag and script

- [ ] `next.config.ts`: add `NEXT_PUBLIC_DESKTOP: process.env.NEXT_PUBLIC_DESKTOP ?? ""` to `env` (same constant-folding pattern as `NEXT_PUBLIC_VIDEOS`).
- [ ] `src/lib/platform.ts`: `export const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";`
- [ ] `package.json`: `"build:desktop": "NEXT_PUBLIC_DESKTOP=1 pnpm build && node scripts/prune-desktop-out.mjs"`. The prune script deletes `out/media/` (videos) and, when `AIE_DATA=core`, `out/data/*-full.bin`. Prefer pruning `out/` over changing the web build. Use `cross-env` only if Windows CI needs it (check if already installed first; otherwise run the env var via the workflow `env:` instead of the script).
- [ ] Confirm the web build is unaffected: `pnpm build` output identical before/after (diff `out/` file list and a hash of `out/_next/static`).

### Task 1.2: Skip web-only probes in native builds

- [ ] `src/hooks/useLocalApi.ts`: when `IS_NATIVE`, resolve immediately to `{ isUmbrel: false, status: "unavailable", ... }` without probing `/api/local-info` (served by Tauri's asset protocol it would just 404).
- [ ] `src/context/NetworkContext.tsx`: `skipTor = IS_NATIVE || isUmbrel || !!customUrl`. Tor reachability in native builds comes from the SOCKS5 setting, not from the Cloudflare/onion probes in `useTorDetection.ts`.
- [ ] Unit tests: native flag short-circuits both probes (mock the flag via `vi.stubEnv` + module reset, following existing hook test patterns in `src/hooks/__tests__/`).

### Task 1.3: Native fetch shim

Fetch is called directly in at least 10 places (`fetch-with-retry.ts`, `detect-network.ts`, `backend-network.ts`, `observatory/transport.ts`, `chainalysis-check.ts`, `filter-loader.ts`, `NetworkSettings.tsx`, `useWalletAnalysis.ts`, `useChainTip.ts`, `useTorDetection.ts`), so patch once at startup instead of touching call sites.

- [ ] `src/lib/platform.ts`: `installNativeFetch()`; when `IS_NATIVE`, wrap `globalThis.fetch` so that absolute `http(s)://` URLs whose origin differs from `location.origin` go through `@tauri-apps/plugin-http`'s `fetch`; everything else (app assets, `/data/*.bin`, `/wasm/*`, `/locales/*`) uses the original fetch. Preserve `AbortSignal` and the response type (`Response`).
- [ ] Call `installNativeFetch()` once from the root client provider (before any query runs), behind `IS_NATIVE` so the import is tree-shaken from the web build (dynamic `import()` inside the branch).
- [ ] Workers: the Boltzmann and zxing workers only fetch same-origin assets, so they need no shim. Verify no worker fetches external URLs (`grep -n "fetch(" public/workers/*.js`).
- [ ] Rust: register `tauri_plugin_http::init()`; `capabilities/default.json` grants `http:default` with scope `[{ "url": "http://*" }, { "url": "https://*" }]` (the user chooses the backend, so the scope cannot be narrower). Enable reqwest SOCKS support (`tauri-plugin-http` feature `socks`, verify the exact feature name for the pinned version).
- [ ] Unit test for the routing predicate (pure function `shouldRouteNative(url, origin)`): same-origin relative, same-origin absolute, external https, external http, `.onion`, `data:`/`blob:` URLs.

### Task 1.4: SOCKS5 proxy setting

- [ ] New localStorage key `ami-socks-proxy` (e.g. `socks5h://127.0.0.1:9050`; `socks5h` so DNS resolves through Tor, required for `.onion`). Store via `createLocalStorageStore` with a validator that accepts only `socks5h?://host:port`.
- [ ] Shim passes the proxy to the plugin. If the plugin's JS `fetch` does not accept a per-request proxy option for the pinned version, add a tiny Rust command `set_proxy(url)` that rebuilds the client, or fall back to a custom `#[tauri::command] native_fetch` (decide from the plugin API during Phase 0).
- [ ] When a proxy is set, every external request must use it (no direct fallback). Test: proxy unreachable means requests fail with a clear diagnostic, never silently go direct.
- [ ] Settings UI: the proxy field appears in `src/components/settings/NetworkSettings.tsx` only when `IS_NATIVE`.

### Task 1.5: CSP

- [ ] `src/app/layout.tsx` CSP meta: when `IS_NATIVE`, append `ipc: http://ipc.localhost` to `connect-src` (Tauri IPC). Keep the web CSP string unchanged.
- [ ] Set `app.security.csp` in `tauri.conf.json` to `null` (the page meta CSP is the single source of truth) or mirror it; pick one and document why in `docs/desktop.md`.

---

## Phase 2 - First-run backend window

### Behavior

Shown when `IS_NATIVE` and `localStorage["ami-backend-choice"]` is unset. Blocks scanning until a choice is saved. Re-openable from Settings ("Change backend"). Not shown on the web build.

Three options, in this order:

1. **Own node (recommended).** URL input with examples (`http://umbrel.local:3006/api`, `http://localhost:8999/api`, `https://mempool.example.com/api`, `.onion` URLs when a proxy is set). "Test connection" reuses the existing verification and diagnostics (`src/lib/api/backend-network.ts`, `src/lib/api/url-diagnostics.ts`, `normalizeApiUrl`), shows the detected chain and the tip height, and warns about `romanz/electrs` limitations (link to `docs/mempool-self-hosted-differences.md` content in the setup guide). Saving writes `ami-custom-api-url` (existing) and `ami-backend-choice = "custom"`.
2. **Through Tor.** SOCKS5 proxy field (default `socks5h://127.0.0.1:9050`; hint: Tor daemon, Tor Browser uses 9150, Orbot on Android) plus the mempool.space onion API URL from `src/lib/bitcoin/networks.ts`. Test connection goes through the proxy. Saves `ami-socks-proxy`, `ami-custom-api-url`, `ami-backend-choice = "tor"`.
3. **Public mempool.space.** Requires ticking an acknowledgement before the button enables. Copy (English source, passive voice):
   - "mempool.space receives your IP address together with every address and transaction looked up, and can link them into a profile of your wallet."
   - "Running an own node or routing through Tor avoids this. See the setup guide."
   Saves `ami-backend-choice = "public"`.

A persistent indicator (reuse the existing custom-API badge) shows which backend is active; in "public" mode it uses the `medium` severity color as a standing reminder.

### Tasks

- [ ] `src/hooks/useBackendChoice.ts`: `createLocalStorageStore<"custom" | "tor" | "public" | null>("ami-backend-choice", null, validator)`.
- [ ] Verify no existing clear/reset flow wipes `ami-backend-choice`, `ami-custom-api-url` or `ami-socks-proxy` (current code has no `localStorage.clear()`; keep it that way and add a test asserting the keys survive "Clear cache").
- [ ] `src/components/onboarding/BackendSetup.tsx`: modal using existing dialog/focus-trap primitives (`useFocusTrap`), design tokens from `docs/ui/design.md`, keyboard accessible, works at 360 px width (Android).
- [ ] Mount it in the root layout client tree behind `IS_NATIVE`; gate `apiReady` in `NetworkContext` on a saved choice so no request leaves before the user decides (this is the point of the window: zero mempool.space requests before consent).
- [ ] Test: with the native flag and no choice saved, no `fetch` to any external origin happens before a choice is saved (spy on the shim).
- [ ] Settings: "Change backend" button reopens the window; current choice summary.
- [ ] i18n keys in all 6 locales; run `/translate`.
- [ ] Component tests (jsdom) for each path: custom URL validated and saved, Tor saved with proxy, public button disabled until acknowledgement ticked.

---

## Phase 3 - Release CI (desktop)

### Task 3.1: `.github/workflows/apps.yml`

- [ ] Triggers: `push: tags: ['v*']` (same tag as `docker-umbrel.yml`) and `workflow_dispatch` (builds artifacts without creating a release, for testing).
- [ ] Matrix:
  - `ubuntu-22.04` (older glibc for wider AppImage compatibility): install `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`; bundles `appimage,deb`.
  - `windows-latest`: bundles `msi,nsis`.
  - `macos-latest`: `--target universal-apple-darwin` (add `rustup target add x86_64-apple-darwin aarch64-apple-darwin`); bundle `dmg`.
- [ ] Steps: checkout, pnpm/action-setup, setup-node 22 with pnpm cache, `dtolnay/rust-toolchain@stable`, `Swatinem/rust-cache` (workspace `desktop/src-tauri`), `pnpm install --frozen-lockfile`, `tauri-apps/tauri-action@v0` with `projectPath: desktop`, `tagName: ${{ github.ref_name }}`, `releaseDraft: true`, `args` per matrix entry. Desktop build env: `NEXT_PUBLIC_DESKTOP=1`.
- [ ] WASM: the committed `public/wasm/boltzmann/` is used as-is (no wasm-pack in this workflow).
- [ ] Final job `publish` (needs all matrix jobs): download release assets, generate `SHA256SUMS`, `actions/attest-build-provenance` over all assets (needs `id-token: write`, `attestations: write`), upload `SHA256SUMS`, then flip the draft to published (`gh release edit --draft=false`).
- [ ] Permissions: `contents: write` only where the release is written.
- [ ] Dry run via `workflow_dispatch` on the branch; download and install each artifact on a real machine before the first tagged release.

### Task 3.2: Version and release process

- [ ] `tauri.conf.json` `"version": "../../package.json"` so the existing bump step covers native apps. Verify `Cargo.toml` version does not need a separate bump (Tauri uses the config version for bundles; keep `Cargo.toml` at `0.0.0` or sync via the bump step if the bundle tooling complains).
- [ ] Update the Release Process in `CLAUDE.md` and the `/deploy` command: after pushing the tag, check the `apps.yml` run and that the release has all assets + `SHA256SUMS`.

---

## Phase 4 - Docs

- [ ] `docs/desktop.md`: install per OS (including the unsigned first-launch workaround), verifying downloads (`sha256sum -c`, `gh attestation verify <file> --repo Copexit/am-i-exposed`), backend options and their threat model, where data is stored (webview profile dirs per OS), how to fully wipe it, building locally (`pnpm tauri dev`, `pnpm tauri build`), Linux system deps.
- [ ] README: "Download" section linking to the latest release.
- [ ] `docs/README.md` index: add this plan and `desktop.md`.
- [ ] `docs/development-guide.md`: short "Native builds" section (flag, `platform.ts`, fetch shim rule: never call the Tauri plugin directly from feature code).

---

## v1.1 - Android APK

- [ ] `pnpm tauri android init` in `desktop/src-tauri`; commit `gen/android/` (minus build outputs; add to `.gitignore` what the generator marks as generated).
- [ ] Manifest: `INTERNET`, `CAMERA` (QR); ensure the webview grants `getUserMedia` (Tauri's Android webview client handles permission requests; verify on device). Network security config for cleartext only if Phase 0 showed it is needed.
- [ ] Build env: `NEXT_PUBLIC_DESKTOP=1 AIE_DATA=core` (core entity filter only, no videos).
- [ ] Signing: generate a release keystore once (alias without personal data), store base64 keystore + passwords in GitHub secrets (`ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`). Back the keystore up offline: losing it means existing installs can never be updated.
- [ ] `apps.yml` job `android` on `ubuntu-latest`: setup-java 17, `android-actions/setup-android`, NDK install, `rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android`, `pnpm tauri android build --apk` (universal APK; split per ABI only if size demands it), sign with `apksigner`, upload `am-i-exposed-<version>.apk` to the release; included in `SHA256SUMS` and provenance.
- [ ] Docs: Obtainium install instructions (tracks GitHub releases), Orbot setup for the Tor option.
- [ ] Later: F-Droid (needs reproducible builds of Next.js + Rust output; separate effort). Not Google Play (developer identity).

---

## v2 - Native compute and encrypted storage

Only start if v1 is used. Each item extends `src/lib/platform.ts`; feature code never imports Tauri APIs directly.

### Native Boltzmann

- [ ] Tauri crate depends on `boltzmann-rs` by path; `#[tauri::command] async fn boltzmann(input) -> Result<Matrix>` running on a blocking thread pool, parallelizing the DFS phase (e.g. `rayon`). Must return exactly the same output shape as the worker (`[nOut][nIn]`, values sorted descending).
- [ ] `platform.compute.boltzmann(input)`: native command when `IS_NATIVE`, existing multi-worker WASM path otherwise; `useBoltzmann` switches to it.
- [ ] Parity test: run the known-tx vectors from `boltzmann-rs/tests/` through both paths in CI (Rust test for native, existing Vitest for WASM, same expected outputs).
- [ ] Benchmark against the current multi-worker WASM (see existing perf notes) before raising the auto-compute limit on native; only raise it if the measured gain justifies it.

### Encrypted storage

- [ ] SQLite via `rusqlite` with `bundled-sqlcipher`; DB key is 32 random bytes generated on first use and stored in the OS keychain via the `keyring` crate (macOS Keychain, Windows Credential Manager, Linux Secret Service; on Android, Android Keystore via a small plugin or `tauri-plugin-stronghold` replacement, evaluate then).
- [ ] Linux fallback when no Secret Service is running (headless/minimal WMs): passphrase prompt, never a plaintext key on disk.
- [ ] `platform.storage`: same interface the IndexedDB cache layer (`docs/adr-indexeddb-cache.md`) and saved wallets/graphs use, so native swaps the backend without touching features.
- [ ] Opt-in "Keep scan history" (off by default): stores checked addresses/txids with timestamps encrypted; one-click wipe; respects the existing "Persist cache" semantics. Copy explains that a stored history is sensitive if the device is seized.
- [ ] Biometric unlock: Android via `tauri-plugin-biometric` (gates the keychain key). Desktop Touch ID / Windows Hello need a custom plugin per OS; defer until requested, use an optional app passphrase meanwhile.
- [ ] Migration: on first native run with v2, offer to import existing IndexedDB data into the encrypted store, then clear IndexedDB.

---

## v3 - Watch-only coin selection with PSBT

Builds on existing pieces: saved xpub wallets, UTXO list with coin freezing, Before You Send (PSBT analysis), broadcast module.

- [ ] Privacy-aware coin selection in `src/lib/` (pure TS, works on web too): avoid merging coins from different clusters/entities, respect frozen coins, prefer exact-match/no-change, flag toxic change; every choice explained with existing finding IDs.
- [ ] Build an unsigned PSBT with `@scure/btc-signer` (already a dependency) including BIP32 derivation info so hardware wallets can sign.
- [ ] Export as file and animated QR (BC-UR/BBQr; the scanner side already exists), import the signed PSBT back, run Before You Send analysis on it, broadcast via the existing confirm step to the configured backend.

## Non-goals

- **Electron, a bundled local HTTP server, native tray/menu bar, global hotkeys.** Add only on concrete demand.
- **Auto-updater without opt-in.**
- **iOS.**
- **Divergent native-only features.** Native may enhance, never fork, the web app.

## Risks

| Risk | Mitigation |
|---|---|
| WebKitGTK quirks (performance, WASM, workers) | Phase 0 checks on Linux first; document known issues |
| Unsigned binaries scare users / Gatekeeper "damaged app" | Clear docs, SHA256SUMS, provenance attestations; revisit signing if adoption warrants an identity |
| Shim misses a request (direct fetch to external origin fails in webview) | Global patch rather than per call site; test that all external origins route native |
| A request leaves before the backend is chosen | `apiReady` gated on choice; test with a fetch spy |
| Proxy configured but traffic goes direct | No fallback path; test with unreachable proxy |
| Android keystore loss | Offline backup documented in the maintainer checklist |
| Android sideload verification requirements | Re-check status before v1.1 release |
| Installer size with full entity filter | Measured in Phase 0; core-only option already in the prune script |
