# Release signing and verification

Every release of am-i.exposed lists its files in `SHA256SUMS`. That file is signed with the Copexit release key (`SHA256SUMS.asc`), and every file also has a GitHub build provenance attestation. The PGP signature starts with a later release: 0.44.0 has `SHA256SUMS` and the attestations, without `SHA256SUMS.asc`. The desktop apps are not code-signed by Apple or Microsoft (no paid certificates): the PGP signature and the attestation are how a download is checked.

## Verify a download

Download the app, `SHA256SUMS` and `SHA256SUMS.asc` from the same release, then:

```sh
# 1. Import the Copexit release key once, and compare its fingerprint with the one below
curl -sSL https://am-i.exposed/copexit-release-key.asc | gpg --import
gpg --fingerprint "Copexit"

# 2. Check the signature of the checksum list
gpg --verify SHA256SUMS.asc SHA256SUMS

# 3. Check the files you downloaded against the list
sha256sum --ignore-missing -c SHA256SUMS        # macOS: shasum -a 256 --ignore-missing -c SHA256SUMS
```

`gpg --verify` must print `Good signature from "Copexit ..."`. A warning that the key is not certified with a trusted signature only means it has not been signed by a key you trust; the fingerprint check in step 1 covers that.

On Windows: install [Gpg4win](https://gpg4win.org/) for steps 1 and 2, and compare `certutil -hashfile <file> SHA256` with the line in `SHA256SUMS` for step 3.

Optional, with the GitHub CLI:

```sh
gh attestation verify <file> --repo Copexit/am-i-exposed
```

**Release key fingerprint:** to be published here, on the website and in every release once the key exists.

## Android signing

The APK is signed with its own Android release keystore, unrelated to the PGP key (see [docs/desktop.md](docs/desktop.md#android)). Android only installs an update signed with the same keystore as the installed app.

**APK signing certificate (SHA-256):**

```
5E:B0:6F:BC:E6:F0:9B:4F:B3:98:B7:68:08:DD:80:DF:31:67:37:A0:CF:1D:7D:93:73:AF:EB:BD:33:AD:E3:6F
```

Check a downloaded APK with `apksigner verify --print-certs am-i-exposed_X.Y.Z_android.apk` (Android SDK build-tools): the `SHA-256 digest` line must match, without the colons. On the phone, AppVerifier or Obtainium show the same fingerprint.

## How a release is built

1. Changes go under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
2. The version bump commit renames that heading to `## [X.Y.Z] - YYYY-MM-DD` and bumps `package.json` and `cli/package.json`.
3. A `vX.Y.Z` tag (signed with the release key) starts `.github/workflows/apps.yml`: it checks the tag against `package.json`, builds the desktop apps and the APK, attaches them, writes `SHA256SUMS`, signs it with the release signing subkey held in the `RELEASE_GPG_PRIVATE_KEY` and `RELEASE_GPG_PASSPHRASE` secrets (`SHA256SUMS.asc`), adds attestations and publishes the release with the changelog section plus GitHub's list of merged pull requests as notes.
4. A release candidate tag (`vX.Y.Z-rc.N`) builds the same files into a draft pre-release from the Unreleased section, visible only to collaborators, for testing before the final tag. It builds no Docker images.
