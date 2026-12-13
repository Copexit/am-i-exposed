# Wallets as a main section

**Why:** the watch-only wallet is one of the tool's main use cases, but it only showed as a tagline, a secondary button under the scan box and a header icon. Owner (2026-12-12): "It should be clear. Its own tab on Android, desktop etc. Glossary and other stuff can go into a submenu More."

## Decisions (owner approved)

- Same primary navigation everywhere: **Scan, Wallets, Graph, Observatory, More**.
- **Wallets** (`/wallets/`): saved wallets (name, type, network, grade), locked wallets as one row with Unlock, a primary "Connect a wallet", and an empty state that explains watch-only. Opening a wallet goes to the scanner, as the header menu did.
- **Website header:** Scan, Wallets, Graph, Observatory, then a "More" dropdown with Guide, Install, About (and Tutorial when videos ship). The phone menu lists everything flat. The header wallet icon goes; the tab replaces it.
- **Desktop app sidebar:** Scan, Wallets, Graph, Observatory, Learn, with Settings, Support and About at the bottom as before.
- **Android tab bar:** Scan, Wallets, Graph, Observatory, More. More opens the existing settings pane, which also lists Learn, Support and About.
- **Landing:** the desktop and Android apps open on Wallets when at least one wallet is saved (once per launch, only when started without a link); the website stays scan-first.

## Approaches considered

1. A new Wallets page plus nav changes, reusing the header menu's list (chosen: smallest change, one list implementation).
2. Make the scanner home page wallet-first: rejected, the website's visitors come to scan.
3. Keep the header icon and only add copy: rejected, it is what made wallets hard to find.

## Left to the builder

Visual details follow docs/ui/design.md tokens; copy follows the project's voice rules.
