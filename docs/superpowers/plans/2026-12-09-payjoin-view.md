# Payjoin View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A transaction result opened with a Bull-compatible `pj=1:<in>:<out>` claim shows a Payjoin card with a "Clear view" / "Everyone else's view" toggle that also drives the transaction diagram.

**Architecture:** One pure module (`src/lib/view/payjoin-claim.ts`) parses the claim, computes the net amounts and compares the claim with the stage's existing Analyst readings. A hook reads the claim from the hash; a card in `EvidencePanel` owns the view state and passes it to `TxStage`, which colors rows by party (clear) or turns the Analyst view on (outsider). Pasted explorer URLs carry `pj` through the input components into `handleSubmit`.

**Tech Stack:** Next.js 16 static export, React 19, TypeScript strict, Tailwind 4 tokens, motion/react, react-i18next (flat keys in `public/locales/<lng>/common.json`), Vitest (+ jsdom per file), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-09-payjoin-view-design.md`

Branch: `feat/payjoin-view` (worktree `/home/user/am-i-exposed/.claude/worktrees/native-apps`, already holds the spec commit a333883). Never `git stash`. Never push without asking.

## Global Constraints

- Never inferred, never scored: nothing in this PR reads the chain to decide ownership; no finding, score or grade changes. `docs/privacy-engine.md` Non-Heuristics stays true.
- The claim lives only in the URL hash and component state. No query parameter, no storage, no analytics, no request carrying `pj`.
- Claim format: `1:<in>:<out>`, lowercase `s`/`r` only, lengths equal vin/vout, inputs contain both `s` and `r`. Every output is tagged, OP_RETURN included.
- `payjoinNet` guard: null unless `fee >= 0`, `senderNet > 0`, `recipientNet > 0`.
- Labels say "Sender" / "Recipient", never "you" (PR 2 adds "You").
- No badge near the grade; the card and party overlay are `print:hidden`.
- Copy: no em dashes (the U+2014 character, its escape or its HTML entity), no "we/us/our", never "proprietary". Six locales: en, es (Castilian tuteo), fr, de, pt, pl.
- Fixed copy (en): title "Payjoin, claimed by this link"; chip "Only visible to you"; detail "From the # part of this link. It is never sent to any server. Your browser history keeps the link, and anyone you share it with sees this too."; toggle "Clear view" | "Everyone else's view"; "Claimed by this link, not proof of payment."; copy confirm "Anyone with this link sees which coins are whose."; invalid notice "This link's Payjoin details don't match this transaction".
- Animation about 450 ms; `useReducedMotion()` true gives a crossfade only.
- Semantic tokens only (`--party-a`, `--party-b` added to both themes and mirrored in `src/lib/palette.ts`).
- Commits as Copexit (repo config), no AI attribution lines, no `-c user.*`.

## Review Focus

1. A Bull link from another network path (`https://mempool.bullbitcoin.com/signet/tx/<id>?showDetails=true#pj=1:sr:rs`) or with a percent-encoded value (`pj=1%3Asr%3Ars`) must still carry the claim (Task 3 tests).
2. A claim whose amounts fail the guard (sender gets more back than they put in) must still show the card and both views, with no totals and a plain line saying so, never a crash or NaN (Task 1 and Task 6 tests).
3. A transaction with more than 12 outputs (stage collapses into a "+N more" row) or an OP_RETURN output must render the party overlay without errors; the "more" row carries no party chip (Task 5 test).
4. Clicking the toggle twice quickly must end in the last-clicked view, in the card and the diagram (Task 6 test).
5. After a paste with a claim, editing the field must drop the claim, and a new scan from the results search bar without `pj` must not keep the old claim (Task 4 and Task 9 tests).

---

### Task 1: Claim parsing, formatting and net amounts

**Files:**
- Create: `src/lib/view/payjoin-claim.ts`
- Test: `src/lib/view/__tests__/payjoin-claim.test.ts`

