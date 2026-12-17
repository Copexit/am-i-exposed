# Private Wallet Migration (v0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A "Migrate" action on a single-sig wallet that plans, signs in waves and broadcasts one self-send per coin to another wallet's change chain, spread over a window with locktime-scheduled heights and distinct fees.

**Architecture:** Pure planner and wave logic in `src/lib/wallet/migration/` (no React, fully unit tested with a fixed random source); a small persisted store; one dialog `MigrateDialog` that reuses `buildPsbt`, `freshCoins`, `SignStep`, `matchSigned` and `broadcastTx`; a broadcaster hook that runs while the dialog's wallet view is open.

**Tech Stack:** TypeScript strict, React 19, @scure/btc-signer via `psbt-builder.ts`, vitest, react-i18next.

**Spec:** `docs/superpowers/specs/2026-12-13-wallet-migration-design.md`

## Global Constraints

- One transaction per coin: one input, one output, no change; the only multi-input transactions are coins on the same address. Never merge anything else.
- Destination: chain `/1` of the destination key, indexes assigned per wave in broadcast-height order from the next unused index (fresh gap check, `CHANGE_GAP` = 20).
- Window presets 7, 30, 60, 90 days (default 30); 144 blocks per day; wave length 2016 blocks (14 days); broadcast grace 6 blocks.
- nLockTime = the row's height. Version 2, `RBF_SEQUENCE`, as `buildPsbt` does.
- Fee band per wave: `hourFee` to `halfHourFee` from `getRecommendedFees()`, widened to at least 1 sat/vB wide; floor 1 sat/vB; no two rates in a wave equal, no integer rate.
- Siblings (coins created by the same txid): at least one other row and at least 144 blocks between them when the window allows.
- Unconfirmed coins and coins that would be dust after the band's top fee are skipped and listed with a reason.
- Statuses: `planned | signed | sent | confirmed | missed | dead`.
- Persistence: `storage` key `ami-migration` added to `SECURE_LOCAL_KEYS`; deleted on End plan or completion.
- Copy: no em dashes, no we/us/our, never "proprietary"; six locales (es Castilian tuteo, wallet = "billetera"; pt Brazilian). Label the feature "Experimental".
- Amounts in sats; mainnet, testnet4, signet.
- Local checks only within the RAM budget: `NODE_OPTIONS=--max-old-space-size=1024 npx vitest run <files> --no-file-parallelism`, `NODE_OPTIONS=--max-old-space-size=2304 npx tsc --noEmit -p .`, `pnpm lint`. No `pnpm build`, no full vitest run.
- Commits as the repo identity, no attribution trailers. No push without the owner's OK.

## Review Focus

- A wallet with one coin, or only siblings (all outputs of one tx): the planner still produces a valid schedule and the sibling rule degrades to "as far apart as possible" (Task 1 test).
- The tip moves several blocks between broadcaster ticks: at most one broadcast per tick, rows past height + 6 become missed, never sent late (Task 4 test).
- A source coin spent elsewhere after signing: the row becomes dead and its signed hex is discarded, never broadcast (Task 4 test).
- A signed file loaded for the wrong row or with a changed output: rejected by `matchSigned`, the row stays planned (Task 6 test).
- Reload in the middle of a wave: rows, signed hex and assigned indexes come back from storage and the next wave starts after the highest assigned index (Task 3 test).

---

## File Structure

