# Connect a Wallet Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One guided "Connect a wallet" sheet, reachable from the landing page, the header, the native first screen and `/#connect` links, that walks from device choice to a synced wallet home, says who sees what before the first lookup, and closes the three storage leaks (raw xpub in the hash, clear snapshots, clear names beside a locked vault).

**Architecture:** Device knowledge is one data table (`src/lib/connect/devices.ts`); every step decision that can be pure is pure and unit tested (`src/lib/connect/*`: payload classification, reducer, confirm facts, connection grade, USB paths). One sheet component (`src/components/connect/ConnectWalletSheet.tsx`) renders the steps through the existing `SheetPanel`, is opened by the hash (`#connect`, `#connect=<id>`) and hands the payload to `useScanner`. Storage moves to vault v2 (one random data key, password and passkey wraps); snapshots, names, fingerprints and signer answers are sealed under that key while the lock is on.

**Tech Stack:** Next.js 16 static export, React 19, TypeScript strict, Tailwind CSS 4 tokens, motion/react, react-i18next, WebCrypto (AES-GCM, PBKDF2, HKDF), WebAuthn PRF, IndexedDB (fake-indexeddb in tests), Tauri 2 (`src/lib/hw`), Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-10-connect-wallet-design.md` (approved 2026-12-10, binding; patched in the same commit as this plan with the owner decisions: Spanish "billetera", response cache skipped while the lock is on, menu paths ship marked `verified: false`).

Worktree `/home/user/am-i-exposed/.claude/worktrees/connect-wallet`, branch `feat/connect-wallet`. Each phase ends shippable: merge (or keep committing) only after its last task's checks pass.

## Global Constraints

- Copy: never "we", "us", "our"; passive voice or "am-i.exposed"; never "proprietary"; no em dash (the U+2014 character, its unicode escape or its HTML entity) anywhere: code, comments, copy, locale JSON, docs, test names.
- Every user-facing string goes through `t("connect.<key>", { defaultValue })` (or `<Trans i18nKey>` for strings with `<mono>` markup) and lands in all six locales `public/locales/{en,es,de,fr,pl,pt}/common.json` in the same task (locale-parity test). Spanish: Castilian tuteo ("conecta", "escanea", "elige"), never voseo; the wallet word is "billetera", never "cartera" or "monedero"; the button is "Conectar billetera". Portuguese: Brazilian, "você".
- Brand names (Coldcard Q, Passport, ...) are not translated. Menu paths stay inside `<mono>...</mono>` in every locale.
- Severity colors carry meaning only (critical red, high orange, medium amber, low blue, good green); the worst connection grade is `high`, never `critical`. Orange `--bitcoin` is the single accent for the primary action.
- Semantic Tailwind tokens only (`bg-surface-float`, `border-hairline-strong`, `text-severity-high`, `shadow-(--shadow-pop)`, ...), no hex values. Amounts in satoshis with `.num`.
- `"use client"` on every component; animations with `motion/react` (150-250 ms, `prefers-reduced-motion` honored); every direct child of `AnimatePresence` keyed at the call site.
- 44 px touch targets; focus trapped in the sheet; Escape closes through `SheetPanel`'s `closeRef`.
- TypeScript strict, no `any`. No new dependency. No new third-party request, no telemetry, no analytics.
- Backends: mempool.space only on the web (own instance allowed); networks mainnet, testnet4, signet.
- Seeds and private keys are never asked for, accepted or stored; the sheet adds no field that could take one.
- Tests: targeted only. `nice pnpm -s vitest run <paths>`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <files>`. No task runs `pnpm build`, the full suite or e2e locally (memory on this machine is tight); e2e specs are written in the plan and run in CI.
- Git: the repo's configured identity only (Copexit); never `-c user.email` / `-c user.name`; no `Co-Authored-By`, no AI attribution line in any commit; `git add <files>` by name; never `git stash`; never push (ask the owner).

## Review Focus

1. **Closing the sheet opened over a result.** Opening "Connect a wallet" from the header while a tx or wallet result is shown, then closing it, must leave that result on screen, not reset to the landing page (a plain `setHash("")` on close fires the reset path in `useHashRouting`). Test in Task 6.
2. **Wrong things pasted in the import step.** A multisig descriptor (`wsh(sortedmulti(...))`) must get the multisig message, not "not a wallet export"; an `xprv`/`tprv` or a 12-word seed phrase must get "not a wallet export" and the textarea must be cleared, so the secret is not left on screen. Tests in Task 2 and Task 5.
3. **Two tabs and a stale data key.** Tab B unlocked on the old vault while tab A turns the lock on, migrates v1 to v2, or forgets it: tab B must count as locked and must not read or write any snapshot with its old key. Test in Task 19.
4. **An interrupted sealing pass.** The tab closes after the vault commit but before the clear copies are deleted or the snapshots sealed: the next run (enable or unlock) must finish the job with every record sealed exactly once and still openable, and nothing lost. Test in Task 20.
5. **First sync that fails or is partial.** A scan that errors must write nothing (no bookmark, no vault entry, no fingerprint, no signer answer); a partial scan (`wallet-scan-partial`) writes the bookmark without `snapshotKey` (no snapshot exists) and the sheet still closes into the results. Test in Task 23.

## File Structure

| File | Responsibility | Phase |
|---|---|---|
| `src/lib/connect/devices.ts` | DEVICES table, `deviceById` | 1 |
| `src/lib/connect/payload.ts` | `toWalletPayload(text)`: classify any import into wallet / multisig / transaction / invalid | 1 |
| `src/lib/connect/state.ts` | Sheet reducer (pure) | 1, grows to 5 |
| `src/lib/connect/confirm.ts` | `describeImport`: facts for the confirm card | 2 |
| `src/lib/connect/connection.ts` | `connectionGrade(ctx)` and the who-sees-what table | 3 |
| `src/lib/connect/usb.ts` | USB account path and descriptor building | 6 |
| `src/lib/crypto/passkey.ts` | WebAuthn PRF create / unlock helpers | 7 |
| `src/components/connect/ConnectWalletSheet.tsx` | SheetPanel shell, header row, step switch | 1 |
| `src/components/connect/DeviceGrid.tsx`, `ImportStep.tsx`, `ConfirmStep.tsx`, `ConnectionStep.tsx`, `RouteLine.tsx`, `StorageStep.tsx`, `SyncStep.tsx`, `UsbImport.tsx`, `WalletsMenu.tsx` | One step or entry point each | 1-6 |
| `src/components/wallet/WalletBar.tsx`, `SpendingWarning.tsx` | Wallet home bar, hosted spending warning | 5 |
| `src/lib/crypto/envelope.ts`, `src/lib/backup/wallet-vault.ts`, `src/hooks/walletVault.ts`, `src/lib/wallet/saved-wallets.ts` | Vault v2, sealed records | 4, 7 |

Component tests live in `src/components/connect/__tests__/` (first line `// @vitest-environment jsdom`, `react-i18next` mocked as in `src/components/__tests__/QrScanner.test.tsx`); pure tests in `src/lib/connect/__tests__/`.

---

## Phase 1: DEVICES table and the sheet with paste, file, QR

Ships: the sheet with steps 1-2 behind four entry points; a valid payload goes to the existing `handleSubmit` (xpub warning, scan, results as today). After this phase a tester checks the Coldcard Q and Mk4 menu paths on real firmware.

### Task 1: DEVICES table and its strings

**Files:**
- Create: `src/lib/connect/devices.ts`
- Modify: `public/locales/{en,es,de,fr,pl,pt}/common.json`, `src/lib/__tests__/locale-parity.test.ts`
- Test: `src/lib/connect/__tests__/devices.test.ts`

**Interfaces:**
- Consumes: `SIGNER_DEVICES`, `SignerDevice` from `src/lib/payjoin/signer.ts`.
- Produces:
  ```ts
  export type ImportVia = "qr-ur" | "qr-bbqr" | "file" | "usb" | "paste";
  export interface DeviceSpec {
    id: string; name: string; importVia: ImportVia[]; steps: string[];
    signer: SignerDevice | null; usbKind?: string; verified: boolean;
    /** i18n key: where the device shows the first receive address (phase 2), absent when unknown */
    addressHint?: string;
  }
  export const DEVICES: readonly DeviceSpec[];
  export function deviceById(id: string | null | undefined): DeviceSpec | null;
  ```

- [ ] **Step 1: Write the failing tests** in `devices.test.ts`:
  - `ids are unique and in the spec's grid order`: `DEVICES.map(d => d.id)` equals `["coldcard-q","coldcard-mk4","passport","keystone","jade","seedsigner","ledger","trezor","bitbox02","other","xpub"]`.
  - `every step and hint key exists in English`: read `public/locales/en/common.json`; every `steps[i]` and `addressHint` is a key; `steps.length` between 1 and 5 (the `xpub` tile has one line).
  - `every signer is a SignerDevice`: `d.signer === null || SIGNER_DEVICES.includes(d.signer)`; `xpub` has `signer: null`, `other` has `"software"`.
  - `USB only where the spec offers it`: devices with `"usb"` in `importVia` are exactly `coldcard-q, coldcard-mk4, ledger, trezor, bitbox02`, each with `usbKind` (`coldcard`, `coldcard`, `ledger`, `trezor`, `bitbox02`); `jade` has no `"usb"` and no `usbKind`.
  - `importVia order`: `coldcard-q` = `["qr-bbqr","file","usb"]`, `passport` = `["qr-ur","file"]`, `ledger` = `["usb","paste"]`, `other` = `["file","qr-ur","paste"]`, `xpub` = `["paste","qr-ur","file"]`.
  - `nothing is verified yet`: `DEVICES.every(d => d.verified === false)`.
  - `deviceById("nope")` is `null`; `deviceById("jade")?.name` is `"Jade"`.
  - In `locale-parity.test.ts` add: `es connect.* values never say cartera or monedero` (`/\b(cartera|monedero)/i` on every `connect.` key of es) and `en connect.* values never use we, us or our` (`/\b(we|us|our)\b/i`).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/connect/__tests__/devices.test.ts src/lib/__tests__/locale-parity.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `devices.ts` with the rows of the spec's DEVICES table (export steps per device, `verified: false` everywhere, a `// to verify on real firmware` comment on each row). Step keys `connect.device.<id>.step<N>`, hint keys `connect.device.<id>.addressHint` (Coldcard: `Address Explorer`; others only where the spec names one). Add the English strings with menu paths in `<mono>` tags, e.g. `"connect.device.coldcard-mk4.step2": "Go to <mono>Advanced/Tools > Export Wallet > Generic JSON</mono>."`, and translations in the five other locales (tags untouched).
- [ ] **Step 4: Run** the Step 2 command, then `nice pnpm -s type-check` and `nice pnpm -s exec eslint src/lib/connect src/lib/__tests__/locale-parity.test.ts`. Expected: PASS, no errors.
- [ ] **Step 5: Commit**
  ```bash
  git add src/lib/connect/devices.ts src/lib/connect/__tests__/devices.test.ts src/lib/__tests__/locale-parity.test.ts public/locales/*/common.json
  git commit -m "feat(connect): DEVICES table with export steps, marked for verification"
  ```