**Interfaces:**
- Produces:
  - `export type Party = "s" | "r"`
  - `export interface PayjoinClaim { inputs: Party[]; outputs: Party[] }`
  - `export function parsePayjoinClaim(value: string | null, nIn: number, nOut: number): PayjoinClaim | null`
  - `export function formatPayjoinClaim(c: PayjoinClaim): string` (returns `1:<in>:<out>`)
  - `export interface PayjoinNet { senderIn: number; senderBack: number; senderNet: number; recipientIn: number; recipientOut: number; recipientNet: number; fee: number }`
  - `export function payjoinNet(tx: MempoolTransaction, c: PayjoinClaim): PayjoinNet | null` (sats; `senderNet = senderIn - senderBack` includes the fee; `recipientNet = recipientOut - recipientIn`; `fee = tx.fee`; null if any `vin[i].prevout` is null or a guard fails)
  - `export function withoutPj(hash: string): string` (drops the `pj=` part of a `#`-less hash string, keeps other parts byte for byte, same split-on-`&` approach as `useCoinControl.writeHash`)

- [ ] **Step 1: Write the failing tests**

```ts
describe("parsePayjoinClaim", () => {
  it("accepts a valid claim", () => expect(parsePayjoinClaim("1:sr:rs", 2, 2)).toEqual({ inputs: ["s", "r"], outputs: ["r", "s"] }));
  it.each([
    ["2:sr:rs", 2, 2],   // version
    ["1:sr:rs", 3, 2],   // input count
    ["1:sr:r", 2, 2],    // output count
    ["1:sx:rs", 2, 2],   // bad char
    ["1:ss:rs", 2, 2],   // inputs all s
    ["1:rr:rs", 2, 2],   // inputs all r
    ["1:SR:RS", 2, 2],   // uppercase
    ["1:sr:rs:", 2, 2],  // extra part
    ["", 2, 2], [null, 2, 2],
  ])("rejects %s", (v, i, o) => expect(parsePayjoinClaim(v as string | null, i, o)).toBeNull());
  it("round-trips", () => expect(formatPayjoinClaim(parsePayjoinClaim("1:srs:rsr", 3, 3)!)).toBe("1:srs:rsr"));
});

describe("payjoinNet", () => {
  // tx(ins, outs, fee): helper building a MempoolTransaction with prevout values
  it("2-in/2-out", () => expect(payjoinNet(tx([60_000, 40_000], [70_000, 29_000], 1_000), parsePayjoinClaim("1:sr:rs", 2, 2)!))
    .toEqual({ senderIn: 60_000, senderBack: 29_000, senderNet: 31_000, recipientIn: 40_000, recipientOut: 70_000, recipientNet: 30_000, fee: 1_000 }));
  it("3-in/3-out with an OP_RETURN output tagged s", () => { /* value 0 output counts, net unchanged */ });
  it("null when the sender gets back more than they put in", () => expect(payjoinNet(tx([10_000, 50_000], [5_000, 54_000], 1_000), parsePayjoinClaim("1:sr:rs", 2, 2)!)).toBeNull());
  it("null when the recipient nets nothing", () => { /* recipientOut <= recipientIn */ });
  it("null when a prevout is missing", () => { /* vin[0].prevout = null */ });
});

describe("withoutPj", () => {
  it("drops pj and keeps the rest", () => expect(withoutPj("tx=ab&pj=1:sr:rs&x=1")).toBe("tx=ab&x=1"));
  it("no pj, unchanged", () => expect(withoutPj("tx=ab")).toBe("tx=ab"));
});
```

- [ ] **Step 2: Run** `pnpm vitest run src/lib/view/__tests__/payjoin-claim.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the exports above in `src/lib/view/payjoin-claim.ts`. Validation: regex `/^1:([sr]+):([sr]+)$/` then length and both-parties checks.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/lib/view/payjoin-claim.ts src/lib/view/__tests__/payjoin-claim.test.ts && git commit -m "feat(payjoin-view): parse a Payjoin ownership claim and its net amounts"`

---

### Task 2: The outsider reading

**Files:**
- Modify: `src/lib/view/payjoin-claim.ts`
- Test: `src/lib/view/__tests__/payjoin-claim.test.ts`