- `src/lib/wallet/migration/plan.ts` - types, grouping, skipping, height draw, sibling spacing, fee rates, vsize.
- `src/lib/wallet/migration/wave.ts` - wave selection, index assignment, missed/dead transitions, due rows, labels.
- `src/lib/wallet/migration/store.ts` - load/save/end the plan in `storage`.
- `src/lib/wallet/migration/destination.ts` - parse the destination, next unused change index over the backend.
- `src/hooks/useMigrationBroadcaster.ts` - tip polling, status refresh, in-app broadcast.
- `src/components/wallet/migrate/MigrateDialog.tsx` - setup, plan table, wave signing, broadcast mode.
- `src/components/wallet/migrate/WaveSigning.tsx` - per-row SignStep, download all, load signed files.
- Modify: `src/lib/platform.ts` (SECURE_LOCAL_KEYS), `src/components/wallet/WalletBar.tsx` (Migrate action), `src/components/flows/WalletResults.tsx` (open the dialog), `src/locales/*/translation.json` (six files, `wallet.migrate.*`), `docs/development-guide.md` (one paragraph).

---

### Task 1: Planner

**Files:**
- Create: `src/lib/wallet/migration/plan.ts`
- Test: `src/lib/wallet/migration/__tests__/plan.test.ts`

**Interfaces:**
- Consumes: `INPUT_VB` and `scriptType(address)` from `@/lib/analysis/coin-selection`; `dustLimit(address)` from `psbt-builder.ts`; `cryptoRandom` as the default random source.
- Produces:
  ```ts
  export type RowStatus = "planned" | "signed" | "sent" | "confirmed" | "missed" | "dead";
  export interface MigrationCoin { txid: string; vout: number; value: number; address: string; chain: 0 | 1; index: number; confirmed: boolean }
  export interface MigrationRow {
    id: string;              // first coin's "txid:vout"
    coins: MigrationCoin[];  // one, or several on the same address
    height: number;          // broadcast height = nLockTime
    status: RowStatus;
    destIndex?: number; destAddress?: string;
    fee?: number; signedHex?: string; txid?: string;
  }
  export interface Skipped { coin: MigrationCoin; reason: "unconfirmed" | "dust" }
  export const BLOCKS_PER_DAY = 144;
  export const WINDOW_DAYS = [7, 30, 60, 90] as const;
  export function groupCoins(coins: MigrationCoin[]): MigrationCoin[][];
  export function rowVsize(coins: MigrationCoin[], destAddress: string): number;
  export function drawHeights(n: number, from: number, to: number, random?: (n: number) => number): number[];
  export function spaceSiblings(rows: MigrationRow[], minGap?: number): MigrationRow[];
  export function planMigration(p: { coins: MigrationCoin[]; tip: number; windowDays: number; topRate: number; sampleDest: string; random?: (n: number) => number }): { rows: MigrationRow[]; skipped: Skipped[] };
  export function feeRates(n: number, band: { lo: number; hi: number }, random?: (n: number) => number): number[];
  export function feeFor(rate: number, vsize: number): number;
  ```

- [ ] **Step 1: Write the failing tests** (`random` is a seeded LCG `(n) => Math.floor(next() * n)`)
  - `groupCoins`: two coins on address A and one on B give `[[a1, a2], [b1]]`.
  - `drawHeights(50, 1000, 1000 + 30 * 144)`: 50 heights, sorted, all in `(from, to]`, all distinct.
  - `planMigration`: an unconfirmed coin goes to `skipped` with `"unconfirmed"`; a 400-sat p2wpkh coin at `topRate` 5 goes to `skipped` with `"dust"`; every row has `status: "planned"`, height in the window, and no `destIndex`.
  - `spaceSiblings`: 10 rows, 3 of them siblings (same txid on different addresses), window 30 days: in height order no two siblings are adjacent and their heights differ by at least 144.
  - `spaceSiblings` with only siblings (3 rows, all same txid, window 7 days): returns 3 rows and does not throw; heights stay inside the window.
  - `feeRates(20, { lo: 2, hi: 2 })`: the band is widened to `{ lo: 1.5, hi: 2.5 }` (centered, at least 1 wide, floor 1), all 20 distinct, none an integer, all within the widened band.
  - `feeFor(2.37, 110)` = `Math.ceil(2.37 * 110)` = 261; when that fee divided by vsize is an integer, one sat is added.

