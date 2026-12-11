# CLAUDE.md - Project Instructions for AI Assistants

## Build & Test

- **Package manager:** pnpm (do not use npm or yarn)
- **Dev server:** `pnpm dev`
- **Build (static export):** `pnpm build`
- **Lint:** `pnpm lint` (`--max-warnings 0`, type-aware rules)
- **Type-check:** `pnpm type-check`
- **Unit/hook tests:** `pnpm test` (one Vitest run; DOM tests opt into jsdom per file), `pnpm test:coverage`
- **E2E:** `pnpm test:e2e` (Playwright against `out/`, run `pnpm build` first). Native app e2e (mocked Tauri IPC, tauri.conf.json CSP): `pnpm build:desktop && mv out out-native`, then `pnpm test:e2e` also runs the `native` project
- **Tauri (Rust):** `cd src-tauri && cargo test`; capabilities and the app manifest (`src-tauri/build.rs`) must list every command of `generate_handler!` (checked by `src/lib/__tests__/tauri-acl.test.ts`)
- **CLI tests:** `cd cli && pnpm test`

## Code Style Rules

### No em dashes

Never use em dashes in any form:
- No literal `---` (U+2014) characters
- No `\u2014` unicode escapes
- No `&mdash;` HTML entities

Use a regular hyphen with spaces instead: ` - `

This applies to all strings, comments, UI text, metadata, test descriptions, and documentation within `src/`.

### Voice and tone in UI text

- **Never use "we", "us", or "our"** in UI copy, metadata, FAQ answers, or any user-facing text. This tool is not a person, company, or group.
- Use **passive voice** or refer to the tool by name ("am-i.exposed").
- Data is never "transmitted to us" - say "transmitted to anyone" or specify the actual recipient (e.g., "mempool.space for blockchain data").
- Correct: "Your addresses and transactions are never logged, stored, or transmitted to anyone except the mempool.space API (or your own instance)."
- Wrong: "We don't store your data." / "Your data is never transmitted to us."

### General

- TypeScript strict mode, no `any` types
- Tailwind CSS 4 for styling (use semantic tokens like `bg-surface-inset` over hardcoded hex values)
- Use `motion/react` (not `framer-motion`) for animations
- Next.js 16 with static export (`output: "export"`)
- All Bitcoin amounts in satoshis (never BTC floats in logic)
- Dark and light themes: the theme follows the OS by default (System / Light / Dark in settings, `useTheme`); tokens live in `src/app/globals.css` (`:root` dark, `html[data-theme="light"]` light) and are mirrored for JS in `src/lib/palette.ts`
- `"use client"` on all interactive pages/components (static export does not support RSC)

### Bitcoin-specific

- Support all mempool.space networks: mainnet, testnet4, signet
- Address validation must be network-aware (bc1 for mainnet, tb1 for testnet/signet)
- API: mempool.space only (no secondary/fallback APIs)
- Never log or send user addresses/txids anywhere. Local browser storage only (response cache and saved wallets), governed by the "Persist cache" setting and clearable; raw xpubs are stored only in wallet bookmarks after explicit confirmation

### Severity levels