**Interfaces:**
- Consumes: `TxReadings`, `OutputReading` from `src/components/stage/analyst.ts`; Task 1 types.
- Produces:
  - `export interface ClaimText { key: string; defaultValue: string; params?: Record<string, number | string> }` (sat amounts as numbers under keys ending in `Sat`; the card formats them)
  - `export interface ClaimReading { id: string; outsider: ClaimText; truth: ClaimText; wrong: boolean }` (`id`: `"inputs"`, `"out-<index>"`, `"spent"`)
  - `export function outsiderReading(tx: MempoolTransaction, c: PayjoinClaim, readings: TxReadings): { summary: ClaimText; readings: ClaimReading[] }`

Rules (from the spec; keys under `results.payjoin.reading.*`):
- `inputs` row only when `readings.cluster`: outsider "One wallet paid with all {{n}} inputs", truth "Two wallets: {{k}} of the inputs are the recipient's" (k = count of `r` inputs), `wrong: true`.
- One row per output whose reading is `change`, `payment` or `self-send` (skip `blinded`, skip unlabeled):
  - `change`: right if party `s` (truth "The sender's change, they get this right"), wrong if `r` (truth "This goes to the recipient").
  - `payment`: right if `r`, wrong if `s` (truth "This is the sender's change").
  - `self-send` (address reuse): right if `s`, wrong if `r` (truth "The recipient's own coin, back to the recipient").
- `spent` row only when some output reads `change` and `payjoinNet` is non-null: outsider "Wallet spent {{apparentSat}}" (sum of inputs minus change-read outputs), truth "Sender paid {{netSat}}", `wrong: apparent !== senderNet`.
- `summary`: four variants by (cluster, change reading): `summaryClusterChange {n, paidSat, changeSat}` "One wallet paid {{paid}} and kept {{change}} as change"; `summaryCluster {n}` "One wallet paid with {{n}} inputs; the payment amount is unclear"; `summaryChange {paidSat, changeSat}` "The payment reads as {{paid}}, with {{change}} as change"; `summaryNone` "Outsiders get no ownership reading from this transaction". `paidSat` = inputs minus change minus fee.

- [ ] **Step 1: Write the failing tests** (build `TxReadings` literals directly; helper `readings({ cluster?, outputs? })`):

```ts
it("change read on the sender's output is right", () => {
  const r = outsiderReading(tx2x2, claim("1:sr:rs"), readings({ cluster: 2, outputs: { 1: change } }));
  expect(r.readings.find((x) => x.id === "out-1")!.wrong).toBe(false);
  expect(r.readings.find((x) => x.id === "inputs")!.wrong).toBe(true);
  expect(r.summary.key).toBe("results.payjoin.reading.summaryClusterChange");
});
it("change read on the recipient's output is wrong", () => { /* claim 1:sr:sr, change on out 1 → wrong true, and out 0 payment on s → wrong true */ });
it("no cluster reading, no inputs row", () => { /* readings.cluster null → no "inputs" id */ });
it("address-reuse self-send on a recipient output is wrong", () => {});
it("3+ outputs with no change reading: only the inputs row, summaryCluster", () => {});
it("no spent row when payjoinNet is null", () => {});
it("blinded readings are skipped", () => {});
```

- [ ] **Step 2: Run** `pnpm vitest run src/lib/view/__tests__/payjoin-claim.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** `outsiderReading` per the rules above.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-view): compare a claim with the Analyst view readings"` (add both files).

---

### Task 3: Read the claim from a pasted explorer URL

**Files:**
- Modify: `src/lib/analysis/detect-input.ts`
- Test: `src/lib/analysis/__tests__/detect-input.test.ts` (create if absent; otherwise add a `describe("payjoinFromUrl")`)

**Interfaces:**
- Produces:
  - `export interface ScanOptions { pj?: string }`
  - `export function payjoinFromUrl(raw: string): { txid: string; pj: string } | null` - parses `raw.trim()` with `new URL`, txid from `/tx/<64 hex>` anywhere in the path (lowercased), `pj` from `new URLSearchParams(url.hash.slice(1)).get("pj")` (decodes percent-encoding); null when either is missing. Only `pj` is taken; other fragment and query keys are ignored. The value is not validated here (counts are unknown before the scan).