- [ ] **Step 2: Run** `NODE_OPTIONS=--max-old-space-size=1024 npx vitest run src/lib/wallet/migration --no-file-parallelism`. Expected: FAIL (module missing).

- [ ] **Step 3: Implement `plan.ts`.** `rowVsize` = 11 + output vbytes of the destination's script type (p2wpkh 31, p2tr 43, p2sh 32, p2pkh 34) + `INPUT_VB` per input. `drawHeights`: n uniform draws in `(from, to]`, sorted, collisions bumped to the next free height. `spaceSiblings`: greedy repair, swap a sibling's height with the nearest non-sibling row's height until the rule holds or no swap improves it. `planMigration` uses `sampleDest` only for the dust check (`value - feeFor(topRate, rowVsize) < dustLimit(sampleDest)`). Rates drawn with two decimals.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit** `git add src/lib/wallet/migration && git commit -m "feat(migrate): planner for heights, siblings and fees"`

### Task 2: Destination

**Files:**
- Create: `src/lib/wallet/migration/destination.ts`
- Test: `src/lib/wallet/migration/__tests__/destination.test.ts`

**Interfaces:**
- Consumes: `walletKey`, `changeAddress`, `CHANGE_GAP`, `WalletKey` from `psbt-builder.ts`; `isXpubOrDescriptor`, `parseXpub` from `@/lib/bitcoin/descriptor`.
- Produces:
  ```ts
  export function destinationKey(input: string, network: BitcoinNetwork): WalletKey | "invalid" | "multisig" | "network";
  export interface UsageReader { getAddress(address: string): Promise<{ chain_stats: { tx_count: number }; mempool_stats: { tx_count: number } }> }
  export async function nextUnusedChange(reader: UsageReader, key: WalletKey, floor: number): Promise<number>;
  ```

- [ ] **Step 1: Write the failing tests:** a testnet tpub on mainnet gives `"network"`; a `wsh(sortedmulti(...))` gives `"multisig"`; garbage gives `"invalid"`; `nextUnusedChange` with a fake reader where change indexes 0-4 are used returns 5; with `floor` 12 returns 12 when 12 is unused; with index 7 used and 0-6 unused returns 8 (scans up to `CHANGE_GAP` unused in a row past the highest used).
- [ ] **Step 2: Run** the vitest command on `src/lib/wallet/migration/__tests__/destination.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `nextUnusedChange` walks indexes from 0, tracks the highest used, stops after `CHANGE_GAP` unused in a row, returns `max(highestUsed + 1, floor)`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(migrate): destination key and next unused change index`.

### Task 3: Waves, statuses, labels and the store

**Files:**
- Create: `src/lib/wallet/migration/wave.ts`, `src/lib/wallet/migration/store.ts`
- Modify: `src/lib/platform.ts:578` (add `"ami-migration"` to `SECURE_LOCAL_KEYS`)
- Test: `src/lib/wallet/migration/__tests__/wave.test.ts`, `__tests__/store.test.ts`

