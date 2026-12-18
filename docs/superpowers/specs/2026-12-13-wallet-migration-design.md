# Private wallet-to-wallet migration (v0) - design

Issue #187 (with #188 Broadcast Pool). Status: approved for v0 by the owner, 2026-12-13.

## Intent

Move every coin of one watch-only single-sig wallet to another wallet the user controls, so that the moves cannot be tied to each other or to the destination wallet. Every transaction publicly links its input to its output; what the tool hides is the batch: no merges of unrelated coins, no timing, fee, locktime or shape pattern shared by the moves, no destination address an observer could enumerate.

Use cases: planned rotation (new hardware wallet, single-sig to multisig later, moving before a post-quantum change). Evacuation from a compromised signer is a later preset on the same planner (v0 non-goal).

Why now: testers ask for it; almost no migration done so far kept its privacy; Broadcast Pool (an Electrum proxy that holds a transaction until its nLockTime height) exists and is already reachable from the desktop app.

## Goals (v0)

- Source: a loaded single-sig wallet (the wallet view's key, as Send uses it). Destination: a single-sig xpub or descriptor (pasted, or a saved wallet).
- One transaction per coin: one input, one output, no change. Coins on the same address (already linked) go together in one transaction. Never merge anything else.
- Destination addresses: the destination's change chain (`/1`), starting at its next unused index, assigned in broadcast-height order (index n for the earliest, n+1 next...), so a wallet with a gap limit of 20 finds them as they confirm, and no payment received meanwhile lands on one (wallets never hand out change addresses).
- Schedule: a target window (default 30 days; presets 7, 30, 60, 90). Heights are drawn at random across the window (sorted uniform draws, a Poisson-like spread; no fixed minimum gap). Coins created by the same transaction (siblings) are not scheduled next to each other.
- Each transaction's nLockTime is its broadcast height. It schedules the broadcast, looks like normal anti-fee-sniping when mined, and keeps the transaction unmineable before that height if it leaks.
- Fees: chosen when a wave is signed, per transaction, at random inside a band around the backend's recommended rates at that moment (default band: hour fee to half-hour fee), never two equal, never round. Version 2, RBF sequence, as the existing builder does.
- Waves: only rows due within the next wave (default 14 days) are built and signed; later rows stay planned and get their fee at their own wave. Fewer fee guesses months ahead, fewer signed transactions waiting.
- Signing: per row with the existing SignStep (QR, file, USB on desktop), and "Download all PSBTs of this wave" (one .psbt file each) for Coldcard batch signing; signed files can be loaded back in one go (each matched to its row by matchSigned).
- Broadcasting, two modes:
  - In-app (default): while the app (desktop) or the tab (website) is open, a row is broadcast when the tip reaches its height, through the configured backend. A row whose window passed by more than 6 blocks is marked missed: it is not broadcast late (its locktime would look stale); it is rescheduled to a new random height and re-signed in the next wave. The app never sends a backlog together.
  - Broadcast Pool (opt-in): "My Electrum server is a Broadcast Pool" (desktop, Electrum backend). Each signed row is sent right away; BP holds it until its locktime height. Everywhere: copy the raw transaction per row, so it can be pasted into BP's "Introducir TX".
- Privacy gate: the plan screen says plainly when the backend can see the whole batch (in-app mode on a public backend without Tor): it recommends the user's own node, Tor (desktop) or Broadcast Pool. It does not block.
- Plan table: one row per transaction (source coin, destination index and address, amount, fee, height and estimated date, status: planned / signed / sent / confirmed / missed / dead). Totals: number of transactions, total sats, total fees, estimated end date.
- Status follows the chain: confirmed when the destination output appears; dead when the source coin was spent by something else (the row is dropped).
- Destination check: the plan shows the first and last destination addresses with their indexes, to check against the destination wallet (or its hardware device) before signing.
- After: "Download labels" (BIP 329) labels every destination output with its origin ("migrated from <txid:vout>"), for the destination wallet; the plan screen recommends not spending migrated coins together.
- Persistence: the plan (rows, signed transactions) is kept in `storage` under a new key in SECURE_LOCAL_KEYS (the encrypted store in the apps; localStorage on the website, like bookmarks) and deleted when the user ends or completes it.
- Network: mainnet, testnet4, signet. Labelled Experimental; the intro recommends a dry run on testnet4 or signet.

## Non-goals (v0)

- Evacuation preset, multisig or miniscript destinations, multisig sources.
- Splitting a coin into two outputs (decoy payment plus change): considered, kept out; plain self-sends were chosen.
- Pre-signed fee ladders (several fee versions of one transaction); CPFP.
- Grading the planned batch with the heuristics engine; merging coins linked by past co-spends (only same-address groups in v0).
- Verify-on-device for destination addresses; Android background broadcasting (in-app mode works while the app is open).
- Calling Broadcast Pool's HTTP API (it sends no CORS headers; the Electrum path and copy cover v0).

## Anti-goals

- Any merge of coins that were not already linked.
- A burst of broadcasts (backlog flush), stale-locktime broadcasts, round or repeated fee rates.
- Anything that leaves the device except the broadcasts and the chain reads the wallet view already makes.

## Constraints

- Keys never touch the app: unsigned PSBTs with key origins (psbt-builder.ts), signed copies checked with matchSigned before they are kept.
- Amounts in sats; no em dashes, no we/us/our in copy; six locales (es Castilian tuteo, "billetera"; pt Brazilian).
- Single-sig only, like Send (buildPsbt).
- Dust: a coin whose value minus its fee at the band's top would be under the destination's dust limit is left out and listed as skipped.

## Approaches

- A. Broadcast Pool holds everything (scheduling by locktime). Needs a node with BP.
- B. am-i.exposed broadcasts in-app at each height. Works without a node, needs the app open, and a public backend sees the batch.
- C. Break links via CoinJoin on the way. Stronger but a separate project.
- Picked: B by default, A opt-in (owner, 2026-12-13); copy raw tx everywhere.

## Left to the builder (marked as builder calls)

- Exact UI layout of the plan screen (a dialog like CreateTxDialog or a full panel under the wallet view), visual style per docs/ui/design.md.
- Height draw details (seeded crypto randomness, sibling repair), how the fee band is jittered, the grace of 6 blocks.
- How the in-app scheduler polls the tip (existing tip fetch; interval with jitter).

## Decisions from the builder check (my calls, 2026-12-13)

1. Destination indexes are assigned per wave, not at planning. When a wave is signed, its rows (in height order) take the destination's next unused change indexes, found by a fresh gap check through the backend (as Send does for its change). Indexes never run more than one wave ahead, so a gap of 20 is only at risk from missed or dead rows of that wave.
2. Waves are started by the user ("Sign the next wave"); the plan shows when the next one is due. A row is in the wave when its height is at most tip + wave length (default 2016 blocks, 14 days). A missed row's signed transaction is discarded; the row goes back to planned with a new random height in a later wave (and a new index then). A dead row (its source coin was spent by something else) is dropped, its signed transaction discarded. Ending a plan discards everything not yet sent.
3. Same-address groups are the one exception to one input per transaction: their fee comes from the real vsize of all their inputs; the dust check uses the group's total. Unconfirmed coins are left out of a plan (listed as skipped: "not confirmed yet").
4. Siblings: at least one other transaction and at least 144 blocks between two coins born in the same transaction, when the window allows; otherwise as far apart as the window allows.
5. Destination scans and status reads go through the configured backend, like every other read; they are covered by the same privacy gate (own node, Tor or Broadcast Pool recommended). The destination key never leaves the device; only its derived addresses are queried.
6. In-app broadcasting uses broadcastTx through the configured backend; in the desktop app with an Electrum backend that goes over Electrum (the existing path), which is also how Broadcast Pool mode works. Broadcast Pool mode is desktop only in v0; copy raw transaction works everywhere.
7. On the website the plan (with signed, unbroadcast transactions) lives in localStorage like bookmarks; the plan screen says so, and "End plan" deletes it.
8. Fee floor 1 sat/vB; the band is widened to at least 1 sat/vB when the recommended rates are flat (testnet4, signet), so rates still differ.