- `cleanInput` is unchanged.

- [ ] **Step 1: Write the failing tests**

```ts
const id = "a".repeat(64);
it("Bull link", () => expect(payjoinFromUrl(`https://mempool.bullbitcoin.com/tx/${id}?showDetails=true#pj=1:sr:rs`)).toEqual({ txid: id, pj: "1:sr:rs" }));
it("network path", () => expect(payjoinFromUrl(`https://mempool.bullbitcoin.com/signet/tx/${id}#pj=1:sr:rs`)?.pj).toBe("1:sr:rs"));
it("percent-encoded", () => expect(payjoinFromUrl(`https://x.org/tx/${id}#pj=1%3Asr%3Ars`)?.pj).toBe("1:sr:rs"));
it("other host and foreign keys", () => expect(payjoinFromUrl(`https://mempool.space/tx/${id}#vin=1&pj=1:sr:rs&flow`)).toEqual({ txid: id, pj: "1:sr:rs" }));
it("no fragment", () => expect(payjoinFromUrl(`https://mempool.space/tx/${id}`)).toBeNull());
it("address path", () => expect(payjoinFromUrl("https://mempool.space/address/bc1qxyz#pj=1:sr:rs")).toBeNull());
it("not a URL", () => expect(payjoinFromUrl(id)).toBeNull());
```

- [ ] **Step 2: Run** `pnpm vitest run src/lib/analysis/__tests__/detect-input.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `ScanOptions` and `payjoinFromUrl`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-view): read the pj claim from a pasted explorer link"`

---

### Task 4: Carry the claim from the inputs into the hash

**Files:**
- Modify: `src/hooks/useScanner.ts:158-180` (`handleSubmit`)
- Modify: `src/components/AddressInput.tsx:40-130`, `src/components/results/InlineSearchBar.tsx:9-60`, `src/components/results/Results.tsx` (`onScan` prop type), `src/components/home/Home.tsx`, `src/components/native/NativeHome.tsx`, `src/app/page.tsx` only if types require
- Test: `src/hooks/__tests__/useScanner.test.tsx`, create `src/components/__tests__/AddressInput-payjoin.test.tsx` (jsdom), create `src/components/results/__tests__/InlineSearchBar-payjoin.test.tsx` (jsdom)

**Interfaces:**
- Consumes: `ScanOptions`, `payjoinFromUrl` (Task 3).
- Produces:
  - `handleSubmit(submitted: string, opts?: ScanOptions): void` - for a txid with `opts.pj`, `newHash = "tx=<txid>&pj=<opts.pj>"` (value written as `encodeURIComponent(pj).replace(/%3A/gi, ":")`, so a valid claim stays readable like Bull's and anything else stays safe; Task 6's reader decodes with `URLSearchParams`). Everything else unchanged. Without `opts.pj` the hash has no `pj` (a new scan drops a stale claim).
  - `AddressInputProps.onSubmit: (input: string, opts?: ScanOptions) => void`; `InlineSearchBar` `onScan: (input: string, opts?: ScanOptions) => void`. Every other `onScan` consumer keeps calling with one argument.
- Behavior: on submit and paste, the raw text goes to `payjoinFromUrl` before `cleanInput`; when it returns a claim and the cleaned value equals its txid (compared case-insensitively: `cleanInput` keeps case, `payjoinFromUrl` lowercases), the submit passes `{ pj }`. `AddressInput.handlePaste` always auto-submits after 300 ms (`AddressInput.tsx:114-131`): it stores the claim in a ref (`pendingPj`) that this timer path reads; the ref is cleared after any submit (one-shot) and on any `onChange`, so a later Enter never carries a stale claim.
- Callers typed `(input: string) => void` stay assignable, so type-check will not flag them: update `src/components/home/Home.tsx` (its `onSubmit` prop, l.30) and `src/components/native/NativeHome.tsx` explicitly to forward `opts`.