Use these consistently for findings:
- `critical` - red (#ef4444)
- `high` - orange (#f97316)
- `medium` - amber (#eab308)
- `low` - blue (#60a5fa)
- `good` - green (#28d065)

## Boltzmann WASM

The real Boltzmann Link Probability Matrix is implemented in Rust, compiled to WASM, and runs in a Web Worker.

- **Rust crate**: `boltzmann-rs/` - 4-phase algorithm (subset sum, input decomposition, DFS enumeration, matrix finalization)
- **Pre-built WASM**: `public/wasm/boltzmann/` - ~70KB `.wasm` + JS glue, committed to git
- **Worker**: `public/workers/boltzmann.worker.js` - plain JS (not TypeScript), loads WASM via fetch+blob URL
- **Hook**: `src/hooks/useBoltzmann.ts` - singleton worker, auto-compute for <=8x8 txs
- **UI**: `src/components/viz/LinkabilityHeatmap.tsx` - the Link Probability Matrix, rendered by `src/components/results/DeepAnalysisTxid.tsx` inside the analyst workspace (`src/components/results/AnalystWorkspace.tsx`) of a tx result

### Rebuilding WASM

Requires `rustup target add wasm32-unknown-unknown` and `cargo install wasm-pack`.

```bash
pnpm build:wasm          # Runs scripts/build-boltzmann-wasm.sh
cd boltzmann-rs && cargo test   # Run Rust tests (known-tx vectors in tests/)
```

After rebuilding, commit the updated files in `public/wasm/boltzmann/`. The worker JS in `public/workers/` is hand-written, not generated.

### Key gotchas

- Worker must be plain `.js` in `public/` - Next.js static export doesn't bundle `.ts` workers correctly
- WASM JS glue uses `import.meta.url` internally but our worker overrides with explicit fetch+blob URL
- `serde_wasm_bindgen` returns u64 as BigInt - worker converts to Number via `toNum()`
- Matrix dimensions: `[nOut][nIn]` (outputs as rows, inputs as columns), sorted by value descending
- CI builds WASM from source via `wasm-pack` (Rust deps cached)

## Payjoin sender WASM

BIP77 v2 sending engine in Rust (`payjoin-send-rs/`, pinned rust-payjoin rev), compiled to WASM, run in a Web Worker.

- **Pre-built WASM**: `public/wasm/payjoin/` (committed). Rebuild: `pnpm build:wasm:payjoin` (`pnpm build:wasm` runs Boltzmann and Payjoin)
- **Worker**: `public/workers/payjoin.worker.js` - plain JS, `{ id, fn, args }` -> `{ id, result | error }`; a Rust trap (panic=abort) drops the instance and replies `error: "trap: ..."`
- **Tests**: `cd payjoin-send-rs && PAYJOIN_MAILROOM_BIN=<path> cargo test --locked` (mailroom: `cargo install --git https://github.com/payjoin/rust-payjoin --rev <pinned rev> payjoin-mailroom --locked`; CI fails if it is missing)
- Loaded lazily, only when a v2 `pj` URI is entered or a session is open
- **E2E**: `bash scripts/payjoin-test-stack.sh` (local mailroom + relay + receiver bot), `NEXT_PUBLIC_PAYJOIN_TEST=1 pnpm build` into `out-payjoin`, then `PAYJOIN_E2E=1 pnpm exec playwright test e2e/payjoin-send.spec.ts e2e/bundle-split.spec.ts`. `NEXT_PUBLIC_PAYJOIN_TEST=1` makes the only relay `http://localhost:3502` (http is refused otherwise)

## Session Safety

- **Always commit work before ending a session.** Uncommitted changes to tracked files can be lost between sessions (IDE auto-revert, git hooks, other processes). If work is in progress and not ready to commit to main, commit to a WIP branch. Never leave substantial uncommitted changes across a session boundary.

## Deployment Rules

- **NEVER deploy without explicit user permission.** Always ask first.
- **NEVER git push without explicit user permission.** Commit freely, but always ask before pushing to remote.
- **NEVER edit code directly on the VPS.** All changes happen locally, then commit, push, pull on server.
- **NEVER commit feedback files** or any file containing real names of testers/collaborators. Use `.gitignore`.
- **NEVER expose tester identities** in commit messages, code comments, or any pushed file.

## Release Process

- **Always run `pnpm test && pnpm lint && pnpm type-check && pnpm build` before pushing.** CI runs type-check and will fail on type errors that `pnpm test` alone does not catch. Do not push without verifying the build passes locally.
- After removing or adding dependencies, always run `pnpm install` to sync `pnpm-lock.yaml`. CI uses `--frozen-lockfile` and will fail on mismatches.
- Use `/deploy` command for the full pipeline: type-check, build, bump version, commit, push, GH Pages, Umbrel release.

### Publish New Umbrel Release

1. Run `pnpm lint && pnpm test && pnpm build` - all must pass
2. Bump `version` in `package.json` and `cli/package.json` (e.g. `0.35.5` -> `0.35.6`); rename `## [Unreleased]` in `CHANGELOG.md` to `## [X.Y.Z] - YYYY-MM-DD` (the apps release fails without that section; see `SIGNING.md`); run `node scripts/update-ohttp-keys.mjs` to refresh the bundled Payjoin OHTTP keys in `src/lib/payjoin/ohttp-keys.json`
3. Commit (including `src/lib/payjoin/ohttp-keys.json`): `chore: bump version to X.Y.Z`
4. Tag: `git tag vX.Y.Z`
5. Push: `git push origin main --tags` - triggers CI to build both Docker images
6. Update `~/copexit-umbrel-app-store/copexit-am-i-exposed/`:
   - `docker-compose.yml`: bump both image tags to `vX.Y.Z`
   - `umbrel-app.yml`: bump `version` to `X.Y.Z` (no `v` prefix), update `releaseNotes`
7. Commit and push the app store: `git push origin master`
8. Verify CI at `github.com/Copexit/am-i-exposed/actions` - main image takes 5-10 min (arm64 cross-compile)
9. The same tag runs `.github/workflows/apps.yml` (desktop apps): check the release has the Linux, Windows and macOS bundles plus `SHA256SUMS` once it publishes (see `docs/desktop.md`)

## Slash Commands

- `/deploy [patch|minor|major]` - Full deploy pipeline
- `/devserver [port]` - Kill and restart dev server (default: 3000)
- `/feedback <folder>` - Parse feedback screenshots/audio into actionable markdown
- `/audit-loop <end-time>` - Run expert audit + fix loop until specified time
- `/translate [lang]` - Sync all i18n locale files

## Documentation

Project documentation lives in `docs/`. Before tackling new tasks, explore this folder for context. Key references:

- **`docs/privacy-engine.md`** - Canonical heuristic reference (all registered heuristics), scoring model, threat model
- **`docs/development-guide.md`** - Architecture, components, state machine, API endpoints
- **`docs/ui/design.md`** - UI design system: tokens, type, layout, components, copy rules
- **`docs/testing-reference.md`** - Example transactions/addresses with expected grades
- **`docs/research-boltzmann-entropy.md`** - Entropy math and implementation notes

See `docs/README.md` for the full index including research, deployment guides, and feature specs.