### Task 2: `toWalletPayload`

**Files:**
- Create: `src/lib/connect/payload.ts`
- Test: `src/lib/connect/__tests__/payload.test.ts`

**Interfaces:**
- Consumes: `walletJsonToPayload`, `MULTISIG` (`src/lib/input/wallet-json.ts`); `UrDecoder`, `isUrPart` (`src/lib/input/ur/index.ts`); `isXpubOrDescriptor`, `parseXpub`, `ParsedXpub` (`src/lib/bitcoin/descriptor.ts`); `detectInputType` (`src/lib/analysis/detect-input.ts`).
- Produces:
  ```ts
  export type WalletPayloadResult =
    | { kind: "wallet"; payload: string; parsed: ParsedXpub }
    | { kind: "multisig" } | { kind: "transaction" } | { kind: "invalid" };
  export function toWalletPayload(text: string): WalletPayloadResult;
  ```
  Order: wallet JSON, then a single-part UR string (`new UrDecoder().receive(text)`; a UR `multisig` error is `multisig`), then the trimmed text; `isXpubOrDescriptor` + `parseXpub` succeeds: `wallet`; a `multi(`/`sortedmulti(` descriptor: `multisig`; `detectInputType` says txid, psbt or rawtx: `transaction`; else `invalid`. File bytes arrive already converted by `readInputFile`; QR text by `QrAssembler`.

- [ ] **Step 1: Write the failing tests**, one `it` each, fixtures from `src/lib/input/__tests__/fixtures.ts` and `e2e/helpers/test-wallet.ts`-style keys built in the test:
  - zpub (BIP84 vector from `e2e/wallet-saved.spec.ts`) -> `wallet`, `parsed.scriptType === "p2wpkh"`, payload unchanged.
  - descriptor with origin `tr([fp/86h/0h/0h]xpub/<0;1>/*)` -> `wallet`, `parsed.fingerprint === fp`.
  - Coldcard JSON `coldcardJson()` -> `wallet`, payload starts with `wpkh([` and carries the lowercase xfp.
  - Sparrow-shaped JSON `coldcardJson({ desc: true })` -> `wallet`, payload equals its bip84 `desc`.
  - `ur:crypto-account` built as in `src/lib/input/ur/__tests__/ur.test.ts` -> `wallet`, payload `wpkh([fp/84h/0h/0h]...)`.
  - `coldcardJson({ withMultisig: true })` with every bipNN section deleted -> `multisig`.
  - `wsh(sortedmulti(2,xpubA/0/*,xpubB/0/*))` -> `multisig` (Review Focus 2).
  - a PSBT (base64 from `buildPsbt({ sign: false })`) and a 64-hex txid -> `transaction`.
  - an `xprv` (derive one from the test master), `"abandon ".repeat(11) + "about"`, `"hello"`, `""` -> `invalid` (Review Focus 2).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/connect/__tests__/payload.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `toWalletPayload` as specified in Interfaces.
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/lib/connect/payload.ts src/lib/connect/__tests__/payload.test.ts && git commit -m "feat(connect): classify wallet imports in one function"`

### Task 3: Sheet reducer (steps 1-2)

**Files:**
- Create: `src/lib/connect/state.ts`
- Test: `src/lib/connect/__tests__/state.test.ts`

**Interfaces:**
- Consumes: `ImportVia`, `deviceById` (Task 1); `WalletPayloadResult` (Task 2); `ParsedXpub`.
- Produces (later phases add fields and actions, never rename these):
  ```ts
  export type ConnectStep = 1 | 2 | 3 | 4 | 5 | 6;
  export type ConnectError = "multisig" | "transaction" | "invalid" | "file-too-large" | "file-unreadable";
  export interface ConnectState {
    step: ConnectStep; deviceId: string | null; method: ImportVia | null;
    payload: string | null; parsed: ParsedXpub | null;
    fingerprint: string | null; accountPath: string | null; network: "mainnet" | "testnet" | null;
    connectionAck: boolean; storage: null; error: ConnectError | null;
  }
  export type ConnectAction =
    | { type: "open"; deviceId: string | null }
    | { type: "device"; id: string }
    | { type: "method"; via: ImportVia }
    | { type: "imported"; result: WalletPayloadResult }
    | { type: "fileError"; error: "file-too-large" | "file-unreadable" }
    | { type: "back" };
  export const initialConnect: ConnectState;
  export function connectReducer(s: ConnectState, a: ConnectAction): ConnectState;
  ```
  `open` with a known id: step 2 at that device, `method` = its first `importVia`; unknown or null: step 1. `device`: step 2, first method, error cleared. `method` keeps step, clears error. `imported` wallet: `payload`, `parsed`, `network` set, step 3; other kinds: `error` set, step unchanged. `back` from 2: step 1 with `payload`, `parsed`, `error` cleared, `deviceId` kept (the grid highlights it).

- [ ] **Step 1: Write the failing tests:** one `it` per transition above, plus `back on step 1 is a no-op` and `a wallet import clears a previous error`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/connect/__tests__/state.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the reducer (`storage` stays `null` until Task 23).
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/lib/connect/state.ts src/lib/connect/__tests__/state.test.ts && git commit -m "feat(connect): sheet reducer for device and import steps"`

### Task 4: Split `QrScanner` into body and overlay; export the file reader

**Files:**
- Modify: `src/components/QrScanner.tsx`, `src/components/InputExtras.tsx:30` (export `useFileReader`)
- Test: `src/components/__tests__/QrScanner.test.tsx` (existing, stays green), new case in the same file

**Interfaces:**
- Produces:
  - `export function QrScanBody({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void })`: camera, decoder, assembler, "n of m parts" progress, screen-reader announcements, multisig message, the native scanner hand-off portal. No backdrop, no `role="dialog"`, no Escape handler, no focus trap.
  - `export function QrScanner(props)`: unchanged signature; the portal overlay shell (backdrop, title row, close button, Escape, `useFocusTrap`) around `QrScanBody`. `InputExtras` keeps using it.
  - `export function useFileReader(onPayload: (text: string) => void, onError: (m: string) => void): (file: File | undefined) => Promise<void>` (already exists, now exported).

- [ ] **Step 1: Write the failing test** `QrScanBody renders inline: no dialog role, no portal`: render `<div data-testid="host"><QrScanBody .../></div>`, assert `screen.queryByRole("dialog")` is null and the camera region is inside `host`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/__tests__/QrScanner.test.tsx src/components/__tests__/QrScanner.native.test.tsx`. Expected: new test FAIL, others PASS.
- [ ] **Step 3: Implement** the split by moving code, not rewriting it; state and effects stay in the body, the shell keeps only overlay concerns.
- [ ] **Step 4: Run** the Step 2 command plus `src/components/__tests__/InputExtras.test.tsx`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/QrScanner.tsx src/components/InputExtras.tsx`. Expected: all PASS.
- [ ] **Step 5: Commit** `git add src/components/QrScanner.tsx src/components/InputExtras.tsx src/components/__tests__/QrScanner.test.tsx && git commit -m "refactor(qr): scanner body usable inline, overlay as a thin shell"`

### Task 5: `ConnectWalletSheet` with steps 1 and 2

**Files:**
- Create: `src/components/connect/ConnectWalletSheet.tsx`, `src/components/connect/DeviceGrid.tsx`, `src/components/connect/ImportStep.tsx`
- Modify: locales
- Test: `src/components/connect/__tests__/ConnectWalletSheet.test.tsx`

**Interfaces:**
- Consumes: Tasks 1-4; `SheetPanel` (`closeRef`, `onDismiss`, `header`); `readInputFile`, `InputFileError`; `useFileDrop`, `useFileReader`; `QrScanBody`; `HW_AVAILABLE`; `IS_NATIVE` (inlined per module as in `src/lib/hw/index.ts`).
- Produces:
  ```ts
  export interface ConnectWalletSheetProps {
    /** From the hash: device to open at, or null for the grid */
    initialDevice: string | null;
    onClose: () => void;
    /** Phase 1: a valid single-sig payload; page.tsx passes handleSubmit */
    onPayload: (payload: string) => void;
  }
  export function ConnectWalletSheet(p: ConnectWalletSheetProps): JSX.Element;
  ```
  Layout per spec: max width 560 px desktop, full width and `max-h-[calc(100svh-24px)]` with inner scroll on phones; header row = "Step N of 7" eyebrow (`font-mono text-[11px] text-muted`), title, back arrow from step 2, close button. Step changes animate inside `AnimatePresence` keyed by step. Grid: 3 columns >= 640 px, 2 below; `other` and `xpub` span full width; methods line from `importVia` ("QR, file, USB"); footer line "Multisig is not supported yet." Step 2: numbered `ol` of the device's steps rendered with `<Trans i18nKey={key} components={{ mono: <code className="font-mono text-[13px]" /> }} />`, then a segmented control from `importVia`. Tabs: Scan QR (`QrScanBody` inline, `onResult` -> `toWalletPayload`); Load file (button + drop zone, `readInputFile`); Paste (textarea + Continue); USB on the web and in the Android app: "USB needs the desktop app." with a link to `APP_INSTALL_PATH` (added to `src/lib/install.ts` as `export const APP_INSTALL_PATH = "/install/"`) and the Paste tab selected; on the desktop app the USB tab is absent until Task 31. A `wallet` result calls `onPayload` then plays the close animation.
  Error copy (binding, English): multisig "Multisig wallets are not supported yet. Single-signature wallets only, for now."; transaction "This looks like a transaction. Scan it from the main field instead."; invalid "This is not a wallet export. Expected an xpub, a descriptor, or a wallet file."; file errors reuse the existing `input.*` file strings.