- [ ] **Step 1: Write the failing tests**

```tsx
// useScanner.test.tsx
it("writes pj next to the txid", () => { act(() => result.current.handleSubmit(id, { pj: "1:sr:rs" })); expect(new URLSearchParams(location.hash.slice(1)).get("pj")).toBe("1:sr:rs"); });
it("a new scan without pj drops it", () => { /* after the above, handleSubmit(otherId) → hash has no pj */ });

// AddressInput-payjoin.test.tsx
it("paste of a Bull link submits with pj after 300 ms", () => { /* fake timers; fireEvent.paste → advance 300 → onSubmit(id, { pj: "1:sr:rs" }) */ });
it("Enter after that submit carries no pj", () => { /* then submit the form → onSubmit(id, undefined) */ });
it("uppercase txid in the link still matches", () => {});
it("typed Bull link + Enter submits with pj", () => {});

// InlineSearchBar-payjoin.test.tsx
it("submit of a Bull link passes pj", () => {});
it("submit of a plain txid passes no options", () => {});
```

- [ ] **Step 2: Run** `pnpm vitest run src/hooks/__tests__/useScanner.test.tsx src/components/__tests__/AddressInput-payjoin.test.tsx src/components/results/__tests__/InlineSearchBar-payjoin.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the signatures and behavior above. Check `AddressInput.handlePaste`'s auto-submit path (`submit(cleaned)`) and the form submit path both pass the options.
- [ ] **Step 4: Run** the same command plus `pnpm type-check`. Expected: PASS, no type errors.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-view): carry a pasted link's pj claim into the result hash"`

---

### Task 5: Party tokens and the stage overlay

**Files:**
- Modify: `src/app/globals.css` (`:root` and `html[data-theme="light"]`: `--party-a`, `--party-b`; `@theme` color mappings `--color-party-a/b`), `src/lib/palette.ts` (`DARK_COLORS.partyA/partyB`, `LIGHT_COLORS.partyA/partyB`)
- Modify: `public/locales/en/common.json` (the `results.payjoin.sender`/`recipient`/view-switch keys used by the stage; every task that adds a key adds its en string, and Task 8 runs right after Task 6 so locale parity is red for at most those commits), `src/components/stage/TxStage.tsx`, `src/components/stage/StageDiagram.tsx`, `src/components/stage/StageRow.tsx`, `src/components/stage/VerticalFlowBand.tsx` (uses the same `tones` map)
- Test: create `src/components/stage/__tests__/TxStage-payjoin.test.tsx` (jsdom; reuse the setup in `TxStage-grouping.test.tsx`)

**Interfaces:**
- Consumes: `Party`, `PayjoinClaim` (Task 1).
- Produces:
  - `export type PayjoinView = "clear" | "outsider"` (in `payjoin-claim.ts`)
  - `TxStageProps.payjoin?: { claim: PayjoinClaim; view: PayjoinView; onViewChange: (v: PayjoinView) => void } | null`
  - `StageDiagramProps.parties: PayjoinClaim | null` (non-null only in clear view)
  - `StageRowProps.party?: Party | null`
- Behavior:
  - With `payjoin`: the "Analyst view" toggle is not rendered; readings are on iff `view === "outsider"`; `parties` is the claim iff `view === "clear"`. "Linkability" is unchanged.
  - Fullscreen header (`FullscreenStage toggles`) shows a two-option segmented control bound to `view`/`onViewChange` (same labels as the card, `role="tablist"` pattern from `CreateTxDialog.tsx:366`).
  - Clear view: row tone = `var(--party-a)` for `s`, `var(--party-b)` for `r`, replacing `rowTone` for that row; row shows a chip "Sender"/"Recipient" (`results.payjoin.sender`, `results.payjoin.recipient`). Tier rows get a party only when every member shares it. "more" rows get none.
  - Switch animation: ribbon and accent colors transition over 0.45 s (CSS `transition` on stroke/fill/border color); the chip enters/leaves with motion/react `AnimatePresence` (short y slide); the cluster bracket draws in via SVG `pathLength` or opacity. With `useReducedMotion()`, opacity crossfade only.
  - Party colors in both themes: contrast of each hue against `--surface-1` at least 3:1 (non-text), distinct from every severity color. The exact hues are the builder's frontend-design call.
  - Overlay elements carry `print:hidden`; in print, rows fall back to the neutral tone.

