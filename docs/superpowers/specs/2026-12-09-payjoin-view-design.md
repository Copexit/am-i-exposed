# Payjoin view: the clear view vs what everyone else sees

Status: design, 2026-12-09, reviewed once. PR 1 of 2 (PR 2: `2026-12-09-payjoin-send-design.md`).

## Intent

A Payjoin hides who owns which inputs and outputs. Its owners know the truth; the chain does not. Bull Bitcoin's explorer fork (SatoshiPortal/mempool, upstream PR mempool/mempool#6857) renders a Payjoin from ownership the wallet puts in the URL fragment: `#pj=1:<inputs>:<outputs>`, one `s` (sender) or `r` (recipient) per input and output, in on-chain order. The Bull wallet emits these links (opt-in per link since its PR #3086).

am-i.exposed reads the same input and uses it to show what a Payjoin does: a toggle between the **clear view** (who owns what, the real amounts) and **what everyone else sees** (the stage's existing Analyst reading: one wallet assumed, payment and change guessed), with the switch animated so the obfuscation is visible.

The ownership is never sent anywhere by the page.

## Goals

- Read the Bull-compatible fragment on a transaction result: `#tx=<txid>&pj=1:sr:rs`, and from a pasted explorer URL (`https://mempool.bullbitcoin.com/tx/<txid>?showDetails=true#pj=1:sr:rs`, any host).
- A Payjoin card on the tx result with a two-state toggle: **Clear view** | **Everyone else's view**.
- Clear view: each input and output tagged Sender or Recipient, colored by party; the net amounts (sender paid, recipient received, fee).
- Everyone else's view: the stage's existing Analyst view (`src/components/stage/analyst.ts`, `buildAnalystReadings`: cluster, payment, change, self-send), plus a short list of what that reading gets wrong against the claim (and what it gets right, when it does).
- "Only visible to you" chip with an accurate detail line: the page never sends the `#` part to any server and HTTP does not carry it; the link keeps it, so browser history (and history sync) keeps it, and anyone it is shared with sees it.
- Sharing: the normal Copy link drops the ownership; a separate "Copy link with Payjoin view" keeps it, after a one-line warning.
- PR 2 reuses the card for its own Payjoin before and after broadcast (claim passed in memory, then in the hash after broadcast), adding "You" on the sender side.

## Non-goals

- Detecting Payjoin. Ownership comes only from the link or from the app's own Payjoin session (PR 2). Nothing is inferred from the chain. `docs/privacy-engine.md` Non-Heuristics stays true and gains a paragraph on this view.
- Changing the score or findings. The grade is what everyone else sees, by definition; a link must never improve a grade (a fake `#pj=` is trivial to write).
- Proof of payment.
- The graph explorer, wallet history and the CLI.

## Anti-goals

- Any request carrying the ownership: no query parameter for Payjoin links (Bull's wallet adds `?showDetails=true` only to disclosed links, which lets its server log them), no analytics, no storage of the claim outside the URL.
- Presenting a claim as fact, or near the grade where a screenshot could pass it off as part of the verdict.

## Constraints (checked against the code)

- `src/hooks/useHashRouting.ts` starts scans from `tx`/`addr`/`check`/`xpub` and ignores other keys. `useScanner.handleSubmit` rewrites the whole hash on a new scan, so a stale `pj` cannot follow a new txid through the normal flow.
- `src/components/wallet/useCoinControl.ts` is the precedent for extra hash keys next to a scan key: read once, write with `history.replaceState` keeping the other parts.
- `detect-input.ts` `cleanInput` returns a string to seven callers, and `extractFromUrl` keeps only a pasted URL's txid; `AddressInput.handlePaste` replaces the field text with the cleaned value.
- The tx diagram is `src/components/stage/TxStage.tsx` with "Linkability" and "Analyst view" toggles; the Analyst view comes from `buildAnalystReadings` over the visible findings (after CoinJoin suppression and corroboration). Change detection (`h2-change-detected`) only runs with exactly two spendable outputs.
- motion/react for animation; respect `prefers-reduced-motion`.
- No em dashes; no "we/us/our"; six locales.

## Approaches considered

1. **Overlay on the existing diagram, reusing the Analyst view (chosen).** The claim becomes a view mode of `TxStage`: party chips and colors in the clear view; the outsider view is the Analyst view that already exists, so the page tells one outsider story, not two. A card above holds the toggle and the figures.
2. Separate Payjoin card with its own mini diagram. Duplicates the diagram, splits attention, and would need its own outsider reading that could disagree with the Analyst view.
3. Mirror Bull's layout (badges in the list, calculations panel). Compatible look, but no outsider view, which is the point here.

## Design

### Data: `src/lib/view/payjoin-claim.ts` (pure, tested)

```ts
type Party = "s" | "r";
interface PayjoinClaim { inputs: Party[]; outputs: Party[] }
parsePayjoinClaim(value: string | null, nIn: number, nOut: number): PayjoinClaim | null
// "1:<in>:<out>", only s/r (lowercase), lengths equal vin/vout, inputs contain both s and r (Bull's rule)
formatPayjoinClaim(c: PayjoinClaim): string
payjoinNet(tx, c) -> { senderIn, senderBack, senderNet, recipientIn, recipientOut, recipientNet, fee } | null
// null unless fee >= 0, senderNet > 0, recipientNet > 0 (Bull's guard)
outsiderReading(tx, c, readings: TxReadings) -> Reading[]
```

Every output counts as tagged, OP_RETURN included (value 0; Bull tags every output and requires the lengths to match).

`outsiderReading` compares the claim with the stage's `TxReadings`, so it never says more than the Analyst view and adds no heuristic:

- **Inputs:** only when `readings.cluster` exists: "One wallet paid with all N inputs" vs "Two wallets: k inputs are the recipient's". No cluster reading (one reused address, missing prevouts, CoinJoin context), no row.
- **Payment and change:** for each output the readings label (`change`, `payment`, `self-send`, including address reuse, the one deterministic case): the reading vs the claimed owner. Sender-owned "change" is right ("they get this right"); recipient-owned "change" or sender-owned "payment" is wrong. Unlabeled outputs (for example 3+ outputs, where change detection does not run) get no row, and the summary sentence says the payment is unclear to outsiders.
- **Spent total:** only with a change reading: apparent "wallet spent" (inputs minus guessed change) vs sender net.

Each reading: `{ id, outsider: key+params, truth: key+params, wrong: boolean }`.

### Where the claim comes from

- Hash `#tx=<txid>&pj=...`: `usePayjoinClaim(txid, nIn, nOut)` reads `pj` once from `location.hash` when the hash's `tx` equals the result's txid (the `useCoinControl.readHash` guard) and keeps it in state. An invalid value shows a quiet notice ("This link's Payjoin details don't match this transaction") and no card.
- Pasted explorer URL: a new `payjoinFromUrl(raw): { txid, pj } | null` in `detect-input.ts` reads the raw text; `cleanInput` stays a string API. The UI callers that submit text (`AddressInput` submit and paste, `InlineSearchBar`, `Home`) call it on the raw text and pass `{ pj }` as an option to `onScan` / `handleSubmit`, which writes `tx=<txid>&pj=<value>`. `AddressInput.handlePaste` keeps the claim in component state so Enter after a paste still carries it; editing the field drops it. Only `pj` is carried from the foreign URL. `cli/` untouched.
- PR 2 passes a claim as a prop for a local (unbroadcast) tx and writes `&pj=` to the hash after its own broadcast.
- "Hide" rewrites the current history entry without `pj` (replaceState). Earlier entries keep it; the detail line already says the link keeps it.
- Known limit: a hand-edited `#tx=B&pj=<claim for A>` passes when the counts match. It is a claim either way and the card says so.

### UI

On the tx result, with a valid claim:

1. **Payjoin card** (in `EvidencePanel`, above the diagram):
   - Title "Payjoin, claimed by this link" with a lock icon and the chip "Only visible to you".
   - Detail line: "From the # part of this link. It is never sent to any server. Your browser history keeps the link, and anyone you share it with sees this too."
   - Segmented toggle (the `role="tablist"` style of `CreateTxDialog`): **Clear view** | **Everyone else's view**. Default Clear view, component state only.
   - Clear view: "Sender paid" (net, incl. fee), "Recipient received" (net), "Fee", and "Claimed by this link, not proof of payment." Labels say Sender and Recipient, not "you": someone holding a forwarded link may be neither.
   - Everyone else's view: the apparent story in one sentence ("One wallet paid 0.0123 BTC and kept 0.004 BTC as change", or "...; the payment amount is unclear"), then the readings: wrong ones struck through with the truth after them, right ones marked plainly.
   - Actions: "Copy link with Payjoin view" (confirm: "Anyone with this link sees which coins are whose."), "Hide".
2. **Diagram mode**: `TxStage` gets an optional `claim` and the card's view state. With a claim, the stage's own "Analyst view" toggle is hidden and driven by the card (Clear view = party overlay, analyst off; Everyone else's view = analyst on, party overlay off). "Linkability" stays independent. Fullscreen shows the card's toggle in its header.
   - Clear view: rows carry a party chip ("Sender", "Recipient"). Ribbons and row accents use two party hues (new tokens `--party-a`, `--party-b`, mirrored in `palette.ts`, both themes, contrast checked). Rows keep on-chain order.
   - Everyone else's view: party colors fade to the neutral ribbon and the Analyst view draws as today (cluster bracket when CIOH fired, payment and change readings, finding tags).
   - Switch animation (about 450 ms): color crossfade per row, bracket drawn in or out (SVG path length), chips swap with a short vertical slide. Reduced motion: crossfade only.
   - 390 px: figures stack, toggle full width, diagram as today.
3. **No badge near the grade.** The card is the only place the claim appears, always marked as claimed.
4. **Print / Save as PDF** (native): the card and party overlay are `print:hidden`; a printed report shows the outsider view only.

Wording keys under `results.payjoin.*`, six locales.

### Sharing

- `share-url.ts` unchanged: Copy link and the share card never carry `pj`.
- `ExportButton` copies `location.hash` verbatim today: strip `pj` there.
- The new copy action appends `&pj=<formatPayjoinClaim(claim)>` to `shareUrl(...)`.

### Docs

- `docs/privacy-engine.md` Non-Heuristics: "Claimed ownership view" (user-provided, never inferred, never scored).
- `docs/development-guide.md`: the `pj` hash key and `payjoinFromUrl`.
- CHANGELOG [Unreleased].

## Testing

- Unit: `parsePayjoinClaim` (valid, wrong version, lengths, bad chars, inputs all `s`, uppercase), `payjoinNet` (guards, 2-in/2-out, 3-in/3-out, an OP_RETURN output), `outsiderReading` (change reading right, wrong, none; no cluster reading; address-reuse self-send; 3+ outputs), `payjoinFromUrl` (with and without fragment, other hosts, foreign keys ignored, non-tx paths).
- Component (jsdom): both views render; the toggle switches; with a claim the Analyst toggle is hidden and follows the card; the chip and detail line are present; copy-with-view confirm then clipboard content; Hide rewrites the hash; invalid claim shows the notice and no card; reduced-motion path; print classes.
- E2E (offline mocks, 1440 and 390): open `#tx=<id>&pj=1:sr:rs`, see the card, toggle both ways with screenshots; Copy link has no `pj`, copy-with-view has it; paste a Bull explorer URL in the home input and in the results search bar, press Enter, land on the view; a new scan drops the view; Hide removes it.
- Leak check: a Playwright request listener asserts no request made during the tests contains `pj=`.

## Left to the builder

- Exact party hues and the animation details (frontend-design pass, both themes).
- Card placement beside or above the diagram at desktop widths.