**Interfaces:**
- Consumes: Task 1 types, `drawHeights`, `feeRates`, `feeFor`, `rowVsize`.
- Produces:
  ```ts
  export const WAVE_BLOCKS = 2016;
  export const GRACE_BLOCKS = 6;
  export interface MigrationPlan {
    v: 1; sourceId: string; network: BitcoinNetwork; destInput: string;
    windowDays: number; createdTip: number; endHeight: number;
    mode: "app" | "pool"; nextIndex: number; rows: MigrationRow[];
  }
  export function waveRows(plan: MigrationPlan, tip: number): MigrationRow[];                       // planned rows with height <= tip + WAVE_BLOCKS, height order
  export function assignWave(plan: MigrationPlan, tip: number, firstIndex: number, band: { lo: number; hi: number }, dest: WalletKey, random?: (n: number) => number): MigrationPlan; // indexes, addresses, fees
  export function dueRow(plan: MigrationPlan, tip: number): MigrationRow | null;                    // first signed row with height <= tip <= height + GRACE_BLOCKS
  export function markMissed(plan: MigrationPlan, tip: number, random?: (n: number) => number): MigrationPlan; // signed/planned rows past height + GRACE_BLOCKS: drop signedHex, fee, destIndex, destAddress; status planned; new height in (tip, endHeight'] where endHeight' = max(endHeight, tip + WAVE_BLOCKS)
  export function setStatus(plan: MigrationPlan, id: string, patch: Partial<MigrationRow>): MigrationPlan;
  export function totals(plan: MigrationPlan): { count: number; sats: number; fees: number; endHeight: number };
  export function migrationLabels(plan: MigrationPlan): Bip329Record[];                              // { type: "output", ref: `${txid}:0`, label: `migrated from ${coins.map(c => `${c.txid}:${c.vout}`).join(", ")}` } for sent/confirmed rows
  // store.ts
  export function loadMigration(sourceId: string): MigrationPlan | null;
  export function saveMigration(plan: MigrationPlan): void;
  export function endMigration(sourceId: string): void;
  ```
  The store keeps `{ [sourceId]: MigrationPlan }` as JSON under `ami-migration`; a value with `v !== 1` is ignored.

- [ ] **Step 1: Write the failing tests:**
  - `waveRows` with tip 1000 returns only planned rows with height <= 3016, sorted by height.
  - `assignWave` with `firstIndex` 5 gives the wave's rows indexes 5, 6, 7... in height order, `destAddress = changeAddress(dest, index)`, distinct non-integer fee rates, and sets `plan.nextIndex` to one past the last; rows outside the wave keep no index.
  - `dueRow` returns null at tip = height - 1, the row at tip = height and tip = height + 6, null at height + 7.
  - `markMissed` at tip = height + 7 returns the row as planned with no `signedHex`/`fee`/`destIndex` and a new height > tip; a `sent` row is never touched.
  - `migrationLabels` emits records only for sent and confirmed rows.
  - store: save, load returns an equal plan; a reloaded plan with `nextIndex` 8 makes the next `assignWave(..., firstIndex = max(fresh, plan.nextIndex))` start at 8 (Review Focus); `endMigration` removes it; malformed JSON loads as null.
- [ ] **Step 2: Run** the vitest command on the two files. Expected: FAIL.
- [ ] **Step 3: Implement `wave.ts`, `store.ts`, add the key to `SECURE_LOCAL_KEYS`.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(migrate): waves, statuses, labels and plan storage`.

### Task 4: Broadcaster hook

**Files:**
- Create: `src/hooks/useMigrationBroadcaster.ts`
- Test: `src/hooks/__tests__/useMigrationBroadcaster.test.ts`

**Interfaces:**
- Consumes: `dueRow`, `markMissed`, `setStatus` (Task 3); `broadcastTx(baseUrl, hex, txid)`; `fetchTipHeight` from `@/hooks/useWalletAnalysis`; `createApiClient(config, undefined, { fresh: true })` for `getAddressUtxos` and `getTxOutspends`.
- Produces:
  ```ts
  export const TICK_MS = 4 * 60_000; export const TICK_JITTER_MS = 2 * 60_000;
  export async function tick(plan: MigrationPlan, deps: { tip(): Promise<number | null>; utxos(address: string): Promise<{ txid: string; vout: number }[]>; txConfirmed(txid: string): Promise<boolean>; broadcast(hex: string, txid: string): Promise<BroadcastOutcome> }, random?: (n: number) => number): Promise<MigrationPlan>;
  export function useMigrationBroadcaster(plan: MigrationPlan | null, onChange: (p: MigrationPlan) => void): void;
  ```
  `tick`, in order: read tip (null: return unchanged); rows not yet sent whose source coin is no longer among its address's UTXOs become `dead` with `signedHex` dropped; `markMissed`; sent rows whose tx is confirmed become `confirmed`; then, only in `mode: "app"`, broadcast `dueRow` (at most one per tick): `sent` on `sent` or `already-confirmed`; `dead` on `rejected` with reason `inputs-missing-or-spent`; unchanged otherwise (retried next tick while inside the grace). The hook runs `tick` on a `TICK_MS + random jitter` timer while `plan` has rows not confirmed or dead, and calls `onChange` when the plan changed.

- [ ] **Step 1: Write the failing tests** against `tick` with fake deps: two signed rows both due (tip jumped): exactly one `broadcast` call; a row at height + 7: no broadcast, status planned with a new height; a signed row whose coin is gone: `dead`, `signedHex` undefined, no broadcast; `mode: "pool"`: no broadcast call at all; rejected `inputs-missing-or-spent`: `dead`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(migrate): in-app broadcaster with grace and missed rows`.