- [ ] **Step 1: Write the failing tests**

```tsx
it("clear view: chips and party tones, no analyst toggle", () => {
  render(<TxStage tx={tx2x2} vm={vm} payjoin={{ claim, view: "clear", onViewChange }} />);
  expect(screen.queryByRole("button", { name: "Analyst view" })).toBeNull();
  expect(screen.getAllByText("Sender")).toHaveLength(2);    // 1 input + 1 output for 1:sr:rs
  expect(screen.getAllByText("Recipient")).toHaveLength(2);
});
it("outsider view: analyst summary shown, no party chips", () => {});
it("no payjoin prop: unchanged (analyst toggle present)", () => {});
it("13 outputs with a claim: renders, the more row has no chip", () => {});
it("an OP_RETURN output gets its chip", () => {});
it("fullscreen shows the view switch and calls onViewChange", () => {});
```

Also extend `src/lib/__tests__/palette.test.ts` only if it does not already parse new tokens automatically (it parses the CSS, so adding to both files should be enough).

- [ ] **Step 2: Run** `pnpm vitest run src/components/stage src/lib/__tests__/palette.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** tokens, props and rendering above.
- [ ] **Step 4: Run** the same command. Expected: PASS (palette drift test included).
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-view): party overlay on the transaction diagram"`

---

### Task 6: The Payjoin card, the hook and EvidencePanel wiring

**Files:**
- Create: `src/hooks/usePayjoinClaim.ts`, `src/components/results/PayjoinCard.tsx`
- Modify: `src/components/results/EvidencePanel.tsx`, `src/components/results/Results.tsx` (pass `network` to `EvidencePanel` if not already available there), `public/locales/en/common.json`
- Test: create `src/hooks/__tests__/usePayjoinClaim.test.ts`, `src/components/results/__tests__/PayjoinCard.test.tsx` (jsdom)

**Interfaces:**
- Consumes: Tasks 1, 2, 5; `buildAnalystReadings(vm)`; `shareUrl` (`src/lib/share-url.ts`); `copyToClipboard` (`src/lib/clipboard.ts`); `formatSats`.
- Produces:
  - `usePayjoinClaim(txid: string | null, nIn: number, nOut: number): { claim: PayjoinClaim | null; invalid: boolean; hide: () => void }` - reads `location.hash` on mount, whenever `txid` changes, and on every `hashchange` event (same txid with a new or removed `pj`: pasting the Bull link of the tx already shown, Back to `#tx=A`); uses the claim only when the hash's `tx` equals `txid`; `invalid` when `pj` is present but `parsePayjoinClaim` returns null; `hide()` sets the claim to null and `history.replaceState(history.state, "", "#" + withoutPj(hash))` (no hashchange event, no rescan).
  - `PayjoinCard({ tx, vm, claim, view, onViewChange, network, onHide }: { tx: MempoolTransaction; vm: ResultViewModel; claim: PayjoinClaim; view: PayjoinView; onViewChange: (v: PayjoinView) => void; network: BitcoinNetwork; onHide: () => void })`
  - `EvidencePanel` owns `const [view, setView] = useState<PayjoinView>("clear")`, renders `PayjoinCard` above the stage and passes `payjoin={{ claim, view, onViewChange: setView }}` to `TxStage`. The invalid notice is a single muted line (`results.payjoin.invalid`) where the card would be.
