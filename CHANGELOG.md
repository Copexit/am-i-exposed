# Changelog

Notable changes to am-i.exposed (website, apps, CLI and Umbrel/Start9 packages).
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow the `vX.Y.Z` tags.
Each release's GitHub notes are built from its section here (`scripts/release-notes.mjs`).
Releases before 0.44.0 are listed only as tags: https://github.com/Copexit/am-i-exposed/tags

## [Unreleased]

### Added
- Native apps (Tauri v2): Linux, Windows and macOS desktop apps and an Android app, built by CI and attached to each release with SHA256SUMS, a PGP signature and build provenance attestations.
- First-run backend choice in the apps: own node, Tor (Orbot guide on Android) or public mempool.space with an explicit warning. Nothing external is requested before a choice.
- App shell: sidebar with Recent scans and Bookmarks (desktop), bottom tab bar (phones), breadcrumbs, find in page, context menus on txids and addresses, bottom sheets with drag to dismiss, Android Back handling.
- Android: system share sheet for the share card, opt-in privacy screen, haptic feedback.
- Tip jar in the apps (Support), opened only by the user.

### Fixed
- Graph: dragging a box on a touch screen no longer also pans the view.
- Graph: the first visit loads its example; toolbar buttons are larger on touch screens.
- Result Share and bookmark menus open on-screen on phones; Share menu items are labeled.
- The transaction flow band no longer overflows its card on phones.
- The fallback recommendation no longer points to findings "above"; block times are shown without seconds.
- Settings use one heading style for every section; Learn tabs are labeled on phones.