### Task 5: Migrate dialog (setup and plan table)

**Files:**
- Create: `src/components/wallet/migrate/MigrateDialog.tsx`
- Modify: `src/components/wallet/WalletBar.tsx` (prop `onMigrate?: () => void`, action `{ key: "migrate", label: t("wallet.migrate.open", { defaultValue: "Migrate" }), onClick: onMigrate, testId: "migrate-open" }`, after Send), `src/components/flows/WalletResults.tsx` (lazy-load the dialog; `onMigrate` set when `receiveKey` exists and `result.totalUtxos > 0`; coins from `addressInfos` utxos with `confirmed = utxo.status.confirmed`)
- Test: `src/components/wallet/migrate/__tests__/MigrateDialog.test.tsx` (jsdom)

**Interfaces:**
- Consumes: Tasks 1-4; `useNetwork()`; `createApiClient`; `isLocalApi(config.mempoolBaseUrl)`; `nativeProxy()`; `useFocusTrap`; dialog structure of `CreateTxDialog.tsx`.
- Produces: `export function MigrateDialog(p: { sourceKey: WalletKey; sourceQuery: string; coins: MigrationCoin[]; onClose: () => void }): JSX.Element`.

The dialog, top to bottom (layout per `docs/ui/design.md`):
1. Title "Migrate to another wallet", an "Experimental" pill, one paragraph intro that recommends a dry run on testnet4 or signet.
2. Setup (no plan yet): destination input (xpub or descriptor, or a pick from saved wallet bookmarks), errors from `destinationKey`; window presets 7 / 30 / 60 / 90 days; desktop with an Electrum backend only: checkbox "My Electrum server is a Broadcast Pool" (sets `mode: "pool"`); "Make plan" button.
3. Privacy gate (mode `app`, `!isLocalApi(...)`, no `nativeProxy()`): an amber note "The backend sees every broadcast and destination read of this plan. Your own node, Tor or a Broadcast Pool hides the batch." It does not block.
4. Destination check: first and last destination address of the current wave with their `/1/index`.
5. Totals row (`totals`) and the plan table: source coin(s), destination index and address (once assigned), amount, fee, height and estimated date (`(height - tip) * 10 min` from now), status; skipped coins below with their reason.
6. Footer: "Sign the next wave" (disabled with "Next wave from <date>" when `waveRows` is empty), "Download labels" (`downloadBip329(migrationLabels(plan), ...)`, shown once a row is sent, with the note "Keep migrated coins apart: spending them together links them again."), "End plan" (`confirmDialog`, then `endMigration`).
7. Storage note on the website: "This plan, with its signed transactions, is kept in this browser until it ends."