- Card content (keys `results.payjoin.*`, en copy from Global Constraints):
  - Header: lock icon, title, chip "Only visible to you", detail line.
  - Toggle: `role="tablist"` with two `role="tab"` buttons, `aria-selected`; full width at 390 px.
  - Clear view: "Sender paid" (`senderNet`), "Recipient received" (`recipientNet`), "Fee", and "Claimed by this link, not proof of payment." When `payjoinNet` is null: no figures, one line `results.payjoin.noTotals` "The amounts in this claim don't add up, so no totals are shown."
  - Everyone else's view: `summary` sentence, then each `ClaimReading`: wrong ones show the outsider text struck through (`line-through`) followed by the truth; right ones show the outsider text with a plain "they get this right" mark.
  - Actions: "Copy link with Payjoin view" (inline confirm with the warning, then `copyToClipboard(shareUrl(tx.txid, "txid", network) + "&pj=" + formatPayjoinClaim(claim))`), "Hide" (`onHide`).
  - Root element `print:hidden`. Not placed in or near the score/grade components.
  - Content switch between views animated with motion/react (crossfade plus short slide, 0.45 s; reduced motion: crossfade).

- [ ] **Step 1: Write the failing tests**

```ts
// usePayjoinClaim.test.ts
it("reads a valid claim for the matching txid", () => {});
it("ignores pj when the hash tx is another txid", () => {});
it("invalid when counts do not match", () => {});
it("re-reads when txid changes", () => {});
it("same txid, hashchange adds pj → claim appears", () => {});
it("same txid, hashchange removes pj (Back) → claim gone", () => {});
it("hide() removes pj with replaceState and fires no hashchange", () => {});
```

```tsx
// PayjoinCard.test.tsx
it("shows chip and detail line", () => { expect(screen.getByText("Only visible to you")).toBeVisible(); });
it("clear view figures", () => { /* Sender paid 31,000 sats etc. from the Task 1 fixture */ });
it("no totals line when payjoinNet is null", () => {});
it("everyone else's view lists wrong readings struck through", () => {});
it("double click on the toggle ends on the last clicked view", () => {});
it("copy with view asks first, then copies a link with &pj=", () => {});
it("hide calls onHide", () => {});
it("root has print:hidden", () => {});
it("reduced motion renders without motion transforms", () => { /* mock useReducedMotion → true */ });
```

Plus one `EvidencePanel` test (in the card test file is fine): with a claim, the stage has no "Analyst view" button and toggling the card flips the stage's chips off.

- [ ] **Step 2: Run** `pnpm vitest run src/hooks/__tests__/usePayjoinClaim.test.ts src/components/results/__tests__/PayjoinCard.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** hook, card, wiring and the en keys.
- [ ] **Step 4: Run** the same command and `pnpm type-check`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-view): Payjoin card with the clear view and everyone else's view"`

---

### Task 7: Keep the claim out of the normal share paths

**Files:**
- Modify: `src/components/ExportButton.tsx:34`
- Test: `src/components/__tests__/ExportButton.test.tsx` (create if absent, jsdom)

**Interfaces:**
- Consumes: `withoutPj` (Task 1).
- Behavior: the report's URL uses `"#" + withoutPj(location.hash.slice(1))` (no trailing `#` when empty). `share-url.ts` and the share card stay unchanged.

- [ ] **Step 1: Write the failing test** `it("report link has no pj", ...)`: set `location.hash = "#tx=<id>&pj=1:sr:rs"`, click export, assert the clipboard text contains `#tx=<id>` and not `pj=`.
- [ ] **Step 2: Run** `pnpm vitest run src/components/__tests__/ExportButton.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "fix(payjoin-view): the copied report never carries the pj claim"`

---

### Task 8: Translations

**Files:**
- Modify: `public/locales/{es,fr,de,pt,pl}/common.json`
- Test: `src/lib/__tests__/locale-parity.test.ts` (existing)

- [ ] **Step 1: Run** `pnpm vitest run src/lib/__tests__/locale-parity.test.ts`. Expected: FAIL on the new `results.payjoin.*` keys (if parity only warns, confirm the keys are listed as missing).
- [ ] **Step 2: Translate** every new `results.payjoin.*` key. es: Castilian tuteo. "Payjoin" stays untranslated. No em dashes. Keep `{{placeholders}}`.
- [ ] **Step 3: Run** the parity test and `grep -P "\x{2014}" public/locales/*/common.json`. Expected: PASS, no output.
- [ ] **Step 4: Commit** `git commit -m "i18n(payjoin-view): translate the Payjoin card"`