- [ ] **Step 1: Write the failing tests:**
  - `opens at the grid with eleven tiles and Step 1 of 7`.
  - `initialDevice "coldcard-mk4" opens at its export steps with the Load file tab selected` (tabs `Load file`, `USB` shown with the desktop-app line on the web).
  - `pasting a zpub calls onPayload once with it`.
  - `pasting a multisig descriptor shows the multisig message and stays on step 2`.
  - `pasting an xprv shows the invalid message and clears the textarea` (Review Focus 2).
  - `a file that is a Coldcard JSON calls onPayload with the descriptor` (fire `change` on the hidden input with a `File` from `JSON.stringify(coldcardJson().json)`).
  - `Escape closes through the sheet` (onClose called after the close animation; motion mocked to finish immediately as in existing SheetPanel users' tests).
  - `back from step 2 returns to the grid`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/ConnectWalletSheet.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the three components and add the `connect.*` strings (title "Connect a wallet", subtitle "Watch-only: keys stay on the device.", step eyebrow `"Step {{n}} of {{total}}"`, tab labels, errors) to all six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/connect src/lib/install.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/components/connect src/lib/install.ts public/locales/*/common.json && git commit -m "feat(connect): sheet with device grid, export steps, QR, file and paste"`

### Task 6: Hash deep links, page wiring, landing button, native card

**Files:**
- Modify: `src/hooks/useHashRouting.ts`, `src/hooks/useScanner.ts` (pass the callback through, return `connect` state), `src/app/page.tsx`, `src/components/home/Home.tsx`, `src/components/native/NativeHome.tsx`, locales
- Test: `src/hooks/__tests__/useHashRouting.test.ts`, `src/hooks/__tests__/useScanner.test.tsx`

**Interfaces:**
- Consumes: `ConnectWalletSheet` (Task 5); `setHash` (`src/lib/hash-nav.ts`).
- Produces:
  - `HashRoutingCallbacks.setConnect: (c: { deviceId: string | null; returnHash: string } | null) => void`. `#connect` -> `{ deviceId: null }`; `#connect=<id>` -> `{ deviceId: id }` (unknown ids resolve to the grid inside the reducer). `returnHash` = the hash before `#connect` (from the `hashchange` event's `oldURL`, `""` on a fresh load). `#connect` is not in `hasInitialHash` (no pending loader).
  - `useScanner()` returns `connect: { deviceId: string | null; returnHash: string } | null` and `closeConnect(): void`. `closeConnect` sets `skipNextHashChangeRef.current = true` when `returnHash` is not empty, then `setHash(returnHash, { replace: true })`, then clears `connect`. (Refinement of the spec's "closing clears the hash": clearing it would reset a result shown under the sheet.)
  - `openConnect(deviceId?: string)` helper in `src/lib/hash-nav.ts`: `setHash(deviceId ? "connect=" + deviceId : "connect")`.
  - Landing: an outline button under the hero's `AddressInput` in `Home.tsx` (`border-hairline-strong text-foreground`, lucide `Wallet`, never orange), label "Connect a wallet" (es "Conectar billetera").
  - Native: a card above the input in `NativeHome.tsx` while `bookmarks` has no `type === "wallet"` entry and `localStorage["ami-connect-card-dismissed"] !== "1"`: title "Connect a wallet", line "Watch a hardware wallet's balance and privacy from this device.", button, dismiss (X, 44 px) writing the flag.

- [ ] **Step 1: Write the failing tests:**
  - useHashRouting: `#connect opens the sheet at the grid`, `#connect=coldcard-q passes the device id`, `#connect does not show the pending-hash loader and does not reset a running wallet scan`.
  - useScanner: `closing the sheet opened over #tx=<txid> restores #tx=<txid> and does not re-analyze` (assert `analyze` called once in total, hash equals `#tx=...` after close) and `closing the sheet opened from a fresh load clears the hash` (Review Focus 1).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/hooks/__tests__/useHashRouting.test.ts src/hooks/__tests__/useScanner.test.tsx`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** the callbacks, render `{connect && <ConnectWalletSheet key="connect" initialDevice={connect.deviceId} onClose={closeConnect} onPayload={(p) => { closeConnect(); handleSubmit(p); }} />}` in `page.tsx` (the order matters: the hash is restored before `handleSubmit` writes its own), the landing button, the native card, and their strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/hooks/useHashRouting.ts src/hooks/useScanner.ts src/app/page.tsx src/components/home/Home.tsx src/components/native/NativeHome.tsx src/lib/hash-nav.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <the files above> public/locales/*/common.json && git commit -m "feat(connect): #connect deep links, landing button and native first-launch card"`

### Task 7: Header "Wallets" popover

**Files:**
- Create: `src/components/connect/WalletsMenu.tsx`
- Modify: `src/components/chrome/SiteHeader.tsx:137` (next to `PayjoinPill` / `ApiSettings`), `src/components/native/NativeShell.tsx:424` (next to `PayjoinPill`), `src/hooks/usePayjoinSessions.ts:439` (`payjoinHandoff.send(payload: string, opts?: PayjoinScanOpts)`), `src/hooks/useScanner.ts:221` (passes `h.opts` through as is), locales
- Test: `src/components/connect/__tests__/WalletsMenu.test.tsx`

**Interfaces:**
- Consumes: `useBookmarks`, `useWalletLock` (`src/hooks/walletVault.ts`), `payjoinHandoff`, `openConnect` (Task 6), `useRouter`/`usePathname`.
- Produces: `export function WalletsMenu(): JSX.Element`: 44 px icon button (lucide `Wallet`, `aria-label` "Wallets", `aria-expanded`), popover `bg-surface-float shadow-(--shadow-pop)` with one row per wallet bookmark (name or "Wallet", script type, network) and a last row "Connect a wallet". Picking a wallet: `payjoinHandoff.send(b.input)` and `router.push("/")` when not on `/` (the scanner's existing handoff runs `handleSubmit`, which resolves placeholders and asks for the password). "Connect a wallet": on `/` `openConnect()`, elsewhere `router.push("/#connect")`. Escape and an outside click close it. Phase 4 (Task 24) adds the locked state.

- [ ] **Step 1: Write the failing tests:** `lists clear wallet bookmarks with name, script type and network`; `picking one hands its input to the scanner` (spy on `payjoinHandoff.send`); `Connect a wallet sets #connect on the home page`; `Escape closes the popover and returns focus to the button`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/WalletsMenu.test.tsx src/hooks/__tests__/usePayjoinSessions.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** the menu, place it in both headers, make `opts` optional, add strings to six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/components/__tests__/PayjoinPill.test.tsx src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/connect src/components/chrome/SiteHeader.tsx src/components/native/NativeShell.tsx src/hooks/usePayjoinSessions.ts src/hooks/useScanner.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <the files above> public/locales/*/common.json && git commit -m "feat(connect): Wallets menu in the header and the app bar"`

### Task 8: Phase 1 e2e (runs in CI)

**Files:**
- Create: `e2e/connect-wallet.spec.ts`

**Interfaces:**
- Consumes: `mockMempoolApi`, `mockWalletAddresses`, `mockExtraTxs`, `loadTxFixture` (`e2e/helpers/mock-api.ts`); `MASTER`, `FP` (`e2e/helpers/test-wallet.ts`).

- [ ] **Step 1: Write the spec** (set `analysis-settings` `walletGapLimit: 2` and `xpub-privacy-ack` in `addInitScript` as `e2e/wallet-saved.spec.ts` does):
  - `connect from the landing: Coldcard Mk4, wallet file, results`: click "Connect a wallet", pick "Coldcard Mk4", `setInputFiles` with a Coldcard Generic JSON built from `MASTER` (`{ chain: "BTC", xfp: FP.toUpperCase(), bip84: { deriv: "m/84'/0'/0'", xpub: MASTER.derive("m/84'/0'/0'").publicExtendedKey } }`), expect `[data-testid="wallet-results"]`.
  - `deep link opens the right device`: `goto("/#connect=passport")`, expect the heading "Export from Passport" and the Scan QR tab selected; `goto("/#connect=nope")` shows the grid.
  - `header menu opens the sheet from another page`: on `/about/`, open "Wallets", click "Connect a wallet", expect the sheet on `/`.
- [ ] **Step 2: Type-check only:** `nice pnpm -s exec eslint e2e/connect-wallet.spec.ts` and `nice pnpm -s type-check`. Expected: no errors. (The spec runs in CI.)
- [ ] **Step 3: Commit** `git add e2e/connect-wallet.spec.ts && git commit -m "test(connect): e2e for the landing, deep links and header entry"`

---

## Phase 2: Confirm card, fingerprint, signer pre-answer

Ships: step 3 between import and the scan; the fingerprint and signer answer are remembered when the sheet hands off.

### Task 9: `describeImport`

**Files:**
- Create: `src/lib/connect/confirm.ts`
- Test: `src/lib/connect/__tests__/confirm.test.ts`

**Interfaces:**
- Consumes: `ParsedXpub`, `accountPathOf`, `deriveOneAddress`, `ScriptType`; `BitcoinNetwork`.
- Produces:
  ```ts
  export interface ConfirmInfo {
    scriptType: ScriptType;
    fingerprint: string | null;   // descriptor or wallet-JSON origin, 8 lowercase hex
    accountPath: string | null;   // accountPathOf(parsed); null when the key depth does not allow a guess
    pathGuessed: boolean;         // !parsed.origin
    keyNetwork: "mainnet" | "testnet";
    networkMismatch: boolean;     // (keyNetwork === "mainnet") !== (appNetwork === "mainnet")
    firstAddress: string;         // receive chain 0 index 0 (chain 1 for a change-only descriptor)
  }
  export function describeImport(parsed: ParsedXpub, appNetwork: BitcoinNetwork): ConfirmInfo;
  ```

- [ ] **Step 1: Write the failing tests:** descriptor with origin -> fingerprint and path read from it, `pathGuessed` false; bare zpub at depth 3 -> fingerprint null, path `m/84'/0'/0'`, guessed; bare xpub at depth 4 (an address-chain key) -> `accountPath` null (the field must ask, never offer `m/84'/0'/0'`); tpub on mainnet -> `networkMismatch` true, `firstAddress` starts with `tb1`; zpub on signet -> mismatch; `firstAddress` of the BIP84 vector zpub equals `bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/connect/__tests__/confirm.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/lib/connect/confirm.ts src/lib/connect/__tests__/confirm.test.ts && git commit -m "feat(connect): confirm-card facts from the parsed key"`

### Task 10: Confirm step UI and reducer actions

**Files:**
- Create: `src/components/connect/ConfirmStep.tsx`
- Modify: `src/lib/connect/state.ts`, `src/components/connect/ConnectWalletSheet.tsx`, locales
- Test: `src/lib/connect/__tests__/state.test.ts`, `src/components/connect/__tests__/ConfirmStep.test.tsx`

**Interfaces:**
- Consumes: `describeImport` (Task 9); `isFingerprint`, `parsePath` (`src/lib/wallet/psbt-builder.ts`); `signerSupport` (`src/lib/payjoin/signer.ts`); `useNetwork().setNetwork`; `deviceById`.
- Produces:
  - Actions `{ type: "confirm"; fingerprint: string | null; accountPath: string | null }` (step 3 -> 4) and `{ type: "back" }` from 3 -> 2 (payload cleared). `fingerprint: null` = skipped.
  - `ConfirmStep({ state, appNetwork, onConfirm, onBack })`. Rows per the spec's confirm table: wallet type ("Native SegWit (bc1q...)", "Taproot (bc1p...)", "Nested SegWit (3...)", "Legacy (1...)"), master fingerprint (read-only mono with copy when known; else an input validated with `isFingerprint`, helper "Needed to sign. Shown on the device as XFP or fingerprint.", text button "Skip: watch only. Create transaction will ask for it later."), derivation path (read-only when from an origin; editable when guessed or null, validated with `parsePath` and `length === parsed.hdKey.depth`), network (mismatch: "This key is for testnet. Switch to testnet4 or signet to watch it." or "This key is for mainnet. Switch to mainnet to watch it." with switch buttons calling `setNetwork`, no continue), first receive address (full, mono, copyable, "Does the device show the same address?" plus the device `addressHint` when present). Signer note by `signerSupport(spec.signer)`: `blocked` low note "{{device}} cannot sign a Payjoin. Normal payments work."; `unverified` faint "Payjoin signing on {{device}} is untested."; `ok` nothing. Buttons: primary "Yes, continue", text button "Different address: go back".
  - Phase 2 hand-off: in `ConnectWalletSheet`, `confirm` calls `onPayload(payload)` after the writes of Task 11 (steps 4-5 arrive in phases 3-4).

- [ ] **Step 1: Write the failing tests:** reducer `confirm` and `back from 3`; component: `descriptor shows fingerprint and path read-only`; `bare xpub shows the fingerprint field and Continue is disabled until 8 hex or Skip`; `Skip continues with fingerprint null`; `Trezor device shows the blocked note with the device name`; `testnet key on mainnet shows the switch and no Continue`; `depth-4 bare key shows an empty path field and Continue disabled`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/connect/__tests__/state.test.ts src/components/connect/__tests__/ConfirmStep.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** and add strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/components/connect/__tests__/ConnectWalletSheet.test.tsx src/lib/__tests__/locale-parity.test.ts` (update the sheet test: a wallet payload now lands on step 3), `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/connect src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(connect): confirm card with fingerprint, path, network and first address"`

### Task 11: Remember fingerprint and signer at hand-off; phase 2 e2e

**Files:**
- Modify: `src/components/connect/ConnectWalletSheet.tsx`, `e2e/connect-wallet.spec.ts`
- Test: `src/components/connect/__tests__/ConnectWalletSheet.test.tsx`

**Interfaces:**
- Consumes: `rememberFingerprint(query, fp)` (`src/components/wallet/sign/build.tsx`); `setSigner`, `walletId`, `walletKey` (`src/lib/wallet/psbt-builder.ts`).
- Produces: `commitConnectChoices(s: ConnectState, spec: DeviceSpec | null): void` (exported from `ConnectWalletSheet.tsx` for Task 23 to call at scan completion instead): bare xpub with a typed fingerprint -> `rememberFingerprint(payload, fp)`; `spec?.signer` -> `setSigner(walletId(walletKey(payload, parsed.scriptType)), spec.signer)`; descriptors carry their own fingerprint (nothing stored). In phase 2 it runs right before `onPayload`.

- [ ] **Step 1: Write the failing tests:** `a Trezor import stores the signer answer under the wallet id` (read `getSigner(walletId(...))` after confirm); `a typed fingerprint for a bare xpub is remembered` (`rememberedFingerprint(zpub)` returns it); `Skip stores nothing`. E2E (CI): `bare xpub + fingerprint, then Create transaction does not ask for it` (connect via the `xpub` tile, type `FP`, then open the Coin Selection Advisor plan's Create transaction and expect no `[data-testid="create-tx-fingerprint"]`).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/ConnectWalletSheet.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** `commitConnectChoices` and call it at hand-off.
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/connect e2e/connect-wallet.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> && git commit -m "feat(connect): remember fingerprint and signer from the confirm card"`

---

## Phase 3: Connection matrix

Ships: step 4 shows where the lookups go before the first lookup; the sheet's scan skips the xpub warning for that scan only.

### Task 12: `connectionGrade`

**Files:**
- Create: `src/lib/connect/connection.ts`
- Test: `src/lib/connect/__tests__/connection.test.ts`

**Interfaces:**
- Consumes: `backendClass`, `endpointHost` (`src/lib/api/backend-class.ts`); `Setup` (`src/lib/native-backend.ts`).
- Produces:
  ```ts
  export type ConnectionRow = "hosted-public" | "tor-public" | "hosted-own" | "self-hosted" | "app-public" | "app-tor" | "app-own";
  export type ConnectionCtx =
    | { app: true; setup: Setup }
    | { app: false; isUmbrel: boolean; customApiUrl: string | null; onionPage: boolean; tor: "checking" | boolean };
  export type ConnectionGrade =
    | { row: "checking"; severity: null }
    | { row: ConnectionRow; severity: "high" | "medium" | "good"; electrum: boolean };
  export function connectionGrade(ctx: ConnectionCtx): ConnectionGrade;
  /** Who-sees-what cells, rows: ip, addresses, code; each cell an i18n key suffix and whether it is a concern */
  export const WHO_SEES: Record<ConnectionRow, readonly [Cell, Cell, Cell]>;
  export interface Cell { value: "mempool" | "torHidden" | "yourNode" | "yourNodeOnly" | "yourServer" | "yourServerOnly" | "amiEveryVisit" | "amiOnionEveryVisit" | "installedApp"; concern: boolean }
  ```
  Web: `isUmbrel` -> `self-hosted`; else `backendClass(...) === "self-hosted"` -> `hosted-own`; else public: Tor when `onionPage`, `tor === true`, or the custom URL is mempool.space's onion (`backendClass` already classes it public) -> `tor-public`; `tor === "checking"` on a public backend -> `checking`; else `hosted-public`. App: `server !== "public"` -> `app-own` (`electrum: server === "electrum"`); `route === "direct"` -> `app-public`; else `app-tor`. Severities: high for `hosted-public`, `app-public`; medium for `tor-public`, `app-tor`; good for the rest. Cell values copy the spec's who-sees-what table; concern = a mempool value or an "am-i.exposed, every visit" value.

- [ ] **Step 1: Write the failing tests:** a table test over all 7 rows (row, severity, the three cells); mempool.space onion as custom URL -> `tor-public` medium; an own `.onion` custom URL -> `hosted-own` good; `tor: "checking"` with a public backend -> `checking` and never `high`; `tor: "checking"` with Umbrel -> `self-hosted` (no wait); app Electrum -> `electrum: true`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/connect/__tests__/connection.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/lib/connect/connection.ts src/lib/connect/__tests__/connection.test.ts && git commit -m "feat(connect): connection grade over the seven setups"`

### Task 13: Connection step UI and the shared `RouteLine`

**Files:**
- Create: `src/components/connect/RouteLine.tsx` (moved `RouteLine` and `Hop` from `src/components/native/BackendSetup.tsx:606`; moved, not exported, because importing BackendSetup runs `installNativeFetch()` at module load), `src/components/connect/ConnectionStep.tsx`
- Modify: `src/components/native/BackendSetup.tsx` (imports `RouteLine`), `src/lib/connect/state.ts`, `src/components/connect/ConnectWalletSheet.tsx`, locales
- Test: `src/components/connect/__tests__/ConnectionStep.test.tsx`, `src/lib/connect/__tests__/state.test.ts`

**Interfaces:**
- Consumes: `connectionGrade`, `WHO_SEES` (Task 12); `useNetwork()` (`isUmbrel`, `customApiUrl`, `torStatus`, `config`); `useSavedSetup`, `reopenBackendSetup` (BackendSetup.tsx, imported only inside an `IS_NATIVE` branch through `lazy`/dynamic import so the web bundle never loads it); `NetworkSettings` (`src/components/settings/NetworkSettings.tsx`); `APP_INSTALL_PATH`.
- Produces:
  - `ConnectionStep({ readOnly?: boolean; onContinue?: () => void })`: `RouteLine`, one chip ("Exposed" high, "Partly private" medium, "Private" good, or the neutral "Checking connection..." `text-muted` with sentence and table withheld and Continue disabled), one sentence, the 3-row table (concern cells in the chip's severity text color, hosted-own code cell in `text-severity-low`, others `text-muted`), buttons per the spec (high web: outline "Use my node" expanding `NetworkSettings` in place, "Get the app" link, text button "Continue anyway" `text-muted hover:underline`; high app: "Change server" + "Continue anyway"; medium: "Use my node"/"Change server" + text button "Continue"; good: orange primary "Continue"). `readOnly` (wallet bar, Task 26) hides Continue.
  - Binding sentences: hosted-public and app-public `"{{host}} sees this IP with every address of this wallet."` (host = `endpointHost(config.mempoolBaseUrl)`, "mempool.space" by default); tor-public "Tor hides the IP, not the lookups: mempool.space can still link these addresses as one wallet."; hosted-own "Lookups go only to your node." plus low note "The page itself still loads from am-i.exposed on every visit."; self-hosted "Lookups and the app stay on your node."; app-tor existing `native.setup.seesLookups`; app-own existing `native.setup.private`, Electrum footnote `native.setup.electrumGaps`.
  - Reducer: `{ type: "connectionOk" }` sets `connectionAck`, step 4 -> 5; `back` from 4 -> 3.
  - `torStatus` maps: `checking` -> `"checking"`, `tor` -> `true`, `clearnet`/`unknown` -> `false`; `onionPage` = `location.hostname.endsWith(".onion")`.

- [ ] **Step 1: Write the failing tests:** `hosted + mempool.space shows Exposed, the sentence and three buttons`; `Continue anyway is a text button with no severity-critical or severity-high classes`; `checking shows the neutral chip, no sentence, Continue disabled, and never the Exposed label`; `self-hosted shows Private and an orange Continue`; `Use my node expands NetworkSettings in place`; reducer `connectionOk`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/ConnectionStep.test.tsx src/lib/connect/__tests__/state.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**; move `RouteLine` without changing its markup (`data-testid="route-line"` stays); add strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/connect src/components/native/BackendSetup.tsx src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(connect): connection step with route, grade and who sees what"`

### Task 14: `startWalletScan`; acknowledged onboarding scans

**Files:**
- Modify: `src/hooks/useScanner.ts:140` (`startXpubScan` becomes a wrapper), `src/app/page.tsx`, `src/components/connect/ConnectWalletSheet.tsx` (`onPayload` replaced by `onStartScan`), `e2e/connect-wallet.spec.ts`
- Test: `src/hooks/__tests__/useScanner.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  startWalletScan(input: string, opts: { persist: boolean; acknowledged: boolean; source: "connect" | "paste" }): void
  ```
  Returned by `useScanner()`. Owns the hash write (today's `lockedPlaceholder(input) ?? input` until Task 22), skips `XpubPrivacyWarning` when `acknowledged || !isThirdPartyApi || isXpubPrivacyAcked()`, never sets the session-wide ack, passes `{ persist }` to `wallet.analyze` (accepted and ignored until Task 19). `startXpubScan(input)` = `startWalletScan(input, { persist: true, acknowledged: true, source: "paste" })` at its existing call sites (they run after the warning was handled). `handleSubmit` is unchanged for pastes. The sheet calls `onStartScan(payload, { persist: true, acknowledged: true, source: "connect" })` after step 4; page.tsx passes `startWalletScan` (closing the sheet first, as in Task 6).

- [ ] **Step 1: Write the failing tests:** `startWalletScan with acknowledged scans without the warning and leaves isXpubPrivacyAcked false`; `a later handleSubmit of another xpub on a third-party API still shows the warning`; `startWalletScan without acknowledged on a third-party API shows the warning`. E2E (CI): `onboarding scan shows no xpub warning; a later paste in the main field does` (no `xpub-privacy-ack` in this test's init script).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/hooks/__tests__/useScanner.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command plus `src/hooks/__tests__/useHashRouting.test.ts src/components/connect/__tests__/ConnectWalletSheet.test.tsx`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/hooks/useScanner.ts src/app/page.tsx src/components/connect e2e/connect-wallet.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> && git commit -m "feat(connect): startWalletScan, the connection step counts as the xpub acknowledgment"`

---

## Phase 4: Storage step, placeholder hash, encrypted snapshots

Ships: vault v2 with v1 migration, sealed records while the lock is on, no raw xpub in the hash, step 5 and a bare step 6 (the bookmark is written at scan completion, so the sheet stays open through the scan from this phase on; Task 27 adds the host line, slow note and Cancel).

### Task 15: Data-key primitives in the envelope

**Files:**
- Modify: `src/lib/crypto/envelope.ts`
- Test: `src/lib/crypto/__tests__/envelope.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface DataKey { key: CryptoKey; kid: string }        // non-extractable AES-GCM-256
  export interface DekSealed { format: "am-i-exposed-dek"; v: 1; kid: string; iv: string; gzip: boolean; ct: string }
  export const wrapAad = (kid: string, kind: "password" | "passkey") => `ami-vault-v2|${kid}|${kind}`;
  export function newDataKey(): Promise<{ raw: Uint8Array; key: CryptoKey }>;   // 32 random bytes; caller zero-fills raw
  export function derivePasswordKey(password: string, saltB64: string, iterations: number): Promise<CryptoKey>; // today's deriveKey
  export function wrapDataKey(raw: Uint8Array, kek: CryptoKey, aad: string): Promise<{ iv: string; wrapped: string }>; // 48-byte output
  export function unwrapDataKey(w: { iv: string; wrapped: string }, kek: CryptoKey, aad: string): Promise<CryptoKey>; // WrongPasswordError on a bad tag; raw zero-filled
  export function sealWithDek(text: string, dek: DataKey): Promise<DekSealed>;
  export function openWithDek(s: DekSealed, dek: DataKey): Promise<string>;   // WrongPasswordError on a bad tag or another kid
  export function isDekSealed(x: unknown): x is DekSealed;
  ```

- [ ] **Step 1: Write the failing tests:** wrap/unwrap round trip opens what `sealWithDek` sealed; `wrapped` decodes to 48 bytes; a wrap opened with another `kid` in the AAD fails; a wrap opened as `passkey` instead of `password` fails; wrong password KEK -> `WrongPasswordError`; the unwrapped key is not extractable (`exportKey` rejects); two seals of the same text use different IVs; `isDekSealed` rejects a v1 envelope.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/crypto/__tests__/envelope.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** with plain `subtle.encrypt`/`decrypt` (no `wrapKey`), gzip as `sealJsonWithKey` does.
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/lib/crypto`. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/lib/crypto && git commit -m "feat(crypto): data key, AAD-bound wraps and DEK sealing"`

### Task 16: Vault v2 format and v1 migration (pure)

**Files:**
- Modify: `src/lib/backup/wallet-vault.ts`
- Test: `src/lib/backup/__tests__/wallet-vault.test.ts` (create), fixture `src/lib/backup/__tests__/v1-vault.json` (a v1 vault sealed by today's code with password `"correct horse battery"`, generated once in the test file's comment-documented helper and committed)

**Interfaces:**
- Consumes: Task 15; `SignerDevice`.
- Produces:
  ```ts
  export interface PasswordWrap { kind: "password"; kdf: "PBKDF2-SHA256"; iterations: number; salt: string; iv: string; wrapped: string; legacy?: true }
  export interface PasskeyWrap { kind: "passkey"; credId: string; prfSalt: string; label: string; createdAt: number; iv: string; wrapped: string }
  export interface VaultV2 { format: "am-i-exposed-vault"; v: 2; kid: string; wraps: (PasswordWrap | PasskeyWrap)[]; body: { iv: string; gzip: boolean; ct: string } }
  export type StoredVault = SealedEnvelope | VaultV2;
  export interface VaultEntry { input: string; label?: string; fingerprint?: string; signer?: SignerDevice; scriptType?: string; network?: string }
  export type VaultEntries = Record<string, VaultEntry>;
  export function parseVault(raw: string): StoredVault | null;            // both versions
  export function newVault(password: string, entries: VaultEntries): Promise<{ vault: VaultV2; dek: DataKey }>;
  export function sealBody(vault: VaultV2, entries: VaultEntries, dek: DataKey): Promise<VaultV2>;   // same kid and wraps
  export function openBody(vault: VaultV2, dek: DataKey): Promise<VaultEntries>;                   // DamagedVaultError on bad shape
  /** Password unlock of either version; a v1 vault comes back migrated (not yet stored). */
  export function openVault(v: StoredVault, password: string): Promise<{ vault: VaultV2; dek: DataKey; entries: VaultEntries; migrated: boolean }>;
  ```
  Migration: the PBKDF2 key derived from the v1 salt is the password KEK (no second 600k run); the password wrap copies the v1 salt and iterations and has `legacy: true`; entries become `{ input }`; new DEK and `kid`. `toEntries` keeps only placeholder keys with a string `input`. `sealVault`, `newVaultKey`, `openVaultWithKey` are deleted (callers move in Task 17).

- [ ] **Step 1: Write the failing tests:** `newVault` then `openVault` returns the entries; wrong password -> `WrongPasswordError`; the v1 fixture opens, `migrated` true, wrap `legacy: true` with the fixture's salt and iterations, entries `{ input }`; the migrated vault reopens by the same password; `parseVault` accepts both and rejects `{ format: "am-i-exposed-vault", v: 3 }`; `sealBody` keeps `kid` and `wraps` byte-identical.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/backup/__tests__/wallet-vault.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s exec eslint src/lib/backup`. Expected: PASS. (`type-check` fails until Task 17 moves the callers; run it there.)
- [ ] **Step 5: Commit** `git add src/lib/backup && git commit -m "feat(vault): v2 format with one data key and a legacy password wrap"`

### Task 17: `walletVault` on v2; entries move to `.input`

**Files:**
- Modify: `src/hooks/walletVault.ts`, `src/hooks/useScanner.ts`, `src/hooks/useHashRouting.ts`, `src/components/flows/WalletResults.tsx`, `src/components/wallet/useCoinControl.ts`, `src/components/history/BookmarkList.tsx`, `src/components/wallet/payjoin/PayjoinDialog.tsx`, `src/components/wallet/payjoin/CheckStep.tsx`, `src/components/wallet/sign/build.tsx`, `src/hooks/backup.ts` (compile only; behavior in Task 21)
- Test: `src/hooks/__tests__/walletVault.test.ts`

**Interfaces:**
- Consumes: Task 16.
- Produces (in `walletVault.ts`):
  - `interface Unlocked { dek: DataKey; vault: VaultV2; entries: VaultEntries; raw: string }`; `commit(u, entries, list, base, keep?)` seals with `sealBody` and the same CAS checks as today.
  - `resolvePlaceholder(ph): string | null` and `resolveBookmarkInput(b)` still return the raw input string (`.input`).
  - `export function vaultEntry(ph: string): VaultEntry | null`.
  - `export function snapshotDek(): DataKey | null` (= `current()?.dek`).
  - `export async function updateVaultEntry(ph: string, patch: Omit<Partial<VaultEntry>, "input">): Promise<"ok" | "locked" | "failed">` (no-op "ok" when the entry does not exist).
  - `enableLock(password)` uses `newVault`; `unlock(password)` uses `openVault` and, when `migrated`, commits the v2 vault in the same CAS loop (a lost race re-reads the store and retries, up to today's three tries); `disableLock` reads `.input`.

- [ ] **Step 1: Write the failing tests** (extend the existing file; keep every existing case green): `a v1 vault in storage migrates on the first unlock and the stored vault is v2`; `two unlocks racing a migration end with one v2 vault and both tabs' bookmarks intact` (interleave with a second `vaultStore.set` between seal and check); `vaultEntry returns the entry while unlocked and null when locked`; `updateVaultEntry stores a label in the sealed body`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/hooks/__tests__/walletVault.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**; move every consumer listed in the spec's "VaultEntries changes shape" list to `.input` or the new helpers. `prepareWalletImport` opens a v2 file vault with `openBody(fileVault, u.dek)` (a v1 file or another lock: its locked wallets are skipped, as today, until Task 21).
- [ ] **Step 4: Run** `nice pnpm -s vitest run src/hooks/__tests__/walletVault.test.ts src/lib/backup src/hooks/__tests__/useScanner.test.tsx src/hooks/__tests__/useHashRouting.test.ts src/hooks/__tests__/backup.test.ts src/components/wallet/__tests__/PayjoinDialog.test.tsx src/components/wallet/__tests__/CoinControl.test.tsx`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <changed files>`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <changed files> && git commit -m "feat(vault): unlocked state holds the data key; v1 vaults migrate on unlock"`

### Task 18: Sealed snapshots and the `persist` option

**Files:**
- Modify: `src/lib/wallet/saved-wallets.ts`, `src/hooks/useWalletAnalysis.ts`
- Test: `src/lib/wallet/__tests__/saved-wallets.test.ts`, `src/hooks/__tests__/useWalletAnalysis.saved.test.ts`

**Interfaces:**
- Consumes: `sealWithDek`, `openWithDek`, `isDekSealed`, `DataKey` (Task 15); `isLockOn` (`src/lib/backup/wallet-vault.ts`); `snapshotDek` (Task 17, called in the hook only, so `src/lib` never imports `src/hooks`).
- Produces:
  - `loadSnapshot(key, xpub, dek?: DataKey | null)` and `saveSnapshot(key, xpub, backend, snap, epoch?, dek?: DataKey | null)`: on the web with the lock on and no `dek`, nothing is read or written (`null` / `false`); with a `dek`, the stored `json` is `JSON.stringify(await sealWithDek(json, dek))` (size and caps count the sealed string); a sealed record that does not open returns `null` (the wallet rescans). Native ignores `dek` (SQLCipher already). `meta` stays clear.
  - `export function sealClearSnapshots(dek: DataKey): Promise<number>`; `export function openSealedSnapshots(dek: DataKey): Promise<number>`; `export function forgetSealedSnapshots(): Promise<void>` (data and meta of every sealed record).
  - `wallet.analyze(input, scriptTypeOverride?, gapLimitOverride?, { fullRescan = false, persist = true } = {})`: `persist: false` skips every `saveSnapshot` call (first save, quick refresh, `setLabels`) and the response cache; with the lock on the scan's clients are built with `createApiClient(cfg, signal, { fresh: true })` (no cache read or write; owner decision); every `loadSnapshot`/`saveSnapshot` call passes `snapshotDek()`. `startWalletScan` (Task 14) now passes `persist` through.

- [ ] **Step 1: Write the failing tests:** saved-wallets: `a sealed record round trips with the DEK`, `the stored json holds no address of the snapshot` (search for its first address string), `lock on and no DEK: load returns null and save writes nothing`, `a record sealed under another kid loads as null`, `sealClearSnapshots then openSealedSnapshots restores the clear json`, `sealClearSnapshots twice seals each record once`, `forgetSealedSnapshots deletes sealed data and meta, keeps clear ones`. Hook: `persist false writes no snapshot and makes no cached request`; `lock on uses fresh clients` (spy on `createApiClient`'s third argument).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/wallet/__tests__/saved-wallets.test.ts src/hooks/__tests__/useWalletAnalysis.saved.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command plus `src/hooks/__tests__/useWalletAnalysis.test.ts src/hooks/__tests__/useScanner.test.tsx`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/lib/wallet/saved-wallets.ts src/hooks/useWalletAnalysis.ts src/hooks/useScanner.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> && git commit -m "feat(saved): snapshots sealed under the data key, session-only scans write nothing"`

### Task 19: Stale data key across tabs

**Files:**
- Test: `src/hooks/__tests__/walletVault.test.ts`, `src/hooks/__tests__/useWalletAnalysis.saved.test.ts`
- Modify: only if a test fails (`snapshotDek` must go through `current()`, which compares `raw`)

- [ ] **Step 1: Write the tests** (Review Focus 3): `after another tab rewrites the vault (lock on, migration, forget), snapshotDek() is null and isUnlocked() is false`; `a wallet scan in the stale tab neither reads nor writes a snapshot` (unlock, replace `ami-wallet-vault` in localStorage with another vault and dispatch `storage`, run `analyze`, assert no `saveSnapshot` write and no `loadSnapshot` read of the sealed record).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/hooks/__tests__/walletVault.test.ts src/hooks/__tests__/useWalletAnalysis.saved.test.ts`. Expected: PASS if Tasks 17-18 hold; otherwise fix in `walletVault.ts` and rerun.
- [ ] **Step 3: Commit** `git add <files> && git commit -m "test(vault): a stale tab never uses an old data key"`

### Task 20: `sealAllClearRecords` and the lock passes

**Files:**
- Modify: `src/lib/wallet/fingerprint-memory.ts`, `src/hooks/walletVault.ts`, `src/hooks/useBookmarks.ts:34` (`isValidWallet`: a locked entry may omit `scriptType`/`network`), `src/lib/payjoin/signer.ts`, `src/components/wallet/sign/build.tsx` (`rememberFingerprint`), `src/components/wallet/payjoin/PayjoinBanner.tsx:95`, `src/components/settings/WalletLockSettings.tsx` ("Also clear the response cache" checkbox on enable, calls `idbClear` from `src/lib/api/idb-cache.ts`), locales
- Test: `src/hooks/__tests__/walletVault.test.ts`, `src/lib/payjoin/__tests__/signer.test.ts` (create if absent)

**Interfaces:**
- Consumes: Tasks 15-18; `fingerprintStorageKey`, `keepInSessionIfLocked`, `forgetFingerprint` (`src/lib/wallet/fingerprint-memory.ts`); `walletId`, `walletKey`.
- Produces:
  - `signer.ts`: `setSigner(walletId, d)` writes module memory only while `isLockOn()` (as fingerprint-memory does), storage otherwise; `getSigner` reads memory first; `export function primeSigner(walletId: string, d: SignerDevice): void` (memory only).
  - `fingerprint-memory.ts`: `export function primeFingerprint(input: string, fingerprint: string): void` (session map only, whatever the lock state; `keepInSessionIfLocked` calls it).
  - `walletVault.ts`: `export async function sealAllClearRecords(): Promise<"ok" | "locked" | "failed">`, idempotent, in this order: (1) build entries: each locked bookmark's `label`, `scriptType`, `network` move onto its entry; each `ami-fingerprint-<id>` whose placeholder has an entry becomes `entry.fingerprint`; each `ami-signer-<walletId>` matching `walletId(walletKey(entry.input, entry.scriptType))` becomes `entry.signer`; (2) `commit` vault and stripped bookmarks (CAS); (3) delete the moved clear keys (unmatched fingerprint and signer keys move to session memory, then are deleted); (4) `sealClearSnapshots(dek)`. Runs at the end of `enableLock` and after a migrating `unlock`.
  - `unlock` primes memory from entries: `primeFingerprint(entry.input, entry.fingerprint)` and `primeSigner(...)`, so `rememberedFingerprint` and `getSigner` readers stay unchanged.
  - `disableLock(password)`: `openSealedSnapshots(dek)` first, then bookmarks regain `input`, `label`, `scriptType`, `network`, `fingerprint`; signers go back to `ami-signer-*`; then the vault is removed.
  - `forgetLockedWallets()`: also `forgetSealedSnapshots()`.
  - `rememberFingerprint(query, fp)` while the lock is on: session memory plus `updateVaultEntry(placeholderFor(query), { fingerprint })`; `export function rememberSigner(query: string, scriptType: ScriptType, d: SignerDevice): void` in build.tsx does the same for signers (PayjoinBanner calls it).

- [ ] **Step 1: Write the failing tests:** `enable seals names, fingerprints, signer answers and snapshots, and leaves none in clear` (scan localStorage and IndexedDB `data` for the label, the fingerprint, the signer value and the first address); `disable restores all of them in clear`; `forget deletes sealed snapshots and their meta`; `unlock primes rememberedFingerprint and getSigner from the vault`; `interrupted pass: commit succeeds, then the clear-key deletion throws; the next unlock finishes, every record sealed once and openable` (Review Focus 4; make `storage.removeItem` throw once); signer: `with the lock on setSigner writes nothing to storage`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/hooks/__tests__/walletVault.test.ts src/lib/payjoin/__tests__/signer.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**; add the checkbox string in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/hooks/__tests__/useBookmarks.test.ts src/lib/wallet/__tests__/saved-wallets.test.ts src/components/wallet/__tests__/PayjoinEntry.test.tsx src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <changed files>`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(vault): one sealing pass for names, fingerprints, signer answers and snapshots"`

### Task 21: Backups with v2 vaults and sealed records

**Files:**
- Modify: `src/hooks/backup.ts`, `src/hooks/walletVault.ts` (`prepareWalletImport`), `src/lib/wallet/saved-wallets.ts` (`importSavedWallets`, `isValidEntry` accepts sealed json), `src/components/settings/BackupImportDialog.tsx` (password field), locales
- Test: `src/hooks/__tests__/backup.test.ts`

**Interfaces:**
- Produces:
  - `BackupPayload.walletVault?: StoredVault` (`parseBackup` accepts both versions).
  - `restoreBackup(p, opts, backupPassword?: string)` and `prepareWalletImport(items, fileVault?, backupPassword?)`. Rules: lock off on this device: the file's vault is adopted as is and its sealed records stored as is; unlocked here: a file record (vault body or sealed snapshot) is opened with the device DEK first, else with the backup's key (v2: password wrap -> backup DEK; v1: `openVault` by password), then re-sealed under the device DEK; no password or a wrong one: the file's locked wallets and sealed snapshots are skipped and counted; locked here: only records of this very vault (raw equal) are taken. `kid` is never the test.
  - `RestoreResult.skippedLocked: number`; the dialog shows a password field when the file carries a vault the device cannot open, and the line "{{n}} locked wallets were skipped. They rescan when connected again." when skipped.

- [ ] **Step 1: Write the failing tests:** one per rule above, plus `a v1 backup restores into a v2 device by its password`, `a backup made after the password changed still restores its records` (backup made, then legacy wrap dropped by a password change helper in the test).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/hooks/__tests__/backup.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**; strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/components/__tests__/backup-dialogs.test.tsx src/hooks/__tests__/walletVault.test.ts src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <changed files>`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(backup): restore v2 vaults and sealed snapshots by decrypting, not by kid"`

### Task 22: Placeholder hash (Fix 1)

**Files:**
- Modify: `src/hooks/walletVault.ts`, `src/hooks/useScanner.ts`, `src/hooks/useHashRouting.ts:102-153`, `src/app/page.tsx`, locales
- Test: `src/hooks/__tests__/useScanner.test.tsx`, `src/hooks/__tests__/useHashRouting.test.ts`

**Interfaces:**
- Produces:
  - `walletVault.ts`: `export function rememberSessionWallet(input: string): string` (fills `sessionWallets: Map<placeholder, input>`, returns `placeholderFor(input)`); `resolvePlaceholder(ph)` looks up the unlocked vault entries, then the session map, then clear wallet bookmarks (`placeholderFor(b.input) === ph`). `lockedPlaceholder` is deleted.
  - `startWalletScan` always writes `#xpub=<rememberSessionWallet(input)>`; the return-to-scan path in `useHashRouting` writes `placeholderFor(running)`.
  - An incoming `#xpub=<raw>`: `rememberSessionWallet(raw)`, `skipNextHashChangeRef` set, `setHash("xpub=" + ph, { replace: true })`, then the existing flow (warning or scan).
  - An unresolvable placeholder: lock on and not unlocked -> `setPendingLocked` (password prompt as today); otherwise new callback `setSessionWalletGone(true)`; page.tsx shows a small notice "This wallet was opened only for that session. Connect it again to see it." with a "Connect a wallet" button (`openConnect()`).

- [ ] **Step 1: Write the failing tests:** `no setHash call ever contains the xpub` (spy on `setHash` across: a paste scan, a bookmark open, a raw `#xpub=` link, a return to a running scan; assert every argument matches `/^(xpub=wallet-locked:[0-9a-f]{16}|connect.*|tx=.*|addr=.*|)$/` and never includes the key); `a raw #xpub= link is replaced in place and the scan runs`; `an unknown placeholder with no vault shows the session notice, not the password prompt`; `an unknown placeholder with a locked vault asks for the password`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/hooks/__tests__/useScanner.test.tsx src/hooks/__tests__/useHashRouting.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**; notice strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/hooks/__tests__/walletVault.test.ts src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <changed files>`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "fix(privacy): wallet scans put a placeholder in the URL hash, never the key"`

### Task 23: Storage step, bare sync step, writes at scan completion

**Files:**
- Create: `src/components/connect/StorageStep.tsx`, `src/components/connect/SyncStep.tsx`
- Modify: `src/lib/connect/state.ts`, `src/components/connect/ConnectWalletSheet.tsx`, `src/components/flows/WalletLoading.tsx` (export `WalletPhaseList({ phase, progress, traceProgress })`, used by both), `src/components/native/SupportCard.tsx` (add `export const OPEN_SETTINGS_EVENT = "ami:open-settings"`), `src/components/native/NativeShell.tsx` (listens and opens settings), `src/app/page.tsx` (passes `wallet` to the sheet), locales
- Test: `src/components/connect/__tests__/StorageStep.test.tsx`, `src/components/connect/__tests__/ConnectWalletSheet.test.tsx`, `src/lib/connect/__tests__/state.test.ts`

**Interfaces:**
- Consumes: `enableLock`, `unlock`, `useWalletLock`, `saveWalletBookmark` (Task 17/20); `MIN_PASSWORD_LENGTH` (`src/components/settings/BackupExportDialog.tsx`); `getAnalysisSettings().enableCache`; `appLockStore` (`src/components/native/AppLock.tsx`); `commitConnectChoices` (Task 11); `startWalletScan` (Task 14).
- Produces:
  - `StorageChoice = { kind: "remember"; encrypt: boolean; name: string } | { kind: "session"; name: string }`; `ConnectState.storage: StorageChoice | null`; action `{ type: "storage"; choice: StorageChoice }` (step 5 -> 6). Step 4 is skipped only when it has nothing to ask (never on the web; never in phase 4), step 5 is always shown.
  - `StorageStep` web: name field (optional, 40 chars, placeholder "My Coldcard"), radio cards "Remember on this device" (preselected) with checkbox "Encrypt with a password" (checked) and "Only this session". Lock off + encrypt: password + repeat (min 8); "Save and sync" runs `enableLock(pw)` before the scan. Lock on and unlocked: "Saved under your wallet lock." Lock on and locked: password field, `unlock` at this step. Unchecked (lock off only): "Anyone using this browser profile can open this wallet and see its addresses and balance." The always-visible copy under the encrypted option, the session line, the Safari note (WebKit UA without `Chrome|CriOS|FxiOS|EdgiOS` and not `matchMedia("(display-mode: standalone)")`/`navigator.standalone`) and the Persist-cache line are the spec's binding strings. Native: "Remember in this app" with "App lock: on" (good) or "App lock: off. Anyone who can open this app sees this wallet." and "Turn on app lock" (dispatches `OPEN_SETTINGS_EVENT`), plus "Only this session".
  - `SyncStep({ wallet })`: `WalletPhaseList` only (host line, slow note and Cancel come in Task 27).
  - Completion (in the sheet, watching `wallet.phase`): `complete` -> if `storage.kind === "remember"`: `saveWalletBookmark({ input: payload, type: "wallet", grade, score, label: name || undefined, scriptType, network, snapshotKey: wallet.snapshotKey ?? undefined })`, then `commitConnectChoices` (which now runs here, not at hand-off); `session`: `primeSigner` and `primeFingerprint` (Task 20), memory only, nothing written; then the sheet closes. `error` -> nothing written, the sheet closes (the page shows the error). A partial scan writes the bookmark without `snapshotKey` (none saved).

- [ ] **Step 1: Write the failing tests:** StorageStep: `lock off: encrypt checked, two password fields, Save disabled under 8 characters or on mismatch`; `unchecking shows the clear warning`; `lock on and locked: one password field, no clear option`; `Safari UA shows the 7-day note`; `enableCache off shows the Persist cache line`. Sheet: `Save and sync turns the lock on before the scan starts and writes the bookmark only at completion`; `session only writes nothing at completion` (no bookmark, no `ami-signer-*`, no `ami-fingerprint-*`); `an error writes nothing and closes; a partial scan writes the bookmark without snapshotKey` (Review Focus 5).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/StorageStep.test.tsx src/components/connect/__tests__/ConnectWalletSheet.test.tsx src/lib/connect/__tests__/state.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**; strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/connect src/components/flows/WalletLoading.tsx src/components/native src/app/page.tsx src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(connect): storage step, encrypted by default, written when the first scan completes"`

### Task 24: Locked wallets in the menu, the list and Payjoin names

**Files:**
- Modify: `src/hooks/walletVault.ts`, `src/components/connect/WalletsMenu.tsx`, `src/components/history/BookmarkList.tsx`, `src/components/wallet/payjoin/CheckStep.tsx:296` (`savedWalletName`), `src/components/wallet/payjoin/PayjoinDialog.tsx`, locales
- Test: `src/components/connect/__tests__/WalletsMenu.test.tsx`, `src/components/wallet/__tests__/PayjoinDialog.test.tsx`

**Interfaces:**
- Produces: `export function walletDisplay(b: Bookmark): { name: string | null; scriptType: string | null; network: string | null }` (vault entry fields for a locked bookmark while unlocked, the bookmark's own fields otherwise, all null for a locked bookmark while locked). WalletsMenu with the lock on and locked: one row "{{count}} locked wallets" with "Unlock" (opens `UnlockWalletsPrompt` in the popover), no names, script types or networks. `savedWalletName` takes the name from `walletDisplay`.

- [ ] **Step 1: Write the failing tests:** `locked: one row with the count and Unlock, no names in the DOM`; `after unlock: per-wallet rows with names from the vault`; `Payjoin check names a locked wallet from its vault entry`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/WalletsMenu.test.tsx src/components/wallet/__tests__/PayjoinDialog.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**; strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <changed files>`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(vault): locked wallets show no names until unlocked"`

### Task 25: Phase 4 e2e (runs in CI)

**Files:**
- Modify: `e2e/connect-wallet.spec.ts`

- [ ] **Step 1: Write the cases:** `a session-only wallet is gone after a reload and the notice offers Connect a wallet`; `after a locked save, IndexedDB holds no address string` (connect with "Encrypt with a password", wait for results, read every `aie-wallets` `data` record and every `aie-cache` entry with `page.evaluate`, assert none contains the fixture's first address); `the URL never holds the xpub` (check `page.url()` after each step and after a reload).
- [ ] **Step 2:** `nice pnpm -s exec eslint e2e/connect-wallet.spec.ts`, `nice pnpm -s type-check`. Expected: no errors.
- [ ] **Step 3: Commit** `git add e2e/connect-wallet.spec.ts && git commit -m "test(connect): e2e for session-only, sealed storage and a clean URL"`

---

## Phase 5: Wallet bar and spending warning

Ships: the wallet home bar for every wallet scan, step 6 with host line and Cancel, the hosted spending warning.

### Task 26: Wallet bar

**Files:**
- Create: `src/components/wallet/WalletBar.tsx`
- Modify: `src/components/flows/WalletResults.tsx:135-150` (bar replaces the top row's `SavedScanBar` + `WalletBookmarkButton` placement; `NewScanLink` stays in the row above), `src/components/flows/WalletWorkspace.tsx` (new prop `open?: { panel: "advisor" | "labels"; seq: number }` that opens the panel and scrolls to it), locales
- Test: `src/components/wallet/__tests__/WalletBar.test.tsx`, `src/components/flows/__tests__/WalletWorkspace.test.tsx`

**Interfaces:**
- Consumes: `walletDisplay` (Task 24); `GRADE_COLORS`; `connectionGrade` (Task 12) and `ConnectionStep readOnly` (Task 13) in a `SheetPanel`; `SavedScanBar`; `WalletBookmarkButton`; `fmtN`.
- Produces: `WalletBar({ name, scriptType, balance, grade, saved, saveError, onFullRescan, onForget, bookmark, onSend, onCoins, onLabels })`: `sticky top-[var(--header-h)] z-10 bg-surface-1/90 backdrop-blur border-b border-hairline`; name (bookmark label, else "Wallet" + script type) with a lock glyph for a locked bookmark; balance `.num` "{{n}} sats"; grade chip scrolling to `#wallet-verdict` (add the id); backend chip (host + severity dot) opening the read-only connection sheet; sync area (`SavedScanBar`, `WalletBookmarkButton`); actions Send (opens the advisor, hint "Paste a payment link; BIP77 links pay by Payjoin"), Coins (`onAddressesOpenChange(true)` and scroll), Labels. No Receive. At 390 px it wraps into the spec's three rows, no horizontal scroll. The action list is a plain array.

- [ ] **Step 1: Write the failing tests:** `renders for a pasted wallet with Wallet + script type, balance and grade`; `renders a bookmark name for a connected wallet`; `Send opens the Coin Selection Advisor panel` (WalletWorkspace `open` prop test); `Labels opens the labels panel`; `the backend chip opens the read-only connection view without Continue`; `no Receive button`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/wallet/__tests__/WalletBar.test.tsx src/components/flows/__tests__/WalletWorkspace.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**; strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/components/flows/__tests__/WalletResultsNetwork.test.tsx src/components/wallet/__tests__/WalletBookmark.test.tsx src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <changed files>`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(wallet): sticky wallet bar with balance, grade, backend, sync and actions"`

### Task 27: Step 6 host line, slow note and Cancel

**Files:**
- Modify: `src/components/connect/SyncStep.tsx`, `src/lib/connect/state.ts`, `src/components/connect/ConnectWalletSheet.tsx`, locales
- Test: `src/components/connect/__tests__/SyncStep.test.tsx`, `src/components/connect/__tests__/ConnectWalletSheet.test.tsx`

**Interfaces:**
- Produces: header line "Looking up {{count}} addresses on {{host}}" (host = `endpointHost(config.mempoolBaseUrl)` in mono for an own node; "your node" when self-hosted); `wallet.hostedSlowNote` on public APIs; "Cancel" -> `wallet.reset()`, `setHash("connect=" + deviceId, { replace: true })` with the skip flag, reducer `{ type: "cancelSync" }` (6 -> 5). Nothing about the wallet is written; a vault created at step 5 stays.

- [ ] **Step 1: Write the failing tests:** `shows the host for mempool.space and "your node" on Umbrel`; `shows the slow note on a public API only`; `Cancel during sync returns to step 5 and writes no bookmark, vault entry or snapshot`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/SyncStep.test.tsx src/components/connect/__tests__/ConnectWalletSheet.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**; strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/connect src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(connect): first sync names its host and can be cancelled"`

### Task 28: Spending warning on the hosted website

**Files:**
- Create: `src/components/wallet/SpendingWarning.tsx`
- Modify: `src/components/wallet/CreateTxDialog.tsx:154` (top of the review step), `src/components/wallet/payjoin/PayjoinDialog.tsx:558` (top of `pj-review`), locales
- Test: `src/components/wallet/__tests__/SpendingWarning.test.tsx`

**Interfaces:**
- Produces: `SpendingWarning({ network }: { network: BitcoinNetwork })`, rendered only when `!IS_NATIVE && !isUmbrel`. testnet4/signet: faint low line with an info icon "Practice network. For real funds, the desktop or Android app, or a copy on your own node, is safer for spending." Mainnet: medium panel (`border-severity-medium/40`, amber icon) with the spec's binding paragraph and links "Get the app" (`APP_INSTALL_PATH`) and "Self-host" (`/install/#node`). No checkbox, no modal, never blocks.

- [ ] **Step 1: Write the failing tests:** `absent when IS_NATIVE` (module mocked with `NEXT_PUBLIC_DESKTOP=1`); `absent when isUmbrel`; `low line on signet`; `medium panel with both links on mainnet`; `the review step still enables its primary button with the warning shown` (CreateTxDialog test).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/wallet/__tests__/SpendingWarning.test.tsx src/components/wallet/__tests__/CreateTxDialog.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**; strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/components/wallet/__tests__/PayjoinDialog.test.tsx src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <changed files>`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(wallet): proportionate spending warning on the hosted website"`

### Task 29: Phase 5 e2e and docs

**Files:**
- Modify: `e2e/connect-wallet.spec.ts`, `docs/wallet-roadmap.md` ("Already in place": Connect a wallet, vault v2), `docs/development-guide.md` (connect sheet, vault v2 and sealed records in the storage section)

- [ ] **Step 1: Write the cases** at a 390 px viewport: `the sheet closes into the wallet bar after sync` (expect the bar's balance); `no horizontal scroll with the bar` (`document.documentElement.scrollWidth <= innerWidth`, the existing layout check pattern); `Cancel during sync writes nothing` (delay the address route, cancel, assert `localStorage.bookmarks` has no wallet).
- [ ] **Step 2:** `nice pnpm -s exec eslint e2e/connect-wallet.spec.ts`, `nice pnpm -s type-check`. Expected: no errors. Check the docs for em dashes: `grep -nP "\x{2014}" docs/wallet-roadmap.md docs/development-guide.md` prints nothing.
- [ ] **Step 3: Commit** `git add e2e/connect-wallet.spec.ts docs/wallet-roadmap.md docs/development-guide.md && git commit -m "test(connect): e2e for the wallet bar at 390 px; docs"`

---

## Phase 6: USB import (desktop app)

Ships: the USB tab in the desktop app for Coldcard, Ledger, Trezor, BitBox02 (and any kind `hwList` returns).

### Task 30: USB path and descriptor building

**Files:**
- Create: `src/lib/connect/usb.ts`
- Test: `src/lib/connect/__tests__/usb.test.ts`

**Interfaces:**
- Consumes: `descriptorChecksum` (`src/lib/bitcoin/descriptor.ts`); `ScriptType`; `BitcoinNetwork`.
- Produces:
  ```ts
  export function usbAccountPath(scriptType: ScriptType, network: BitcoinNetwork, account: number): string; // m/84'/c'/a', c = 0 mainnet, 1 testnet4 and signet
  export function usbDescriptor(fingerprint: string, path: string, xpub: string, scriptType: ScriptType): string;
  // wpkh([fp/84h/0h/0h]xpub/<0;1>/*), tr(...), sh(wpkh(...)), pkh(...), each with #checksum
  ```

- [ ] **Step 1: Write the failing tests:** paths for the four script types on mainnet and signet, account 3; descriptors for the four types parse with `parseXpub` and carry `fingerprint` and `origin`; checksum present and valid; a negative or non-integer account throws.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/connect/__tests__/usb.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/lib/connect`. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/lib/connect/usb.ts src/lib/connect/__tests__/usb.test.ts && git commit -m "feat(connect): USB account paths and descriptors"`

### Task 31: USB tab

**Files:**
- Create: `src/components/connect/UsbImport.tsx`, `e2e/native/connect-usb.spec.ts`
- Modify: `src/components/connect/ImportStep.tsx` (USB tab when `HW_AVAILABLE`), locales
- Test: `src/components/connect/__tests__/UsbImport.test.tsx`

**Interfaces:**
- Consumes: `hwList`, `hwFingerprint`, `hwXpub`, `onPairingCode`, `HwError`, `HwCode` (`src/lib/hw/index.ts`); Task 30; `useNetwork().network`; the existing udev rules link used by `src/components/wallet/sign/UsbPanel.tsx`; SignStep USB error strings.
- Produces: `UsbImport({ onPayload }: { onPayload: (descriptor: string) => void })`: `hwList()`; none -> "No device found. Connect it and unlock it." (+ udev link on Linux); several -> a pick list; script type select (default Native SegWit; Taproot, Nested SegWit, Legacy) and account (default 0) under "Advanced"; for a BitBox02 subscribe to `onPairingCode` before reading and show the code large in mono with "Check that the BitBox02 shows the same code."; `hwFingerprint` then `hwXpub`; `onPayload(usbDescriptor(...))` (the confirm card shows fingerprint and path read-only). Errors: `locked` "Unlock the device and try again.", `wrong-network` "Open the Bitcoin app for this network on the device.", `busy`, `rejected`, `not-found`, `transport` reuse the SignStep strings.

- [ ] **Step 1: Write the failing tests** (mock `@/lib/hw`): `one Coldcard: reads fingerprint and xpub at m/84'/0'/0' and hands a wpkh descriptor`; `no device shows the connect line`; `two devices show a pick list`; `BitBox02 shows the pairing code before the xpub resolves`; `locked maps to the unlock line`; `account 1 and Taproot read m/86'/0'/1'`. E2E (CI) `e2e/native/connect-usb.spec.ts` with `mockTauri`'s `hw` option: Coldcard import to results; BitBox02 pairing event shown.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/UsbImport.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**; strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/components/connect/__tests__/ConnectWalletSheet.test.tsx src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/components/connect e2e/native/connect-usb.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(connect): USB import in the desktop app"`. A real-device check by the tester follows (Coldcard first).

---

## Phase 7: Passkey unlock

Ships: an optional passkey wrap on the web; the password always works.

### Task 32: PRF helpers

**Files:**
- Create: `src/lib/crypto/passkey.ts`
- Test: `src/lib/crypto/__tests__/passkey.test.ts`

**Interfaces:**
- Consumes: Task 15 (`wrapDataKey`, `unwrapDataKey`, `wrapAad`).
- Produces:
  ```ts
  export class PasskeyError extends Error { constructor(readonly code: "cancelled" | "no-prf" | "bad-tag" | "unavailable") }
  export function passkeyPossible(): Promise<boolean>; // secure context, PublicKeyCredential, getClientCapabilities()["extension:prf"] !== false
  export function createPasskeyWrap(raw: Uint8Array, kid: string, label: string): Promise<PasskeyWrap>; // create, PRF at create or one get(), HKDF, wrap; no-prf: signalUnknownCredential when present, throws PasskeyError("no-prf")
  export function unwrapWithPasskey(wraps: PasskeyWrap[], kid: string): Promise<CryptoKey>; // one get() with allowCredentials + prf.evalByCredential; picks the wrap by returned credential id
  ```
  Parameters exactly as the spec's "Passkey unlock" section (rp name, user, ES256/RS256, `userVerification: "required"`, `residentKey: "preferred"`, 32-byte `prfSalt`, HKDF info `"ami-vault-v2|passkey|" + credId`).

- [ ] **Step 1: Write the failing tests** with a mocked `navigator.credentials` (a fake PRF = HMAC-SHA256 of the salt under a per-credential key): `PRF at create`; `PRF only at get: one extra get`; `PRF unsupported leaves no wrap and signals the credential`; `unlock picks the wrap by credential id among two`; `cancelled -> PasskeyError("cancelled")`; `passkeyPossible false on http:` (non-secure context).
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/lib/crypto/__tests__/passkey.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/lib/crypto`. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/lib/crypto && git commit -m "feat(crypto): WebAuthn PRF passkey wraps"`

### Task 33: Passkey wraps in the vault

**Files:**
- Modify: `src/hooks/walletVault.ts`, `src/lib/backup/wallet-vault.ts`
- Test: `src/hooks/__tests__/walletVault.test.ts`

**Interfaces:**
- Produces: `export function unwrapPasswordWrap(v: VaultV2, password: string): Promise<{ raw: Uint8Array }>` (raw DEK for rewrapping; caller zero-fills); in walletVault: `addPasskey(password: string, label: string): Promise<"ok" | "no-prf" | "locked" | "failed">`, `removePasskey(credId: string): Promise<"ok" | "failed">`, `unlockWithPasskey(): Promise<void>` (falls back by throwing `PasskeyError`), `passkeys(): { credId: string; label: string; createdAt: number }[]`. Adding or removing keeps the `legacy` password wrap; all writes through the same CAS `commit` with the body untouched.

- [ ] **Step 1: Write the failing tests:** `add then unlock by passkey opens the same entries`; `remove deletes the wrap; the password still unlocks`; `adding keeps the legacy wrap`; `a wrong password refuses to add`; `the body ciphertext is unchanged by add and remove`.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/hooks/__tests__/walletVault.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command plus `src/lib/backup`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint src/hooks/walletVault.ts src/lib/backup`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> && git commit -m "feat(vault): add, remove and unlock with passkeys"`

### Task 34: Passkey UI

**Files:**
- Modify: `src/components/connect/StorageStep.tsx` ("Also unlock with a passkey" checkbox when `passkeyPossible()`), `src/components/history/UnlockWalletsPrompt.tsx` ("Unlock with passkey" when the vault has passkey wraps; failure -> "Passkey unlock did not work. Use the password."), `src/components/settings/WalletLockSettings.tsx` (passkey list by label and date, "Add a passkey" asking for the password, remove; the spec's protection sentence), locales
- Create: `e2e/connect-passkey.spec.ts`
- Test: `src/components/connect/__tests__/StorageStep.test.tsx`, `src/components/__tests__/backup-dialogs.test.tsx` (or a new `src/components/settings/__tests__/WalletLockSettings.test.tsx`)

- [ ] **Step 1: Write the failing tests:** `the passkey checkbox is hidden when passkeyPossible is false`; `Unlock with passkey falls back to the password field with the message on failure`; `settings lists passkeys and removes one`; `no-prf result shows "This passkey cannot unlock wallets here (its password manager does not support it). The password still works."`. E2E (CI, Chromium): CDP `WebAuthn.enable` + `WebAuthn.addVirtualAuthenticator({ protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true })`; connect with a password and a passkey, reload, unlock with the passkey, open the wallet.
- [ ] **Step 2: Run** `nice pnpm -s vitest run src/components/connect/__tests__/StorageStep.test.tsx src/components/settings/__tests__/WalletLockSettings.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**; strings in six locales.
- [ ] **Step 4: Run** the Step 2 command plus `src/lib/__tests__/locale-parity.test.ts`, `nice pnpm -s type-check`, `nice pnpm -s exec eslint <changed files> e2e/connect-passkey.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git add <files> public/locales/*/common.json && git commit -m "feat(vault): passkey unlock in the storage step, the unlock prompt and settings"`. Manual check by a tester on Safari/iCloud Keychain, Chrome/Google Password Manager, 1Password, Bitwarden.

---

## Notes for the executor

- Plan refinements of the spec, each small: closing the sheet restores the hash it replaced instead of clearing it (Task 6); the hosted sentence interpolates the host so a public custom instance is named correctly (Task 13); step 6's bare progress moves into phase 4 because the bookmark is written at scan completion (Task 23); unlock primes fingerprint and signer memory from the vault so their readers stay unchanged, which gives the spec's "vault first while unlocked" (Task 20); a v1 migration that loses a write race retries inside the unlock loop instead of unlocking on v1 (Task 17); `startXpubScan`'s existing call sites pass `acknowledged: true` instead of the spec's `false`, because they run after the warning was already handled (same behavior, no second prompt) (Task 14).
- Release notes of the version that ships phase 4 say: a wallet lock created or unlocked with this version needs this version or newer; backups made after the upgrade do not restore in older versions.
- Not built (YAGNI, the spec does not ask for UI): changing the lock's password. The vault code supports rewrapping when it is needed.
- After phase 1: ask the owner to have the tester check the Coldcard Q and Mk4 menu paths and address hint; flip `verified` per confirmed device in `src/lib/connect/devices.ts`.