- [ ] **Step 1: Write the failing tests:** opening with a mainnet source and a tpub destination shows the network error; "Make plan" with 3 confirmed coins and 1 unconfirmed renders 3 rows and 1 skipped row with "not confirmed yet"; a saved plan in storage renders its table on open; the privacy gate shows with a public `mempoolBaseUrl` and hides with `http://127.0.0.1:3006/api`; "End plan" after confirm clears storage.
- [ ] **Step 2: Run** the vitest command on the file. Expected: FAIL.
- [ ] **Step 3: Implement the dialog and the two wiring edits.**
- [ ] **Step 4: Run** the dialog tests plus `src/components/wallet/__tests__` WalletBar tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(migrate): migrate dialog with plan table and privacy gate`.

### Task 6: Wave signing

**Files:**
- Create: `src/components/wallet/migrate/WaveSigning.tsx`
- Modify: `MigrateDialog.tsx` (renders it after "Sign the next wave")
- Test: `src/components/wallet/migrate/__tests__/WaveSigning.test.tsx`

**Interfaces:**
- Consumes: `useKeyOrigin`, `KeyOriginFields` (`sign/build.tsx`); `buildPsbt`, `freshCoins`, `matchSigned`, `parseAny`, `toBase64`; `SignStep` with `deviceLines` showing the row's destination `/1/index`; `nextUnusedChange` (Task 2); `assignWave` (Task 3); `saveBlob` from `@/lib/download`; `copyToClipboard`.
- Produces: `export function WaveSigning(p: { plan: MigrationPlan; sourceKey: WalletKey; sourceQuery: string; dest: WalletKey; tip: number; onPlan: (p: MigrationPlan) => void; onDone: () => void }): JSX.Element`.

Flow: key origin fields first; then "Build wave": `nextUnusedChange(fresh, dest, plan.nextIndex)`, `getRecommendedFees()` band, `assignWave`, then per row `freshCoins` + `buildPsbt({ key, coins, recipient: destAddress, amount: total - fee, change: null, fee, lockTime: height })` (a `StaleCoinsError` marks that row dead). A list of the wave's rows, each expandable to its `SignStep`; "Download all PSBTs" saves one `.psbt` per row named `migrate-<height>-<n>.psbt`; "Load signed files" (multiple file input) matches each file to the row whose draft has no `matchSigned` mismatch and keeps it (`status: "signed"`, `signedHex`, `txid`); a file matching no row is listed as rejected. In mode `pool` each newly signed row is sent right away with `broadcastTx` (status `sent`); every signed row has "Copy raw transaction".

- [ ] **Step 1: Write the failing tests** with a fixture key and two coins (sign with a test private key via `@scure/btc-signer` in the test): loading both signed files marks both rows `signed`; a file signed for row A whose output was changed is rejected and row A stays planned (Review Focus); in `pool` mode a fake `broadcastTx` is called once per signed row.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(migrate): wave signing, batch PSBT download and signed file matching`.

### Task 7: Locales, docs and checks

**Files:**
- Modify: `src/locales/{en,es,de,fr,pt,...}/translation.json` (every `wallet.migrate.*` key the components use, six languages), `docs/development-guide.md` (a "Migrate" paragraph under the wallet section).

- [ ] **Step 1:** Collect keys: `git grep -oh 'wallet\.migrate\.[A-Za-z.]*' src | sort -u`; add each to `en` with its defaultValue and translate to the other five (es Castilian tuteo, "billetera"; pt Brazilian).
- [ ] **Step 2:** Run the locale parity test (`src/lib/__tests__/i18n*.test.ts` or the project's locale test, found with `git grep -l "translation.json" src/**/__tests__`). Expected: PASS.
- [ ] **Step 3:** `grep -rn $'\u2014' src/components/wallet/migrate src/lib/wallet/migration src/locales` returns nothing; `NODE_OPTIONS=--max-old-space-size=2304 npx tsc --noEmit -p .` clean; `pnpm lint` clean; vitest on `src/lib/wallet/migration src/hooks/__tests__/useMigrationBroadcaster.test.ts src/components/wallet/migrate src/components/wallet/__tests__` passes.
- [ ] **Step 4: Commit** `feat(migrate): locales and docs`.