---

### Task 9: End-to-end and the leak check

**Files:**
- Create: `e2e/payjoin-view.spec.ts`, `e2e/helpers/payjoin-fixture.ts`

**Interfaces:**
- Consumes: `mockMempoolApi`, `mockExtraTxs` (`e2e/helpers/mock-api.ts`).
- Produces: `export const PJ_TX: MockTx` (a synthetic 2-in/2-out P2WPKH tx in mempool.space JSON, prevouts 60,000 and 40,000 sats, outputs 70,000 and 29,000, fee 1,000, made-up 64-hex txid and addresses valid for mainnet) and `export const PJ_CLAIM = "1:sr:rs"`. If the scan needs more routes for an unknown tx (hex, parents), serve them from the same helper.

Tests (each at viewports 1440x900 and 390x844 via `test.describe` per size):
- [ ] **Step 1: Write the specs**
  - `open #tx=<id>&pj=1:sr:rs → card visible with "Only visible to you", toggle to Everyone else's view and back`; screenshots `test-results/payjoin-clear-<w>.png`, `payjoin-outsider-<w>.png` via `page.screenshot`.
  - `Copy link (share) has no pj; Copy link with Payjoin view has it` (grant clipboard permissions, read `navigator.clipboard.readText()`).
  - `paste a Bull explorer link in the home input → lands on the view` and `same from the results search bar`.
  - `a new scan from the results search bar drops the card`.
  - `Hide removes the card and the pj from location.hash, no rescan` (score element not re-rendered: check a request counter for `/api/tx/<id>` stays the same).
  - `invalid claim shows the notice and no card` (`pj=1:ss:rs`).
  - Leak check: `page.on("request", r => urls.push(r.url()))` at the start of every test; `afterEach` asserts `urls.every(u => !u.includes("pj=") && !u.includes("1:sr:rs") && !u.includes("1%3Asr%3Ars"))`.
- [ ] **Step 2: Run** `pnpm build && pnpm exec playwright test e2e/payjoin-view.spec.ts`. Expected: PASS. Fix and rerun until green; look at the screenshots.
- [ ] **Step 3: Run** the neighbors: `pnpm exec playwright test e2e/scan-tx.spec.ts e2e/hash-routing.spec.ts e2e/input-form.spec.ts`. Expected: PASS.
- [ ] **Step 4: Commit** `git commit -m "test(payjoin-view): end-to-end view, sharing, paste paths and leak check"`

---

### Task 10: Docs, full verification, review

**Files:**
- Modify: `docs/privacy-engine.md` (Non-Heuristics: "Claimed ownership view": user-provided, never inferred, never scored, the claim never leaves the hash), `docs/development-guide.md` (the `pj` hash key, `payjoinFromUrl`, `usePayjoinClaim`, `PayjoinCard`, the stage `payjoin` prop), `CHANGELOG.md` `[Unreleased]` ("Payjoin view: open a Bull Bitcoin explorer link or a `#tx=..&pj=..` link to switch between the clear view and what everyone else sees").

- [ ] **Step 1: Write the docs.** No em dashes, no "we".
- [ ] **Step 2: Run** `pnpm test && pnpm lint && pnpm type-check && pnpm build`. Expected: all pass.
- [ ] **Step 3: Run** `pnpm exec playwright test` (full e2e). Expected: PASS.
- [ ] **Step 4: Visual pass** at 1440 and 390, dark and light, reduced motion on and off (frontend-design skill for the hues and motion); fix and recommit.
- [ ] **Step 5: Run** `pnpm leak-gate`. Expected: clean.
- [ ] **Step 6: Commit** `git commit -m "docs(payjoin-view): claimed ownership view"`
- [ ] **Step 7: Whole-branch review** (fresh reviewer, superpowers:requesting-code-review), fix findings, rerun Step 2.
- [ ] **Step 8: Stop.** Report to the user and ask before pushing or opening the PR.
